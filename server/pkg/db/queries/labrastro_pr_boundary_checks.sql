-- name: CreatePRBoundaryCheck :one
INSERT INTO issue_pr_boundary_check (
    workspace_id, project_id, issue_id, pull_request_kind, pull_request_id, head_sha, base_sha,
    c4_revision_id, c4_revision_number, c4_page_slug, status,
    allowed_count, forbidden_count, unknown_count, uncovered_count, findings
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
RETURNING *;

-- name: LatestPRBoundaryCheck :one
SELECT * FROM issue_pr_boundary_check
WHERE workspace_id = $1 AND issue_id = $2 AND project_id IS NOT DISTINCT FROM $3
  AND (sqlc.arg('head')::text = '' OR head_sha = sqlc.arg('head'))
  AND (sqlc.narg('pr')::uuid IS NULL OR pull_request_id = sqlc.narg('pr'))
  AND (sqlc.narg('revision')::uuid IS NULL OR c4_revision_id = sqlc.narg('revision'))
ORDER BY created_at DESC, id DESC LIMIT 1;

-- name: BoundaryLinkedPR :one
SELECT 'github'::text AS kind, pr.head_sha
FROM issue_pull_request link JOIN github_pull_request pr ON pr.id = link.pull_request_id
WHERE pr.workspace_id = $1 AND link.issue_id = $2 AND pr.id = $3
UNION ALL
SELECT 'vcs'::text, pr.head_sha
FROM issue_vcs_pull_request link JOIN vcs_pull_request pr ON pr.id = link.pull_request_id
WHERE pr.workspace_id = $1 AND link.issue_id = $2 AND pr.id = $3;

-- name: BoundaryClauseVersions :many
-- A page can contain other clauses saved after the section owning the model.
SELECT c.clause_key, ev.revision_id AS effective, tv.revision_id AS target,
       ev.content_sha256 AS effective_hash, tv.content_sha256 AS target_hash,
       tv.applies_to_scope, tv.approved_at, COALESCE(m.milestone::text, '')::text AS milestone
FROM project_baseline_clause c
LEFT JOIN project_baseline_clause_version ev ON ev.workspace_id = c.workspace_id
  AND ev.project_id = c.project_id AND ev.clause_id = c.id AND ev.id = c.effective_version_id
LEFT JOIN issue_baseline_clause_binding b ON b.workspace_id = c.workspace_id
  AND b.issue_project_id = c.project_id AND b.target_project_id = c.project_id
  AND b.clause_id = c.id AND b.issue_id = $3
LEFT JOIN project_baseline_clause_version tv ON tv.workspace_id = c.workspace_id
  AND tv.project_id = c.project_id AND tv.clause_id = c.id AND tv.id = b.target_clause_version_id
  AND tv.version_state IN ('effective', 'approved_pending')
LEFT JOIN project_engineering_issue_milestone m ON m.workspace_id = c.workspace_id
  AND m.project_id = c.project_id AND m.issue_id = b.issue_id
WHERE c.workspace_id = $1 AND c.project_id = $2 AND NOT c.retired;

-- name: BoundaryWikiRevisions :many
-- The substring is a coarse prefilter. The Wiki parser identifies actual fences.
SELECT sqlc.embed(p), sqlc.embed(r), COALESCE(e.enabled, false)::boolean AS enabled
FROM project_baseline_page p
LEFT JOIN project_engineering e ON e.workspace_id = p.workspace_id AND e.project_id = p.project_id
JOIN project_baseline_revision r ON r.workspace_id = p.workspace_id AND r.project_id = p.project_id AND r.page_id = p.id
WHERE p.workspace_id = $1 AND p.project_id = $2 AND p.archived_at IS NULL
  AND (r.id = sqlc.narg('revision')::uuid OR r.revision_number = sqlc.arg('number')::int
       OR (sqlc.narg('revision')::uuid IS NULL AND sqlc.arg('number') = 0
           AND (r.id = p.current_revision_id OR r.id = ANY(sqlc.arg('versions')::uuid[]))))
  AND strpos(lower(r.content_markdown), 'c4') > 0
ORDER BY r.revision_number DESC;

-- name: DeleteIssuePRBoundaryChecks :exec
DELETE FROM issue_pr_boundary_check WHERE workspace_id = $1 AND issue_id = $2;

-- name: DeleteProjectPRBoundaryChecks :exec
DELETE FROM issue_pr_boundary_check WHERE workspace_id = $1 AND project_id = $2;

-- name: DeleteWorkspacePRBoundaryChecks :exec
DELETE FROM issue_pr_boundary_check WHERE workspace_id = $1;
