-- name: GetLatestChatSessionCandidate :one
-- Inspect the latest candidate even when the chat pointer is complete: it may
-- still name an older healthy session after a newer session was discarded.
SELECT t.session_id, t.status, t.failure_reason, t.error,
       EXISTS (
           SELECT 1 FROM agent_task_queue r
           WHERE r.chat_session_id = t.chat_session_id
             AND (sqlc.narg('channel_context_revision')::bigint IS NULL
                  OR COALESCE(r.channel_context_revision, 1) = sqlc.narg('channel_context_revision')::bigint)
             AND r.retired_session_id = t.session_id
       ) AS retired
FROM agent_task_queue t
WHERE t.chat_session_id = sqlc.arg('chat_session_id')
  AND (
    sqlc.narg('channel_context_revision')::bigint IS NULL
    OR COALESCE(t.channel_context_revision, 1) = sqlc.narg('channel_context_revision')::bigint
  )
  AND t.session_id IS NOT NULL
  AND t.status IN ('completed', 'failed', 'cancelled')
ORDER BY t.completed_at DESC
LIMIT 1;
