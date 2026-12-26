CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_issue_baseline_clause_binding_reverse ON issue_baseline_clause_binding (workspace_id, target_project_id, clause_id, issue_id);
