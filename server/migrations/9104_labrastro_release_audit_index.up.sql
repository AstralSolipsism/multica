CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_project_engineering_release_audit
    ON project_engineering_release_audit (workspace_id, issue_id, created_at DESC, id DESC);
