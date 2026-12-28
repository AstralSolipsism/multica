CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_project_intent_lookup ON project_intent_check (workspace_id, project_id, issue_id, clause_id, created_at DESC);
