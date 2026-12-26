CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_baseline_clause_lineage ON project_baseline_clause_lineage (workspace_id, project_id, from_clause_id, created_at);
