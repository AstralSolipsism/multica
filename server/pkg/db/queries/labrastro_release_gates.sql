-- name: GetReleasePolicy :one
SELECT COALESCE(p.release_gate_mode, 'observe')::text AS release_gate_mode,
       COALESCE(p.require_review, true)::boolean AS require_review,
       COALESCE(p.require_qa, true)::boolean AS require_qa,
       COALESCE(p.require_tests, true)::boolean AS require_tests,
       COALESCE(p.require_boundary, true)::boolean AS require_boundary,
       COALESCE(p.require_decisions, true)::boolean AS require_decisions
FROM project_engineering e
LEFT JOIN project_engineering_release_policy p USING (workspace_id, project_id)
WHERE e.workspace_id = $1 AND e.project_id = $2 AND e.enabled;

-- name: SetReleasePolicy :exec
INSERT INTO project_engineering_release_policy
    (workspace_id, project_id, release_gate_mode, require_review, require_qa, require_tests, require_boundary, require_decisions)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
ON CONFLICT (workspace_id, project_id) DO UPDATE SET
    release_gate_mode = EXCLUDED.release_gate_mode, require_review = EXCLUDED.require_review,
    require_qa = EXCLUDED.require_qa, require_tests = EXCLUDED.require_tests,
    require_boundary = EXCLUDED.require_boundary, require_decisions = EXCLUDED.require_decisions;

-- name: HasUnresolvedReleaseQuestion :one
SELECT EXISTS (
    SELECT 1 FROM comment WHERE workspace_id = $1 AND issue_id = $2
      AND question IS NOT NULL AND question_answered_at IS NULL AND deleted_at IS NULL
);

-- name: LockReleasePatches :exec
-- Acquire the locks before reading the evidence. A concurrent update that
-- wins the lock must be reflected in the next statement's snapshot.
WITH gh AS (
    SELECT pr.id FROM issue_pull_request l JOIN github_pull_request pr ON pr.id = l.pull_request_id
    WHERE pr.workspace_id = $1 AND l.issue_id = $2 ORDER BY pr.id FOR SHARE
), vcs AS (
    SELECT pr.id FROM issue_vcs_pull_request l JOIN vcs_pull_request pr ON pr.id = l.pull_request_id
    WHERE pr.workspace_id = $1 AND l.issue_id = $2 ORDER BY pr.id FOR SHARE
)
SELECT id FROM gh UNION ALL SELECT id FROM vcs;

-- name: RecordReleaseAudit :one
-- A move is evaluated before the issue changes projects. A rejection keeps
-- the original issue row, but belongs to the destination policy.
INSERT INTO project_engineering_release_audit
    (workspace_id, project_id, issue_id, operation, release_gate_mode, pull_request_id, pull_request_url, head_sha, base_sha, allowed, missing_items, test_evidence)
SELECT i.workspace_id, p.id, i.id, sqlc.arg(operation)::text, sqlc.arg(release_gate_mode)::text,
       sqlc.narg(pull_request_id)::uuid, sqlc.arg(pull_request_url)::text, sqlc.arg(head_sha)::text, sqlc.arg(base_sha)::text,
       sqlc.arg(allowed)::boolean, sqlc.arg(missing_items)::jsonb, sqlc.narg(test_evidence)::jsonb
FROM issue i JOIN project p ON p.workspace_id = i.workspace_id
WHERE i.workspace_id = sqlc.arg(workspace_id) AND p.id = sqlc.arg(project_id) AND i.id = sqlc.arg(issue_id)
FOR KEY SHARE OF i, p
RETURNING id;

-- name: ListReleaseAudits :many
-- The preflight id is a private receipt, never part of public history.
SELECT operation, release_gate_mode, pull_request_id, head_sha, base_sha,
       allowed, missing_items, test_evidence AS patches, created_at FROM project_engineering_release_audit
WHERE workspace_id = $1 AND issue_id = $2 AND project_id = $3
ORDER BY created_at DESC, id DESC LIMIT 30;

