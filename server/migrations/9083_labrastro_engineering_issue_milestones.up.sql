CREATE TABLE project_engineering_issue_milestone (
    workspace_id UUID NOT NULL,
    project_id UUID NOT NULL,
    issue_id UUID NOT NULL,
    milestone INTEGER NOT NULL CHECK (milestone >= 1),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
