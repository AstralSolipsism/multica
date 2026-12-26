CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_issue_contract_assembly_receipt ON issue_contract_assembly_receipt (workspace_id, issue_id, created_at DESC);
