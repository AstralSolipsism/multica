-- name: GetLatestChatSessionCandidate :one
-- Inspect the latest candidate even when the chat pointer is complete: it may
-- still name an older healthy session after a newer session was discarded.
SELECT t.session_id, t.status, t.failure_reason, t.error,
       EXISTS (
           SELECT 1 FROM agent_task_queue r
           WHERE r.chat_session_id = t.chat_session_id
             AND r.agent_id = t.agent_id
             AND NOT COALESCE((r.context->>'isolated_session')::boolean, FALSE)
             AND (sqlc.narg('channel_context_revision')::bigint IS NULL
                  OR COALESCE(r.channel_context_revision, 1) = sqlc.narg('channel_context_revision')::bigint)
             AND r.retired_session_id = t.session_id
       ) AS retired
FROM agent_task_queue t
JOIN chat_session cs ON cs.id = t.chat_session_id
WHERE t.chat_session_id = sqlc.arg('chat_session_id')
  AND t.agent_id = sqlc.arg('agent_id')
  AND NOT COALESCE((t.context->>'isolated_session')::boolean, FALSE)
  AND (cs.session_rollover_at IS NULL OR t.completed_at > cs.session_rollover_at)
  AND (
    sqlc.narg('channel_context_revision')::bigint IS NULL
    OR COALESCE(t.channel_context_revision, 1) = sqlc.narg('channel_context_revision')::bigint
  )
  AND t.session_id IS NOT NULL
  AND t.status IN ('completed', 'failed', 'cancelled')
ORDER BY t.completed_at DESC
LIMIT 1;
