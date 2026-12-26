CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_issue_review_verdict
    ON issue_review_verdict (workspace_id, issue_id, created_at DESC, id DESC);
