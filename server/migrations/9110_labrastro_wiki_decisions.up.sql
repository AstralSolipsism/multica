-- The authenticated signer is distinct from a member instruction cited by
-- an agent. Only the private conversation can resolve the instruction text.
ALTER TABLE project_wiki_change_proposal
    ADD COLUMN decided_by_type text,
    ADD COLUMN decision_task_id uuid,
    ADD COLUMN decision_input_id uuid,
    ADD COLUMN decision_member_id uuid,
    ADD COLUMN decision_reason text;

ALTER TABLE project_baseline_impact_action
    ADD COLUMN executed_by_type text,
    ADD COLUMN executed_by uuid,
    ADD COLUMN execution_task_id uuid;

ALTER TABLE issue_baseline_clause_binding
    ADD COLUMN executed_by_type text,
    ADD COLUMN executed_by uuid,
    ADD COLUMN execution_task_id uuid;
