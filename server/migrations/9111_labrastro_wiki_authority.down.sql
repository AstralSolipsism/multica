ALTER TABLE project_baseline_clause_version
    DROP COLUMN IF EXISTS activation_reason,
    DROP COLUMN IF EXISTS activation_member_id,
    DROP COLUMN IF EXISTS activation_input_id,
    DROP COLUMN IF EXISTS activation_task_id,
    DROP COLUMN IF EXISTS activated_by,
    DROP COLUMN IF EXISTS activated_by_type,
    DROP COLUMN IF EXISTS approved_by_type;

DROP TABLE IF EXISTS project_wiki_agent_permission;
