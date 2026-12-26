CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_issue_baseline_clause_binding ON issue_baseline_clause_binding (workspace_id, issue_id, clause_id, relation_kind);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_issue_baseline_clause_binding_reverse ON issue_baseline_clause_binding (workspace_id, target_project_id, clause_id, issue_id);
