-- name: ListBaselineClauses :many
SELECT * FROM project_baseline_clause
WHERE workspace_id = $1 AND project_id = $2
ORDER BY clause_key;
