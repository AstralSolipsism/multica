CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_engineering_issue_milestone
    ON project_engineering_issue_milestone (workspace_id, project_id, issue_id);
