-- name: GetLatestIssueSessionCandidate :one
-- Unfiltered counterpart of GetLastTaskSession. Comparing the two session IDs
-- reveals an excluded latest session without duplicating the resume guards.
-- The workdir comes from the most recent run, independently of its session.
WITH history AS (
    SELECT session_id, work_dir,
           COALESCE(completed_at, started_at, dispatched_at, created_at) AS terminal_at
    FROM agent_task_queue
    WHERE agent_id = $1 AND issue_id = $2
      AND (NOT @thread_scoped::boolean OR comment_thread_id IS NOT DISTINCT FROM sqlc.narg('comment_thread_id')::uuid)
      AND COALESCE(context->>'type', '') <> 'triage'
      AND status IN ('completed', 'failed', 'cancelled')
)
SELECT session_id, (SELECT work_dir FROM history WHERE work_dir IS NOT NULL AND work_dir <> '' ORDER BY terminal_at DESC LIMIT 1) AS work_dir
FROM history
WHERE session_id IS NOT NULL
ORDER BY terminal_at DESC
LIMIT 1;
