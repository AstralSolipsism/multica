CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_baseline_clause_version ON project_baseline_clause_version (workspace_id, project_id, clause_id, revision_id);
