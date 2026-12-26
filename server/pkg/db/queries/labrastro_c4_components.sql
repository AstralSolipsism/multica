-- name: ListC4ComponentPullRequests :many
-- Only explicit bindings are implementation leads. A revision's source issue
-- can describe the documentation edit itself. Check both delivery and live projects.
WITH bound AS (
    SELECT DISTINCT b.clause_id, i.id AS issue_id, i.number AS issue_number
    FROM issue_baseline_clause_binding b
    JOIN issue i ON i.workspace_id = b.workspace_id AND i.id = b.issue_id
    WHERE b.workspace_id = sqlc.arg('workspace_id') AND b.target_project_id = sqlc.arg('project_id')
      AND b.clause_id = ANY(sqlc.arg('clause_ids')::uuid[])
      AND (sqlc.narg('hidden_project_ids')::uuid[] IS NULL OR NOT (
          b.issue_project_id = ANY(sqlc.narg('hidden_project_ids')::uuid[]) OR
          COALESCE(i.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY(sqlc.narg('hidden_project_ids')::uuid[])))
)
SELECT b.clause_id, b.issue_id, b.issue_number, pr.id, pr.repo_owner, pr.repo_name, pr.pr_number, pr.title, pr.html_url
FROM bound b
JOIN issue_pull_request link ON link.issue_id = b.issue_id
JOIN github_pull_request pr ON pr.id = link.pull_request_id
WHERE pr.workspace_id = sqlc.arg('workspace_id') AND pr.state = 'merged'
UNION ALL
SELECT b.clause_id, b.issue_id, b.issue_number, pr.id, pr.repo_owner, pr.repo_name, pr.pr_number, pr.title, pr.html_url
FROM bound b
JOIN issue_vcs_pull_request link ON link.issue_id = b.issue_id
JOIN vcs_pull_request pr ON pr.id = link.pull_request_id
WHERE pr.workspace_id = sqlc.arg('workspace_id') AND pr.state = 'merged'
ORDER BY issue_number DESC, pr_number DESC, id, clause_id;
