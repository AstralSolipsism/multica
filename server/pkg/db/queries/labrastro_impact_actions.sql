-- name: RecordImpactAction :exec
INSERT INTO project_baseline_impact_action (
    workspace_id, project_id, idempotency_key, source_revision_id, clause_id,
    action_kind, target_project_id, target_issue_id, comment_id, executed_by_type, executed_by, execution_task_id
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12);

-- name: ListImpactActions :many
SELECT a.*, i.project_id AS current_project_id, i.number, v.id AS clause_version_id
FROM project_baseline_impact_action a
JOIN issue i ON i.workspace_id = a.workspace_id AND i.id = a.target_issue_id
-- An editorial revision may precede the first approval or replace it later.
-- Only the approval in force at the recorded action can still be pending.
LEFT JOIN project_baseline_clause_version origin ON origin.workspace_id = a.workspace_id AND origin.project_id = a.project_id
  AND origin.clause_id = a.clause_id AND origin.revision_id = a.source_revision_id
LEFT JOIN project_baseline_clause_version v ON v.workspace_id = a.workspace_id AND v.project_id = a.project_id
  AND v.clause_id = a.clause_id AND v.semantic_version_id = origin.id
  AND v.version_state = 'approved_pending' AND v.approved_at <= a.created_at
WHERE a.workspace_id = $1 AND a.project_id = $2
  AND a.idempotency_key = ANY(sqlc.arg(keys)::text[]);

-- name: LockImpactBinding :one
SELECT b.* FROM issue_baseline_clause_binding b
JOIN project_engineering e ON e.workspace_id = b.workspace_id AND e.project_id = b.issue_project_id AND e.enabled
WHERE b.workspace_id = $1 AND b.issue_project_id = $2 AND b.issue_id = $3
  AND b.target_project_id = $4 AND b.clause_id = $5 AND b.id = $6 AND b.target_clause_version_id = $7
FOR UPDATE OF b;

-- name: ImpactDiscussion :one
-- Prefer the open thread used for this clause, then the pinned or most recent discussion.
SELECT c.id FROM comment c
WHERE c.workspace_id = $1 AND c.issue_id = $2 AND c.parent_id IS NULL
  AND c.deleted_at IS NULL AND c.resolved_at IS NULL AND c.type = 'comment' AND c.question IS NULL
ORDER BY EXISTS (
    SELECT 1 FROM project_baseline_impact_action a
    JOIN comment reply ON reply.workspace_id = a.workspace_id AND reply.id = a.comment_id
    WHERE a.workspace_id = c.workspace_id AND a.target_issue_id = c.issue_id
      AND a.clause_id = $3 AND reply.parent_id = c.id
) DESC, c.pinned_at DESC NULLS LAST, c.created_at DESC, c.id DESC
LIMIT 1 FOR UPDATE OF c;

-- name: DeleteImpactActionsForIssue :exec
DELETE FROM project_baseline_impact_action WHERE workspace_id = $1 AND target_issue_id = $2;

-- name: DeleteImpactActionsForProject :exec
DELETE FROM project_baseline_impact_action WHERE workspace_id = $1 AND (project_id = $2 OR target_project_id = $2);

-- name: DeleteImpactActionsForWorkspace :exec
DELETE FROM project_baseline_impact_action WHERE workspace_id = $1;
