CREATE TABLE project_baseline_impact_action (
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    idempotency_key text NOT NULL,
    source_revision_id uuid NOT NULL,
    clause_id uuid NOT NULL,
    action_kind text NOT NULL CHECK (action_kind IN ('rebind_unstarted', 'notify_in_flight', 'create_gap_issue')),
    target_project_id uuid NOT NULL,
    target_issue_id uuid NOT NULL,
    comment_id uuid,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (workspace_id, project_id, idempotency_key)
);
