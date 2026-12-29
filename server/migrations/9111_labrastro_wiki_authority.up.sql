-- Approval and manual activation can have different signers. Leave historical
-- and automatic transitions unattributed rather than inferring a signer.
ALTER TABLE project_baseline_clause_version
    ADD COLUMN approved_by_type text,
    ADD COLUMN activated_by_type text,
    ADD COLUMN activated_by uuid,
    ADD COLUMN activation_task_id uuid,
    ADD COLUMN activation_input_id uuid,
    ADD COLUMN activation_member_id uuid,
    ADD COLUMN activation_reason text;

-- The latest receipt is the grant. An explicit revocation is a receipt too.
CREATE TABLE project_wiki_agent_permission (
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    revision bigint NOT NULL,
    binding_epoch bigint NOT NULL,
    agent_id uuid NOT NULL,
    can_decide boolean NOT NULL,
    can_execute boolean NOT NULL,
    member_id uuid NOT NULL,
    input_id uuid,
    task_id uuid,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, project_id, revision)
);
