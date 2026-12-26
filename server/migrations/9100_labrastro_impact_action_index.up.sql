CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_project_baseline_impact_action
    ON project_baseline_impact_action (workspace_id, target_issue_id, clause_id);
