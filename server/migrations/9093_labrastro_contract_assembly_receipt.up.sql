CREATE TABLE issue_contract_assembly_receipt (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL,
    issue_project_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    task_id uuid NOT NULL,
    trigger_phase text NOT NULL CHECK (trigger_phase IN ('claim', 'resume', 'handoff')),
    workflow_step text NOT NULL,
    target_project_ids uuid[] NOT NULL,
    snapshot_sha256 text NOT NULL,
    assembled_clauses jsonb NOT NULL,
    omitted_clauses jsonb NOT NULL,
    budget_runes integer NOT NULL,
    used_runes integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
