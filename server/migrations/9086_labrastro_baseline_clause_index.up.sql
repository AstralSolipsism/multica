CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_baseline_clause ON project_baseline_clause (workspace_id, project_id, clause_kind, clause_key) WHERE NOT retired;
