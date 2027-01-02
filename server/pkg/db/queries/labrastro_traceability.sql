-- name: ListTraceabilityContractTargets :many
-- Digest the full set of pinned obligations, including other pages and
-- projects, without assembling a task prompt or reopening terminal issues.
SELECT b.issue_id, b.issue_project_id, b.target_project_id, b.clause_id, b.relation_kind, b.target_clause_version_id,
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

-- name: ListTraceabilityBoundaryClauseVersions :many
-- Share unbound clauses across the project. Only matching delivery bindings
-- add rows, even when many issues use the same effective versions.
SELECT c.project_id, c.clause_key, c.id AS clause_id, c.clause_kind, c.page_id, page.slug,
       ev.revision_id AS effective, ev.content_sha256 AS effective_hash,
       b.issue_id, tv.revision_id AS target, tv.content_sha256 AS target_hash,
       tv.applies_to_scope, tv.approved_at, COALESCE(m.milestone::text, '')::text AS milestone
FROM project_baseline_clause c
JOIN project_baseline_page page ON page.id=c.page_id AND page.project_id=c.project_id AND page.workspace_id=c.workspace_id
LEFT JOIN project_baseline_clause_version ev ON ev.workspace_id = c.workspace_id
  AND ev.project_id = c.project_id AND ev.clause_id = c.id AND ev.id = c.effective_version_id
LEFT JOIN issue_baseline_clause_binding b ON b.workspace_id = c.workspace_id
  AND b.target_project_id = c.project_id AND b.clause_id = c.id
  AND (b.issue_id, b.target_project_id, b.issue_project_id) IN (
      SELECT unnest(sqlc.arg(issue_ids)::uuid[]), unnest(sqlc.arg(project_ids)::uuid[]), unnest(sqlc.arg(delivery_ids)::uuid[]))
LEFT JOIN project_baseline_clause_version tv ON tv.workspace_id = c.workspace_id
  AND tv.project_id = c.project_id AND tv.clause_id = c.id AND tv.id = b.target_clause_version_id
  AND tv.version_state IN ('effective', 'approved_pending')
LEFT JOIN project_engineering_issue_milestone m ON m.workspace_id = c.workspace_id
  AND m.project_id = c.project_id AND m.issue_id = b.issue_id
WHERE c.workspace_id = $1 AND c.project_id = ANY(sqlc.arg(project_ids)::uuid[]) AND NOT c.retired;

-- name: ListTraceabilityBoundaryWikiRevisions :many
-- Each candidate revision is returned once, independently of the issue count.
SELECT sqlc.embed(p), sqlc.embed(r), COALESCE(e.enabled, false)::boolean AS enabled
FROM project_baseline_page p
LEFT JOIN project_engineering e ON e.workspace_id = p.workspace_id AND e.project_id = p.project_id
JOIN project_baseline_revision r ON r.workspace_id = p.workspace_id AND r.project_id = p.project_id AND r.page_id = p.id
WHERE p.workspace_id = $1 AND p.project_id = ANY(sqlc.arg(project_ids)::uuid[]) AND p.archived_at IS NULL
  AND (r.id = p.current_revision_id OR r.id = ANY(sqlc.arg(versions)::uuid[]))
  AND strpos(lower(r.content_markdown), 'c4') > 0
ORDER BY r.revision_number DESC;

-- name: ListTraceabilityReceipts :many
SELECT id, issue_id, task_id, workflow_step, snapshot_sha256, assembled_clauses, omitted_clauses, created_at
FROM issue_contract_assembly_receipt
WHERE workspace_id = $1 AND issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
  AND NOT (issue_project_id = ANY(sqlc.arg(hidden_project_ids)::uuid[]))
  AND NOT (target_project_ids && sqlc.arg(hidden_project_ids)::uuid[])
ORDER BY created_at DESC, id DESC;

-- name: ListTraceabilityEvidence :many
-- A comment can be edited or withdrawn after approval. Never read unrelated bodies.
SELECT c.issue_id, c.id, c.revision, COALESCE(c.review_unchanged_since, c.revision)::bigint AS unchanged_since,
       CASE WHEN starts_with(c.content, '/note N/A ') THEN c.content ELSE '' END::text AS note
FROM comment c
WHERE c.workspace_id = $1 AND c.issue_id = ANY(sqlc.arg(issue_ids)::uuid[]) AND c.deleted_at IS NULL
  AND (c.id = ANY(sqlc.arg(ref_ids)::uuid[]) OR starts_with(c.content, '/note N/A '))
UNION ALL
SELECT a.issue_id, a.id, 0::bigint, 0::bigint, ''::text
FROM attachment a
WHERE a.workspace_id = $1 AND a.issue_id = ANY(sqlc.arg(issue_ids)::uuid[]) AND a.id = ANY(sqlc.arg(ref_ids)::uuid[])
ORDER BY id DESC;
