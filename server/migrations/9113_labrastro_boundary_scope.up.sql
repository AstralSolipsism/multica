-- NULL identifies a report written before scope was recorded.
ALTER TABLE issue_pr_boundary_check
    ADD COLUMN boundary_scope jsonb,
    DROP CONSTRAINT issue_pr_boundary_check_status_check,
    ADD CONSTRAINT issue_pr_boundary_check_status_check CHECK (
        status IN ('no_model', 'passed', 'passed_with_unknowns', 'violated') OR
        (status = 'not_applicable' AND c4_revision_id IS NOT NULL
         AND COALESCE(boundary_scope->>'repository', '') <> ''
         AND COALESCE(boundary_scope->>'reason', '') IN ('repository_out_of_scope', 'paths_out_of_scope'))
    );
