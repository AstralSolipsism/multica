-- name: ListWorkspaceWikiChecks :many
-- Batch summary of visible projects with an assigned Wiki maintainer under the
-- current binding_epoch. Retries inherit chat_input_task_id, so only the latest
-- attempt for each automatic check input is projected. Personal Q&A turns
-- (check != 'true') and obsolete bindings are never included.
SELECT
    p.id AS project_id,
    p.title AS project_title,
    p.icon AS project_icon,
    p.lead_type AS project_lead_type,
    p.lead_id AS project_lead_id,
    p.creator_type AS project_creator_type,
    p.creator_id AS project_creator_id,
    c.wiki_agent_id,
    c.binding_epoch,
    c.checkin_enabled,
    c.checkin_interval_seconds,
    c.last_checked_at,
    c.check_task_id,
    c.failures,
    latest.id AS latest_check_task_id,
    latest.chat_input_task_id AS latest_check_input_id,
    COALESCE(latest.status, '')::text AS latest_check_status,
    COALESCE(latest.attempt, 0)::int AS latest_check_attempt,
    latest.created_at AS latest_check_created_at,
    latest.context AS latest_check_context,
    COALESCE(latest.answer, '')::text AS latest_check_answer
FROM project_wiki_agent_config c
JOIN project_engineering e
  ON e.workspace_id = c.workspace_id
 AND e.project_id = c.project_id
 AND e.enabled
JOIN project p
  ON p.workspace_id = c.workspace_id
 AND p.id = c.project_id
 AND p.archived_at IS NULL
LEFT JOIN LATERAL (
    SELECT
        dedup.id,
        dedup.chat_input_task_id,
        dedup.status,
        dedup.attempt,
        dedup.created_at,
        dedup.context,
        dedup.answer
    FROM (
        SELECT DISTINCT ON (t.chat_input_task_id)
            t.id,
            t.chat_input_task_id,
            t.status,
            t.attempt,
            t.created_at,
            t.context,
            COALESCE(m.content, '')::text AS answer
        FROM agent_task_queue t
        LEFT JOIN chat_message m
          ON m.task_id = t.id
         AND m.chat_session_id = t.chat_session_id
         AND m.role = 'assistant'
         AND m.message_kind = 'message'
        WHERE t.chat_session_id = c.chat_session_id
          AND t.context->>'binding_epoch' = c.binding_epoch::text
          AND t.context->>'wiki_project_id' = c.project_id::text
          AND t.context->>'check' = 'true'
          AND t.chat_input_task_id IS NOT NULL
          AND jsonb_typeof(t.context->'sources') = 'array'
          AND jsonb_array_length(t.context->'sources') > 0
        ORDER BY t.chat_input_task_id DESC, t.created_at DESC, t.id DESC, m.created_at DESC
    ) dedup
    ORDER BY
        (c.check_task_id IS NOT NULL AND (dedup.chat_input_task_id = c.check_task_id OR dedup.id = c.check_task_id)) DESC,
        dedup.chat_input_task_id DESC
    LIMIT 1
) latest ON true
WHERE c.workspace_id = $1
  AND c.wiki_agent_id IS NOT NULL
  AND NOT (c.project_id = ANY(COALESCE(sqlc.arg(hidden_ids)::uuid[], ARRAY[]::uuid[])))
ORDER BY p.title ASC, p.id ASC;
