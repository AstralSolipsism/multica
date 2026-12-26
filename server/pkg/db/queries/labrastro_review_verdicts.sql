-- name: LockReviewPatch :one
-- Pin the PR and link through the append, including a same-head retarget.
WITH gh AS (
    SELECT pr.head_sha, pr.base_sha
    FROM issue_pull_request link JOIN github_pull_request pr ON pr.id = link.pull_request_id
    WHERE pr.workspace_id = $1 AND link.issue_id = $2 AND pr.id = $3 FOR SHARE
), vcs AS (
    SELECT pr.head_sha, pr.base_sha
    FROM issue_vcs_pull_request link JOIN vcs_pull_request pr ON pr.id = link.pull_request_id
    WHERE pr.workspace_id = $1 AND link.issue_id = $2 AND pr.id = $3 FOR SHARE
)
SELECT 'github'::text AS kind, gh.* FROM gh
UNION ALL
SELECT 'vcs'::text, vcs.* FROM vcs;

-- name: CreateReviewVerdict :one
INSERT INTO issue_review_verdict (
    workspace_id, project_id, issue_id, pull_request_kind, pull_request_id, head_sha, base_sha,
    stage_kind, verdict, reviewed_paths, contract_snapshot_sha256, target_project_ids,
    clause_versions, summary, evidence_refs, actor_type, actor_id, task_id
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
RETURNING *;

-- name: ListReviewVerdicts :many
SELECT * FROM issue_review_verdict
WHERE workspace_id = $1 AND issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
ORDER BY created_at DESC, id DESC;

-- name: ListReviewPatches :many
-- Only findings from the current comparison may supplement a partial delta.
-- The matrix supplies the delivery project even after an issue moves.
WITH requested AS (
    SELECT unnest(sqlc.arg(issue_ids)::uuid[]) AS issue_id,
           unnest(sqlc.arg(project_ids)::uuid[]) AS project_id
), linked AS (
    SELECT 'github'::text AS kind, link.issue_id, pr.id, pr.pr_number, pr.head_sha, pr.base_sha, pr.html_url, pr.state
    FROM issue_pull_request link JOIN github_pull_request pr ON pr.id = link.pull_request_id
    WHERE pr.workspace_id = $1 AND link.issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
    UNION ALL
    SELECT 'vcs'::text, link.issue_id, pr.id, pr.pr_number, pr.head_sha, pr.base_sha, pr.html_url, pr.state
    FROM issue_vcs_pull_request link JOIN vcs_pull_request pr ON pr.id = link.pull_request_id
    WHERE pr.workspace_id = $1 AND link.issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
)
SELECT p.*, b.id AS check_id, COALESCE(b.status, '')::text AS boundary_status,
       b.c4_revision_id, COALESCE(b.c4_revision_number, 0)::int AS c4_revision_number,
       COALESCE(b.findings, '[]')::jsonb AS findings
FROM linked p JOIN requested i ON i.issue_id = p.issue_id
LEFT JOIN LATERAL (
    SELECT c.id, c.status, c.c4_revision_id, c.c4_revision_number, c.findings FROM issue_pr_boundary_check c
    WHERE c.workspace_id = $1 AND c.issue_id = p.issue_id AND c.project_id = i.project_id
      AND c.pull_request_kind = p.kind AND c.pull_request_id = p.id AND c.head_sha = p.head_sha AND c.base_sha = p.base_sha
    ORDER BY c.created_at DESC, c.id DESC LIMIT 1
) b ON true
ORDER BY p.pr_number, p.id;

-- name: ReviewBindingProjects :many
SELECT target_project_id FROM issue_baseline_clause_binding
WHERE workspace_id = $1 AND issue_id = $2 AND issue_project_id = $3
ORDER BY target_project_id;

-- name: ReviewTaskContract :one
SELECT COALESCE((
    SELECT snapshot_sha256 FROM issue_contract_assembly_receipt r
    WHERE r.workspace_id = $1 AND r.issue_id = $2 AND r.issue_project_id = $3 AND r.task_id = $4
    ORDER BY created_at DESC, id DESC LIMIT 1
), '')::text AS snapshot
FROM agent_task_queue t WHERE t.id = $4 AND t.issue_id = $2 AND t.agent_id = $5;

-- name: ReviewEvidence :one
SELECT COALESCE(jsonb_agg(e ORDER BY e.id), '[]')::jsonb
FROM (
    SELECT c.id, 'comment'::text AS kind, c.revision FROM comment c
    WHERE c.workspace_id = $1 AND c.issue_id = $2 AND c.deleted_at IS NULL AND c.id = ANY(sqlc.arg('ids')::uuid[])
    UNION ALL
    SELECT a.id, 'attachment'::text, NULL FROM attachment a
    WHERE a.workspace_id = $1 AND a.issue_id = $2 AND a.id = ANY(sqlc.arg('ids')::uuid[])
) e
HAVING count(*) = COALESCE(cardinality(sqlc.arg('ids')::uuid[]), 0);

-- name: DeleteReviewVerdictsForIssue :exec
DELETE FROM issue_review_verdict WHERE workspace_id = $1 AND issue_id = $2;

-- name: DeleteReviewVerdictsForProject :exec
DELETE FROM issue_review_verdict WHERE workspace_id = $1 AND (project_id = $2 OR $2 = ANY(target_project_ids));

-- name: DeleteReviewVerdictsForWorkspace :exec
DELETE FROM issue_review_verdict WHERE workspace_id = $1;
