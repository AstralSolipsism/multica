-- Refuse a lossy downgrade if reports depend on the new status.
ALTER TABLE issue_pr_boundary_check
    DROP CONSTRAINT issue_pr_boundary_check_status_check,
    ADD CONSTRAINT issue_pr_boundary_check_status_check
        CHECK (status IN ('no_model', 'passed', 'passed_with_unknowns', 'violated')),
    DROP COLUMN boundary_scope;
