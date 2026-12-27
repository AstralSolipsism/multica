CREATE TABLE project_wiki_agent_config (
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    wiki_agent_id uuid,
    chat_session_id uuid UNIQUE,
    binding_epoch bigint NOT NULL,
    fact_sync_scope jsonb NOT NULL DEFAULT '[]',
    checkin_enabled boolean NOT NULL DEFAULT false,
    checkin_interval_seconds integer NOT NULL DEFAULT 14400,
    checkin_due_at timestamptz,
    next_scan_at timestamptz NOT NULL DEFAULT now(),
    last_checked_at timestamptz,
    checked_events jsonb NOT NULL DEFAULT '[]',
    check_task_id uuid,
    failures integer NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, project_id)
);

CREATE TABLE project_wiki_change_proposal (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    page_id uuid NOT NULL,
    base_revision_number integer NOT NULL,
    section text NOT NULL,
    content_markdown text NOT NULL,
    reason text NOT NULL,
    agent_id uuid NOT NULL,
    task_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at timestamptz NOT NULL DEFAULT now(),
    decided_by uuid,
    decided_at timestamptz,
    revision_id uuid,
    UNIQUE (workspace_id, project_id, task_id, page_id, section)
);
