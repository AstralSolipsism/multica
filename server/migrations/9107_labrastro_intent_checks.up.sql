CREATE TABLE project_intent_check (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    request_key text NOT NULL,
    input_sha256 text NOT NULL,
    scene text NOT NULL,
    audience text NOT NULL,
    phase text NOT NULL CHECK (phase IN ('pending_confirmation','queued','running','finished','denied','cancelled')),
    clause_id uuid NOT NULL,
    issue_id uuid,
    task_id uuid,
    chat_session_id uuid,
    binding_epoch bigint,
    originator_user_id uuid,
    contract jsonb NOT NULL,
    patch jsonb,
    input jsonb NOT NULL,
    budget jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (workspace_id, project_id, request_key),
    CHECK ((scene='investigation' AND audience='turn' AND task_id IS NOT NULL AND chat_session_id IS NOT NULL
            AND binding_epoch IS NOT NULL AND originator_user_id IS NOT NULL)
        OR (scene='delivery' AND audience='project' AND issue_id IS NOT NULL AND patch IS NOT NULL))
);
CREATE TABLE project_intent_result (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    check_id uuid NOT NULL,
    attempt integer NOT NULL,
    collection_sha256 text,
    reused_result_id uuid,
    tools jsonb NOT NULL,
    evaluations jsonb NOT NULL,
    observations jsonb NOT NULL,
    findings jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (workspace_id, project_id, check_id, attempt)
);