-- name: DeleteReleaseAuditsForIssue :exec
DELETE FROM project_engineering_release_audit WHERE workspace_id = $1 AND issue_id = $2;

-- name: DeleteReleaseGatesForProject :exec
WITH removed AS (
    DELETE FROM project_engineering_release_audit a WHERE a.workspace_id = $1 AND a.project_id = $2
)
DELETE FROM project_engineering_release_policy p WHERE p.workspace_id = $1 AND p.project_id = $2;

-- name: DeleteReleaseGatesForWorkspace :exec
WITH removed AS (
    DELETE FROM project_engineering_release_audit a WHERE a.workspace_id = $1
)
DELETE FROM project_engineering_release_policy p WHERE p.workspace_id = $1;

-- name: LockReleaseProjects :exec
-- Take project lifetime locks in the same order as a binding write.
SELECT p.id FROM project p
WHERE p.workspace_id = $1 AND (
    p.id = (SELECT i.project_id FROM issue i WHERE i.workspace_id = $1 AND i.id = $2)
    OR p.id = sqlc.narg(target_project_id)::uuid
    OR p.id IN (SELECT b.target_project_id FROM issue_baseline_clause_binding b
                WHERE b.workspace_id = $1 AND b.issue_id = $2))
ORDER BY p.id FOR KEY SHARE;

-- name: LockReleaseAttempts :exec
-- Serialize confirmation with the webhook, which takes the same issue lock.
SELECT i.id FROM issue i JOIN project_engineering_release_audit a ON a.issue_id = i.id
WHERE i.workspace_id = $1 AND a.workspace_id = $1 AND a.id = ANY(sqlc.arg(attempts)::uuid[])
ORDER BY i.id FOR UPDATE OF i;

-- name: ConfirmManagedMerge :exec
WITH confirmed AS (
    UPDATE project_engineering_release_audit a
    SET operation = 'managed_merge', pull_request_id = COALESCE(a.pull_request_id, sqlc.narg(pull_request_id)::uuid)
    WHERE a.workspace_id = $1 AND a.id = ANY(sqlc.arg(attempts)::uuid[])
      AND (a.pull_request_id = sqlc.narg(pull_request_id) OR (a.pull_request_id IS NULL AND a.pull_request_url = sqlc.arg(pull_request_url)))
      AND a.head_sha = $2 AND a.base_sha = $3
      AND a.operation = 'gh_preflight' AND a.allowed
    RETURNING a.*
)
UPDATE project_engineering_release_audit a SET operation = 'managed_merge_observed'
FROM confirmed c
WHERE a.workspace_id = c.workspace_id AND a.issue_id = c.issue_id AND a.project_id = c.project_id
  AND a.pull_request_id = c.pull_request_id AND a.head_sha = c.head_sha AND a.base_sha = c.base_sha
  AND a.operation = 'external_merge_unverified' AND a.created_at >= c.created_at;

-- name: ReconcileObservedMerge :one
-- A bot receipt can arrive before the webhook creates the local PR. Bind
-- only the same URL and comparison, never an unconfirmed preflight.
WITH linked AS (
    UPDATE project_engineering_release_audit a SET pull_request_id = pr.id
    FROM github_pull_request pr
    WHERE a.workspace_id = $1 AND a.issue_id = $2 AND a.pull_request_id IS NULL
      AND a.head_sha = $4 AND a.base_sha = $5 AND a.operation = 'managed_merge'
      AND pr.workspace_id = a.workspace_id AND pr.id = $3
      AND lower(rtrim(pr.html_url, '/')) = a.pull_request_url
    RETURNING a.id
)
SELECT EXISTS (
    SELECT 1 FROM linked
    UNION ALL
    SELECT 1 FROM project_engineering_release_audit a
    WHERE a.workspace_id = $1 AND a.issue_id = $2 AND a.pull_request_id = $3
      AND a.head_sha = $4 AND a.base_sha = $5
      AND a.operation IN ('managed_merge', 'external_merge_unverified')
);
