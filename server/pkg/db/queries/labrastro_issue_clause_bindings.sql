-- name: ListIssueBaselineClauseBindings :many
WITH bindings AS (
    SELECT b.*, i.project_id AS current_project_id, i.number AS issue_number,
           i.title AS issue_title, i.status AS issue_status, i.created_at AS issue_created_at,
           (e.project_id IS NOT NULL AND te.project_id IS NOT NULL)::boolean AS engineering_enabled,
           (te.project_id IS NULL)::boolean AS target_disabled,
           (i.project_id IS DISTINCT FROM b.issue_project_id
            OR i.status = ANY(sqlc.arg('completed_status_keys')::text[])
            OR e.project_id IS NULL OR te.project_id IS NULL)::boolean AS historical
    FROM issue_baseline_clause_binding b
    JOIN issue i ON i.workspace_id = b.workspace_id AND i.id = b.issue_id
    -- Keep the bindings excluded by ListIssueContractTargets as pinned history.
    LEFT JOIN project_engineering e ON e.workspace_id = b.workspace_id AND e.project_id = b.issue_project_id AND e.enabled
    LEFT JOIN project_engineering te ON te.workspace_id = b.workspace_id AND te.project_id = b.target_project_id AND te.enabled
    WHERE b.workspace_id = $1
      AND (sqlc.narg('issue_id')::uuid IS NULL OR b.issue_id = sqlc.narg('issue_id')::uuid)
      AND (sqlc.narg('target_project_id')::uuid IS NULL OR b.target_project_id = sqlc.narg('target_project_id')::uuid)
      AND (sqlc.narg('clause_id')::uuid IS NULL OR b.clause_id = sqlc.narg('clause_id')::uuid)
)
SELECT b.id, b.workspace_id, b.issue_id, b.issue_project_id, b.current_project_id, b.target_project_id,
       b.clause_id, b.relation_kind, b.basis_clause_version_id, b.target_clause_version_id,
       b.executed_by_type, b.executed_by, b.execution_task_id,
       b.created_at, b.updated_at, b.historical, b.engineering_enabled, b.target_disabled,
       c.clause_key, p.id AS page_id, p.slug AS page_slug, tr.title AS page_title,
       CASE WHEN sqlc.narg('page_id')::uuid IS NULL THEN tr.content_markdown ELSE '' END::text AS content_markdown,
       bv.semantic_version_id AS basis_semantic_id, tv.semantic_version_id AS target_semantic_id,
       tv.content_sha256 AS target_hash, (tr.id <> p.current_revision_id) AS pinned_revision,
       tv.applies_to_scope, tv.approved_at, b.issue_created_at, COALESCE(m.milestone::text, '')::text AS milestone,
       b.issue_number, b.issue_title, b.issue_status,
       bv.id AS basis_id, br.revision_number AS basis_revision_number, bv.version_state AS basis_version_state,
       tv.id AS target_id, tr.revision_number AS target_revision_number, tv.version_state AS target_version_state,
       lv.id AS latest_effective_id, lr.revision_number AS latest_effective_revision_number,
       lv.version_state AS latest_effective_version_state,
       (bv.id IS NOT NULL AND bv.semantic_version_id <> lv.semantic_version_id) AS basis_superseded,
       COALESCE(tv.semantic_version_id = lv.semantic_version_id, false)::boolean AS target_matches_effective
FROM bindings b
JOIN project_baseline_clause c ON c.workspace_id = b.workspace_id AND c.project_id = b.target_project_id AND c.id = b.clause_id
LEFT JOIN project_baseline_clause_version bv ON bv.workspace_id = b.workspace_id AND bv.project_id = b.target_project_id AND bv.clause_id = b.clause_id AND bv.id = b.basis_clause_version_id
LEFT JOIN project_baseline_revision br ON br.workspace_id = bv.workspace_id AND br.project_id = bv.project_id AND br.id = bv.revision_id
JOIN project_baseline_clause_version tv ON tv.workspace_id = b.workspace_id AND tv.project_id = b.target_project_id AND tv.clause_id = b.clause_id AND tv.id = b.target_clause_version_id
JOIN project_baseline_revision tr ON tr.workspace_id = tv.workspace_id AND tr.project_id = tv.project_id AND tr.id = tv.revision_id
-- Revision numbers are local to a page. A clause can move after delivery.
JOIN project_baseline_page p ON p.workspace_id = c.workspace_id AND p.project_id = c.project_id AND p.id = tr.page_id
LEFT JOIN project_engineering_issue_milestone m ON m.workspace_id = b.workspace_id AND m.project_id = b.target_project_id AND m.issue_id = b.issue_id
LEFT JOIN project_baseline_clause_version lv ON lv.workspace_id = c.workspace_id AND lv.project_id = c.project_id AND lv.clause_id = c.id AND lv.id = c.effective_version_id
LEFT JOIN project_baseline_revision lr ON lr.workspace_id = lv.workspace_id AND lr.project_id = lv.project_id AND lr.id = lv.revision_id
WHERE (sqlc.arg('include_completed')::boolean OR NOT b.historical)
  AND (sqlc.narg('page_id')::uuid IS NULL OR c.page_id = sqlc.narg('page_id')::uuid)
