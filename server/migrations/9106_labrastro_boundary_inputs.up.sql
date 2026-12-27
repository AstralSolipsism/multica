ALTER TABLE issue_pr_boundary_check
    ADD COLUMN input_sha256 text NOT NULL DEFAULT '',
    ADD COLUMN changed_paths text[] NOT NULL DEFAULT '{}';
