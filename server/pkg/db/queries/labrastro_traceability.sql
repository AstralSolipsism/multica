-- name: ListTraceabilityContractTargets :many
-- Digest the full set of pinned obligations, including other pages and
-- projects, without assembling a task prompt or reopening terminal issues.
SELECT b.issue_id, b.issue_project_id, b.target_project_id, b.clause_id, b.relation_kind,
       v.semantic_version_id, v.version_state, v.applies_to_scope, v.approved_at,
       COALESCE(m.milestone::text, '')::text AS milestone, basis.semantic_version_id AS basis_semantic_id,
       (e.project_id IS NOT NULL AND te.project_id IS NOT NULL)::boolean AS engineering_enabled
FROM issue_baseline_clause_binding b
JOIN project_baseline_clause_version v ON v.workspace_id = b.workspace_id AND v.project_id = b.target_project_id
    AND v.clause_id = b.clause_id AND v.id = b.target_clause_version_id
LEFT JOIN project_engineering_issue_milestone m ON m.workspace_id = b.workspace_id AND m.project_id = b.target_project_id AND m.issue_id = b.issue_id
LEFT JOIN project_baseline_clause_version basis ON basis.workspace_id = b.workspace_id AND basis.project_id = b.target_project_id
    AND basis.clause_id = b.clause_id AND basis.id = b.basis_clause_version_id AND b.relation_kind = 'changes'
LEFT JOIN project_engineering e ON e.workspace_id = b.workspace_id AND e.project_id = b.issue_project_id AND e.enabled
LEFT JOIN project_engineering te ON te.workspace_id = b.workspace_id AND te.project_id = b.target_project_id AND te.enabled
WHERE b.workspace_id = $1 AND b.issue_id = ANY(sqlc.arg(issue_ids)::uuid[]);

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
