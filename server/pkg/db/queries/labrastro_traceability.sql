-- name: ListTraceabilityReceipts :many
SELECT id, issue_id, task_id, workflow_step, snapshot_sha256, assembled_clauses, omitted_clauses, created_at
FROM issue_contract_assembly_receipt
WHERE workspace_id = $1 AND issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
  AND NOT (issue_project_id = ANY(sqlc.arg(hidden_project_ids)::uuid[]))
  AND NOT (target_project_ids && sqlc.arg(hidden_project_ids)::uuid[])
ORDER BY created_at DESC, id DESC;

-- name: ListTraceabilityEvidence :many
-- A comment can be edited or withdrawn after approval. Never read unrelated bodies.
SELECT c.issue_id, c.id, c.revision,
       CASE WHEN starts_with(c.content, '/note N/A ') THEN c.content ELSE '' END::text AS note
FROM comment c
WHERE c.workspace_id = $1 AND c.issue_id = ANY(sqlc.arg(issue_ids)::uuid[]) AND c.deleted_at IS NULL
  AND (c.id = ANY(sqlc.arg(ref_ids)::uuid[]) OR starts_with(c.content, '/note N/A '))
UNION ALL
SELECT a.issue_id, a.id, 0::bigint, ''::text
FROM attachment a
WHERE a.workspace_id = $1 AND a.issue_id = ANY(sqlc.arg(issue_ids)::uuid[]) AND a.id = ANY(sqlc.arg(ref_ids)::uuid[])
ORDER BY id DESC;
