CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_issue_pr_boundary_check
    ON issue_pr_boundary_check (workspace_id, issue_id, created_at DESC);
