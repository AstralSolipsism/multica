CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_project_wiki_change_proposal
    ON project_wiki_change_proposal (workspace_id, project_id, status, created_at DESC);
