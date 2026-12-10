CREATE TABLE project_baseline_section_summary (
    workspace_id UUID NOT NULL,
    project_id UUID NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    content_sha256 TEXT NOT NULL CHECK (char_length(content_sha256) = 64),
    summary TEXT NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 240),
    model TEXT NOT NULL DEFAULT '' CHECK (char_length(model) <= 120),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
