-- name: LabrastroListBaselineThreads :many
SELECT * FROM project_baseline_thread WHERE workspace_id = $1 AND project_id = $2 AND page_id = $3
ORDER BY updated_at DESC, id;

-- name: LabrastroGetBaselineThread :one
SELECT * FROM project_baseline_thread WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: LabrastroLockBaselineThread :one
SELECT * FROM project_baseline_thread WHERE workspace_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE;

-- name: LabrastroCreateBaselineThread :one
INSERT INTO project_baseline_thread (workspace_id, project_id, page_id, anchor_kind, section_anchor, section_title,
    quote_exact, quote_prefix, quote_suffix, quote_start, anchor_revision_number, issue_id, created_by_type, created_by_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *;

-- name: LabrastroBindBaselineThread :exec
UPDATE project_baseline_thread SET issue_id = $4 WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: LabrastroTouchBaselineThread :exec
UPDATE project_baseline_thread SET updated_at = now() WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: LabrastroResolveBaselineThread :exec
UPDATE project_baseline_thread SET resolved_at = $4, resolved_by_type = $5, resolved_by_id = $6, updated_at = now()
WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: LabrastroDeleteEmptyBaselineThread :exec
DELETE FROM project_baseline_thread t WHERE t.workspace_id = $1 AND t.project_id = $2 AND t.id = $3
AND t.issue_id IS NULL
AND NOT EXISTS (SELECT 1 FROM project_baseline_comment c WHERE c.workspace_id = t.workspace_id AND c.project_id = t.project_id AND c.thread_id = t.id);

-- name: LabrastroListBaselineComments :many
SELECT * FROM project_baseline_comment WHERE workspace_id = $1 AND project_id = $2 AND thread_id = ANY(sqlc.arg('thread_ids')::uuid[])
ORDER BY created_at, id;

-- name: LabrastroGetBaselineComment :one
SELECT * FROM project_baseline_comment WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: LabrastroCreateBaselineComment :one
INSERT INTO project_baseline_comment (workspace_id, project_id, thread_id, body_markdown, author_type, author_id, author_task_id)
VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;

-- name: LabrastroEditBaselineComment :exec
UPDATE project_baseline_comment SET body_markdown = $4, edited_at = now() WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: LabrastroDeleteBaselineComment :exec
DELETE FROM project_baseline_comment WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: LabrastroListBaselineIssueThreads :many
SELECT sqlc.embed(t), p.slug AS page_slug, p.title AS page_title, p.current_revision_id
FROM project_baseline_thread t
JOIN issue i ON i.id = t.issue_id AND i.workspace_id = t.workspace_id AND i.project_id = t.project_id
JOIN project_baseline_page p ON p.id = t.page_id AND p.workspace_id = t.workspace_id AND p.project_id = t.project_id
WHERE t.workspace_id = $1 AND t.project_id = $2 AND p.archived_at IS NULL
AND (sqlc.narg('issue_id')::uuid IS NULL OR t.issue_id = sqlc.narg('issue_id')::uuid)
AND (sqlc.arg('state')::text = 'all' OR (t.resolved_at IS NOT NULL) = (sqlc.arg('state')::text = 'resolved'))
ORDER BY t.updated_at DESC, t.id;

-- name: LabrastroListBaselineIssueRevisions :many
SELECT
    r.source_issue_id::uuid AS issue_id,
    p.id AS page_id,
    p.slug AS page_slug,
    p.title AS page_title,
    max(r.created_at)::timestamptz AS updated_at,
    COALESCE(
        (array_agg(r.change_summary ORDER BY r.created_at DESC, r.revision_number DESC)
            FILTER (WHERE btrim(r.change_summary) <> ''))[1],
        ''
    )::text AS change_summary
FROM project_baseline_revision r
JOIN issue i ON i.id = r.source_issue_id AND i.workspace_id = r.workspace_id AND i.project_id = r.project_id
JOIN project_baseline_page p ON p.id = r.page_id AND p.workspace_id = r.workspace_id AND p.project_id = r.project_id
WHERE r.workspace_id = $1 AND r.project_id = $2
  AND p.archived_at IS NULL
  AND r.source_issue_id IS NOT NULL
  AND (sqlc.narg('issue_id')::uuid IS NULL OR r.source_issue_id = sqlc.narg('issue_id')::uuid)
GROUP BY r.source_issue_id, p.id, p.slug, p.title
ORDER BY max(r.created_at) DESC, p.id;
