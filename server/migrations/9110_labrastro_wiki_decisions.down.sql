ALTER TABLE project_baseline_impact_action
    DROP COLUMN IF EXISTS execution_task_id,
    DROP COLUMN IF EXISTS executed_by,
    DROP COLUMN IF EXISTS executed_by_type;

ALTER TABLE project_wiki_change_proposal
    DROP COLUMN IF EXISTS decision_reason,
    DROP COLUMN IF EXISTS decision_member_id,
    DROP COLUMN IF EXISTS decision_input_id,
    DROP COLUMN IF EXISTS decision_task_id,
    DROP COLUMN IF EXISTS decided_by_type;

ALTER TABLE issue_baseline_clause_binding
    DROP COLUMN IF EXISTS execution_task_id,
    DROP COLUMN IF EXISTS executed_by,
    DROP COLUMN IF EXISTS executed_by_type;
