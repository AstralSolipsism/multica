-- name: ListIssueContractProjects :many
SELECT DISTINCT target_project_id FROM issue_baseline_clause_binding
WHERE workspace_id = $1 AND issue_id = $2 AND issue_project_id = $3;

-- name: ListIssueContractTargets :many
-- The binding pins the target. The live heads only supply a drift notice.
SELECT b.target_project_id, b.clause_id, b.relation_kind,
       c.clause_key, v.id AS target_version_id, v.revision_id, v.content_sha256,
       v.semantic_version_id, v.version_state, v.applies_to_scope, v.approved_at,
       i.created_at AS issue_created_at, COALESCE(m.milestone::text, '')::text AS milestone,
       basis.id AS basis_version_id, basis.semantic_version_id AS basis_semantic_id,
       basis.revision_id AS basis_revision_id, basis.content_sha256 AS basis_hash,
       newer.id AS newer_version_id, newer.version_state AS newer_state,
       newer.semantic_version_id AS newer_semantic_id, nr.revision_number AS newer_revision
FROM issue_baseline_clause_binding b
JOIN issue i ON i.workspace_id = b.workspace_id AND i.id = b.issue_id AND i.project_id = b.issue_project_id
JOIN project_engineering e ON e.workspace_id = b.workspace_id AND e.project_id = b.issue_project_id AND e.enabled
JOIN project_engineering te ON te.workspace_id = b.workspace_id AND te.project_id = b.target_project_id AND te.enabled
JOIN project_baseline_clause c ON c.workspace_id = b.workspace_id AND c.project_id = b.target_project_id AND c.id = b.clause_id
JOIN project_baseline_clause_version v ON v.workspace_id = c.workspace_id AND v.project_id = c.project_id
    AND v.clause_id = c.id AND v.id = b.target_clause_version_id
LEFT JOIN project_engineering_issue_milestone m ON m.workspace_id = b.workspace_id AND m.project_id = b.target_project_id AND m.issue_id = b.issue_id
LEFT JOIN project_baseline_clause_version basis ON basis.workspace_id = c.workspace_id AND basis.project_id = c.project_id
    AND basis.clause_id = c.id AND basis.id = b.basis_clause_version_id AND b.relation_kind = 'changes'
LEFT JOIN project_baseline_clause_version newer ON newer.workspace_id = c.workspace_id AND newer.project_id = c.project_id
    AND newer.clause_id = c.id AND newer.id = COALESCE(c.approved_pending_version_id, c.effective_version_id)
    AND newer.created_at > v.created_at
LEFT JOIN project_baseline_revision nr ON nr.workspace_id = newer.workspace_id AND nr.project_id = newer.project_id AND nr.id = newer.revision_id
WHERE b.workspace_id = $1 AND b.issue_id = $2 AND b.issue_project_id = $3
  AND (sqlc.narg('locked_projects')::uuid[] IS NULL OR b.target_project_id = ANY(sqlc.narg('locked_projects')::uuid[]))
  AND (sqlc.arg(include_terminal)::boolean OR (
      i.status NOT IN ('done', 'cancelled')
      AND NOT EXISTS (SELECT 1 FROM issue_status s
                      WHERE s.workspace_id = i.workspace_id AND s.key = i.status AND s.category IN ('done', 'closed'))
  ))
ORDER BY b.target_project_id, b.clause_id, b.relation_kind;

-- name: ListContractTargetRevisionsByID :many
-- Historical reads resolve the page by its current slug, then pin the revision.
SELECT r.id, r.page_id, p.slug, r.revision_number, r.content_markdown
FROM project_baseline_revision r
JOIN project_baseline_page p ON p.workspace_id = r.workspace_id AND p.project_id = r.project_id AND p.id = r.page_id
WHERE r.workspace_id = $1 AND r.project_id = $2 AND r.id = ANY(sqlc.arg('ids')::uuid[]);

-- name: RecordContractAssembly :exec
INSERT INTO issue_contract_assembly_receipt (
    workspace_id, issue_project_id, issue_id, task_id, trigger_phase, workflow_step,
    target_project_ids, snapshot_sha256, assembled_clauses, omitted_clauses, budget_runes, used_runes
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12);

-- name: ListContractAssemblyReceipts :one
-- Never present a partial receipt under the original full snapshot's digest.
SELECT COALESCE(jsonb_agg(r ORDER BY r.created_at DESC, r.id DESC), '[]')::jsonb
FROM (
    SELECT a.id, a.issue_project_id, a.task_id, a.trigger_phase, a.workflow_step, a.snapshot_sha256,
           a.assembled_clauses, a.omitted_clauses, a.budget_runes, a.used_runes, a.created_at
    FROM issue_contract_assembly_receipt a
    JOIN issue i ON i.workspace_id = a.workspace_id AND i.id = a.issue_id
    WHERE a.workspace_id = $1 AND a.issue_id = $2
        AND i.project_id IS NOT DISTINCT FROM sqlc.narg('issue_project_id')::uuid
        AND NOT (a.issue_project_id = ANY(sqlc.arg('hidden_project_ids')::uuid[]))
        AND NOT (a.target_project_ids && sqlc.arg('hidden_project_ids')::uuid[])
) r;

-- name: DeleteContractAssembliesForIssue :exec
DELETE FROM issue_contract_assembly_receipt WHERE workspace_id = $1 AND issue_id = $2;

-- name: DeleteContractAssembliesForProject :exec
DELETE FROM issue_contract_assembly_receipt
WHERE workspace_id = $1 AND (issue_project_id = $2 OR $2 = ANY(target_project_ids));

-- name: DeleteContractAssembliesForWorkspace :exec
DELETE FROM issue_contract_assembly_receipt WHERE workspace_id = $1;