ORDER BY b.created_at DESC, b.id;

-- name: ListIssueBaselineRevisionSources :many
SELECT v.clause_id, i.id AS issue_id, i.project_id AS issue_project_id, i.number AS issue_number,
       i.title AS issue_title, i.status AS issue_status,
       p.project_id AS target_project_id, p.id AS page_id, p.slug AS page_slug, p.title AS page_title,
       (array_agg(r.revision_number ORDER BY r.created_at DESC, r.revision_number DESC))[1]::int AS revision_number,
       COALESCE((array_agg(r.change_summary ORDER BY r.created_at DESC, r.revision_number DESC)
           FILTER (WHERE btrim(r.change_summary) <> ''))[1], '')::text AS change_summary,
       max(r.created_at)::timestamptz AS updated_at
FROM project_baseline_revision r
JOIN issue i ON i.workspace_id = r.workspace_id AND i.id = r.source_issue_id
JOIN project_baseline_page p ON p.workspace_id = r.workspace_id AND p.project_id = r.project_id AND p.id = r.page_id
LEFT JOIN project_baseline_clause_version v ON sqlc.arg(group_by_clause)::boolean
  AND v.workspace_id = r.workspace_id AND v.project_id = r.project_id AND v.revision_id = r.id
WHERE r.workspace_id = $1 AND r.source_issue_id IS NOT NULL AND p.archived_at IS NULL
  AND (sqlc.narg('issue_id')::uuid IS NULL OR r.source_issue_id = sqlc.narg('issue_id')::uuid)
  AND (sqlc.narg('target_project_id')::uuid IS NULL OR r.project_id = sqlc.narg('target_project_id')::uuid)
  AND (sqlc.narg('clause_id')::uuid IS NULL OR EXISTS (
      SELECT 1 FROM project_baseline_clause_version v
      WHERE v.workspace_id = r.workspace_id AND v.project_id = r.project_id
        AND v.clause_id = sqlc.narg('clause_id')::uuid AND v.revision_id = r.id))
  AND (sqlc.arg('include_completed')::boolean OR NOT i.status = ANY(sqlc.arg('completed_status_keys')::text[]))
GROUP BY v.clause_id, i.id, i.project_id, i.number, i.title, i.status, p.project_id, p.id, p.slug, p.title
ORDER BY max(r.created_at) DESC, p.id;

-- name: LockIssueBaselineBindingWorkspace :one
SELECT id FROM workspace WHERE id = $1 FOR KEY SHARE;

-- name: LockIssueBaselineBindingProjects :many
SELECT id FROM project
WHERE workspace_id = $1 AND id = ANY(sqlc.arg('project_ids')::uuid[])
ORDER BY id
FOR KEY SHARE;

-- name: LockIssueBaselineBindingIssue :one
SELECT id, project_id, status FROM issue
WHERE workspace_id = $1 AND id = $2
FOR KEY SHARE;

-- name: GetIssueBaselineClauseBindingTarget :one
SELECT target_project_id FROM issue_baseline_clause_binding
WHERE workspace_id = $1 AND issue_id = $2 AND id = $3 AND issue_project_id = $4;

-- name: LockIssueBaselineClauseBinding :one
-- A replacement or removal must still be allowed on the old pair of projects.
SELECT b.target_project_id,
       (e.project_id IS NOT NULL AND te.project_id IS NOT NULL)::boolean AS engineering_enabled
