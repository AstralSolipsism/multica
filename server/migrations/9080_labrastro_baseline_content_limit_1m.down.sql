-- Fail atomically if any revisions require the larger limit; do not silently truncate history.
ALTER TABLE project_baseline_revision DROP CONSTRAINT IF EXISTS project_baseline_revision_content_markdown_check;
ALTER TABLE project_baseline_revision ADD CONSTRAINT project_baseline_revision_content_markdown_check CHECK (octet_length(content_markdown) <= 65536);
