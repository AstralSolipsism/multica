CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_baseline_section_summary
    ON project_baseline_section_summary (workspace_id, project_id, content_sha256);
