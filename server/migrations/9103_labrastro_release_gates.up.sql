CREATE TABLE project_engineering_release_policy (
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    release_gate_mode text NOT NULL CHECK (release_gate_mode IN ('off','observe','warn','enforce')),
    require_review boolean NOT NULL,
    require_qa boolean NOT NULL,
    require_tests boolean NOT NULL,
    require_boundary boolean NOT NULL,
    require_decisions boolean NOT NULL,
    PRIMARY KEY (workspace_id, project_id)
);

CREATE TABLE project_engineering_release_audit (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    operation text NOT NULL,
    release_gate_mode text NOT NULL,
    pull_request_id uuid,
    pull_request_url text NOT NULL DEFAULT '',
    head_sha text NOT NULL,
    base_sha text NOT NULL,
    allowed boolean NOT NULL,
    missing_items jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
