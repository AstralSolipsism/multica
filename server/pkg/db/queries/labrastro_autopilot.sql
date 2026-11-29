-- name: GetAutopilotRunByTaskLink :one
-- The run-side link also proves run_only when the task-side write is absent.
SELECT * FROM autopilot_run WHERE task_id = $1 AND issue_id IS NULL LIMIT 1;

-- name: PreserveAutopilotRunTaskLink :exec
-- Repair a one-sided committed dispatch link before persisting its terminal result.
UPDATE autopilot_run SET task_id = $2
WHERE id = $1 AND task_id IS NULL AND issue_id IS NULL;
