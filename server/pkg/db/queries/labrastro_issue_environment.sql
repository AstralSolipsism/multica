-- name: GetIssueEnvironmentByID :one
SELECT * FROM issue_environment WHERE id = @id;
