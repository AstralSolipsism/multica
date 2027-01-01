-- name: LockReviewPatch :one
-- Pin the PR and link through the append, including a same-head retarget.
WITH gh AS (
    SELECT pr.head_sha, pr.base_sha, pr.changed_files, pr.repo_owner, pr.repo_name, 'https://github.com'::text AS instance_url
    FROM issue_pull_request link JOIN github_pull_request pr ON pr.id = link.pull_request_id
    WHERE pr.workspace_id = $1 AND link.issue_id = $2 AND pr.id = $3 FOR SHARE
), vcs AS (
    SELECT pr.head_sha, pr.base_sha, pr.changed_files, pr.repo_owner, pr.repo_name, COALESCE(vc.instance_url, '')::text AS instance_url
    FROM issue_vcs_pull_request link JOIN vcs_pull_request pr ON pr.id = link.pull_request_id
    LEFT JOIN vcs_connection vc ON vc.id = pr.connection_id AND vc.workspace_id = pr.workspace_id
    WHERE pr.workspace_id = $1 AND link.issue_id = $2 AND pr.id = $3 FOR SHARE OF link, pr
)
SELECT 'github'::text AS kind, gh.* FROM gh
UNION ALL
SELECT 'vcs'::text, vcs.* FROM vcs;

-- name: CreateReviewVerdict :one
INSERT INTO issue_review_verdict (
    workspace_id, project_id, issue_id, pull_request_kind, pull_request_id, head_sha, base_sha,
    stage_kind, verdict, reviewed_paths, contract_snapshot_sha256, target_project_ids,
    clause_versions, summary, evidence_refs, actor_type, actor_id, task_id, qa_record
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
RETURNING *;

-- name: CanAnswerQARecheck :one
-- The caller already holds the issue lock. Only an explicit response to
-- this request may discharge it, even when two requests cover the same file.
SELECT EXISTS (
    SELECT 1 FROM issue_review_verdict
    WHERE workspace_id = $1 AND project_id = $2 AND issue_id = $3
      AND pull_request_kind = $4 AND pull_request_id = $5 AND id = $6
      AND stage_kind = 'qa' AND verdict = 'blocked' AND qa_record->>'request_recheck' = 'true'
      AND reviewed_paths <@ sqlc.arg(paths)::jsonb
      AND NOT (target_project_ids && sqlc.arg(hidden_ids)::uuid[])
);

-- name: ListReviewVerdicts :many
-- Use the delivery that preceded this decision, even if the run later
-- advanced the issue. Unbound runs have only the claim snapshot.
SELECT sqlc.embed(v), i.creator_type, i.creator_id,
       COALESCE(r.workflow_step, t.issue_snapshot->>'workflow_step', '')::text AS claimed_step
FROM issue_review_verdict v
JOIN issue i ON i.workspace_id = v.workspace_id AND i.id = v.issue_id
LEFT JOIN agent_task_queue t ON t.id = v.task_id AND t.issue_id = v.issue_id AND t.agent_id = v.actor_id
LEFT JOIN LATERAL (
    SELECT a.workflow_step FROM issue_contract_assembly_receipt a
    WHERE a.workspace_id = v.workspace_id AND a.issue_id = v.issue_id
      AND a.issue_project_id = v.project_id AND a.task_id = v.task_id AND a.created_at <= v.created_at
    ORDER BY a.created_at DESC, a.id DESC LIMIT 1
) r ON true
WHERE v.workspace_id = $1 AND v.issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
ORDER BY v.created_at DESC, v.id DESC;

-- name: ListReviewSquadMembers :many
-- A delegated reviewer's task need not carry the squad routing ID.
SELECT s.id AS squad_id, s.leader_id, m.member_type, m.member_id
FROM squad s LEFT JOIN squad_member m ON m.squad_id = s.id
WHERE s.workspace_id = $1 AND s.archived_at IS NULL AND s.id = ANY(sqlc.arg(squad_ids)::uuid[]);

-- name: ListReviewPatches :many
-- Only findings from the current comparison may supplement a partial delta.
-- The matrix supplies the delivery project even after an issue moves.
WITH requested AS (
    SELECT unnest(sqlc.arg(issue_ids)::uuid[]) AS issue_id,
           unnest(sqlc.arg(project_ids)::uuid[]) AS project_id
), linked AS (
    SELECT 'github'::text AS kind, link.issue_id, pr.id, pr.pr_number, pr.head_sha, pr.base_sha, pr.html_url, pr.state, pr.changed_files,
           pr.repo_owner, pr.repo_name, 'https://github.com'::text AS instance_url
    FROM issue_pull_request link JOIN github_pull_request pr ON pr.id = link.pull_request_id
    WHERE pr.workspace_id = $1 AND link.issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
    UNION ALL
    SELECT 'vcs'::text, link.issue_id, pr.id, pr.pr_number, pr.head_sha, pr.base_sha, pr.html_url, pr.state, pr.changed_files,
           pr.repo_owner, pr.repo_name, COALESCE(vc.instance_url, '')
    FROM issue_vcs_pull_request link JOIN vcs_pull_request pr ON pr.id = link.pull_request_id
    LEFT JOIN vcs_connection vc ON vc.id = pr.connection_id AND vc.workspace_id = pr.workspace_id
    WHERE pr.workspace_id = $1 AND link.issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
)
SELECT p.*, b.id AS check_id, COALESCE(b.status, '')::text AS boundary_status, b.boundary_scope,
       b.c4_revision_id, COALESCE(b.c4_revision_number, 0)::int AS c4_revision_number,
       COALESCE(b.findings, '[]')::jsonb AS findings,
       (b.id IS NULL AND EXISTS (
           SELECT 1 FROM issue_pr_boundary_check prev
           WHERE prev.workspace_id = $1 AND prev.issue_id = p.issue_id AND prev.project_id = i.project_id
             AND prev.pull_request_kind = p.kind AND prev.pull_request_id = p.id
       ))::boolean AS stale_comparison
FROM linked p JOIN requested i ON i.issue_id = p.issue_id
LEFT JOIN LATERAL (
    SELECT c.id, c.status, c.c4_revision_id, c.c4_revision_number, c.findings, c.boundary_scope FROM issue_pr_boundary_check c
    WHERE c.workspace_id = $1 AND c.issue_id = p.issue_id AND c.project_id = i.project_id
      AND c.pull_request_kind = p.kind AND c.pull_request_id = p.id AND c.head_sha = p.head_sha AND c.base_sha = p.base_sha
      AND (c.status = 'no_model' OR c.input_sha256 = '' OR cardinality(c.changed_paths) >= p.changed_files)
    ORDER BY c.created_at DESC, c.id DESC LIMIT 1
) b ON true
ORDER BY p.pr_number, p.id;

-- name: ReviewBindingProjects :many
SELECT target_project_id FROM issue_baseline_clause_binding
WHERE workspace_id = $1 AND issue_id = $2 AND issue_project_id = $3
ORDER BY target_project_id;

-- name: ReviewTaskContract :one
SELECT COALESCE(r.workflow_step, t.issue_snapshot->>'workflow_step', '')::text AS claimed_step,
       COALESCE(r.snapshot_sha256, '')::text AS snapshot
FROM agent_task_queue t
LEFT JOIN LATERAL (
    SELECT a.workflow_step, a.snapshot_sha256 FROM issue_contract_assembly_receipt a
    WHERE a.workspace_id = $1 AND a.issue_id = $2 AND a.issue_project_id = $3 AND a.task_id = $4
    ORDER BY a.created_at DESC, a.id DESC LIMIT 1
) r ON true
WHERE t.id = $4 AND t.issue_id = $2 AND t.agent_id = $5;

-- name: ReviewEvidence :one
-- A passing result is attested for this comparison by the verdict's author.
-- Keep ordinary references unchanged and reject notes as test results.
SELECT COALESCE(jsonb_agg(to_jsonb(e) || CASE WHEN e.id = ANY(sqlc.arg(passed_ids)::uuid[])
    THEN '{"test_passed":true}'::jsonb ELSE '{}'::jsonb END ORDER BY e.id), '[]')::jsonb
FROM (
    SELECT c.id, 'comment'::text AS kind, c.revision FROM comment c
    WHERE c.workspace_id = $1 AND c.issue_id = $2 AND c.deleted_at IS NULL
      AND (c.id = ANY(sqlc.arg(ids)::uuid[]) OR
           (c.id = ANY(sqlc.arg(passed_ids)::uuid[]) AND NOT starts_with(c.content, '/note N/A ')))
    UNION ALL
    SELECT a.id, 'attachment'::text, NULL FROM attachment a
    WHERE a.workspace_id = $1 AND a.issue_id = $2
      AND (a.id = ANY(sqlc.arg(ids)::uuid[]) OR a.id = ANY(sqlc.arg(passed_ids)::uuid[]))
) e
HAVING count(*) = COALESCE(cardinality(sqlc.arg(ids)::uuid[]), 0) + COALESCE(cardinality(sqlc.arg(passed_ids)::uuid[]), 0);

-- name: DeleteReviewVerdictsForIssue :exec
DELETE FROM issue_review_verdict WHERE workspace_id = $1 AND issue_id = $2;

-- name: DeleteReviewVerdictsForProject :exec
DELETE FROM issue_review_verdict WHERE workspace_id = $1 AND (project_id = $2 OR $2 = ANY(target_project_ids));

-- name: DeleteReviewVerdictsForWorkspace :exec
DELETE FROM issue_review_verdict WHERE workspace_id = $1;

-- name: ListReviewCheckRuns :many
-- Only App snapshots have server-observed check runs. Read the snapshot
-- identity and its replaceable rows together, once for all linked PRs.
SELECT p.state, p.head_sha, p.base_sha, p.snapshot_head_sha, p.snapshot_fetched_at, sqlc.embed(c)
FROM github_pull_request p
JOIN github_pull_request_check_run c ON c.pr_id = p.id
WHERE p.workspace_id = $1 AND p.id = ANY(sqlc.arg(pr_ids)::uuid[]) AND p.installation_id > 0
ORDER BY p.id, c.ordinal;