FROM issue_baseline_clause_binding b
LEFT JOIN project_engineering e ON e.workspace_id = b.workspace_id AND e.project_id = b.issue_project_id AND e.enabled
LEFT JOIN project_engineering te ON te.workspace_id = b.workspace_id AND te.project_id = b.target_project_id AND te.enabled
WHERE b.workspace_id = $1 AND b.issue_id = $2 AND b.id = $3 AND b.issue_project_id = $4
FOR UPDATE OF b;

-- name: GetIssueBaselineBindingClause :one
-- Both projects are locked by the caller before this read.
SELECT c.effective_version_id, b.issue_project_id AS bound_project_id,
       b.id AS binding_id, b.basis_clause_version_id, b.target_clause_version_id,
       (e.project_id IS NOT NULL AND te.project_id IS NOT NULL)::boolean AS engineering_enabled
FROM project_baseline_clause c
LEFT JOIN issue_baseline_clause_binding b ON b.workspace_id = c.workspace_id AND b.clause_id = c.id
    AND b.issue_id = sqlc.arg('issue_id')::uuid AND b.relation_kind = sqlc.arg('relation_kind')
LEFT JOIN project_engineering e ON e.workspace_id = c.workspace_id AND e.project_id = sqlc.arg('issue_project_id')::uuid AND e.enabled
LEFT JOIN project_engineering te ON te.workspace_id = c.workspace_id AND te.project_id = c.project_id AND te.enabled
WHERE c.workspace_id = $1 AND c.project_id = $2 AND c.id = $3 AND NOT c.retired;

-- name: GetIssueBaselineBindingClauseIncludingRetired :one
SELECT * FROM project_baseline_clause
WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: UpdateIssueBaselineClauseBindingIssueProject :exec
UPDATE issue_baseline_clause_binding SET issue_project_id = $3
WHERE workspace_id = $1 AND issue_id = $2 AND issue_project_id = sqlc.arg('previous_project_id');

-- name: DeleteIssueBaselineClauseBindingsForIssueProject :exec
DELETE FROM issue_baseline_clause_binding
WHERE workspace_id = $1 AND issue_id = $2 AND issue_project_id = $3;

-- name: GetIssueBaselineBindingClauseVersion :one
SELECT v.*, r.revision_number FROM project_baseline_clause_version v
JOIN project_baseline_revision r ON r.workspace_id = v.workspace_id AND r.project_id = v.project_id AND r.id = v.revision_id
WHERE v.workspace_id = $1 AND v.project_id = $2 AND v.clause_id = $3 AND v.id = $4;

-- name: UpsertIssueBaselineClauseBinding :one
INSERT INTO issue_baseline_clause_binding (
    workspace_id, issue_id, issue_project_id, target_project_id, clause_id,
    relation_kind, basis_clause_version_id, target_clause_version_id, executed_by_type, executed_by, execution_task_id
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
ON CONFLICT (workspace_id, issue_id, clause_id, relation_kind) DO UPDATE SET
    issue_project_id = EXCLUDED.issue_project_id,
    target_project_id = EXCLUDED.target_project_id,
    basis_clause_version_id = EXCLUDED.basis_clause_version_id,
    target_clause_version_id = EXCLUDED.target_clause_version_id,
    executed_by_type = EXCLUDED.executed_by_type, executed_by = EXCLUDED.executed_by, execution_task_id = EXCLUDED.execution_task_id,
    updated_at = clock_timestamp()
WHERE sqlc.arg('allow_update')::boolean AND issue_baseline_clause_binding.issue_project_id = EXCLUDED.issue_project_id
RETURNING id;

-- name: UpdateIssueBaselineClauseBinding :one
UPDATE issue_baseline_clause_binding SET
    issue_project_id = $4, target_project_id = $5, clause_id = $6,
    relation_kind = $7, basis_clause_version_id = $8, target_clause_version_id = $9,
    executed_by_type = $10, executed_by = $11, execution_task_id = $12,
    updated_at = clock_timestamp()
WHERE workspace_id = $1 AND issue_id = $2 AND id = $3
RETURNING id;

-- name: DeleteIssueBaselineClauseBinding :execrows
DELETE FROM issue_baseline_clause_binding WHERE workspace_id = $1 AND issue_id = $2 AND id = $3;
