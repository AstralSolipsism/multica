-- name: CreatePRBoundaryCheck :one
INSERT INTO issue_pr_boundary_check (
    workspace_id, project_id, issue_id, pull_request_kind, pull_request_id, head_sha, base_sha,
    c4_revision_id, c4_revision_number, c4_page_slug, status,
    allowed_count, forbidden_count, unknown_count, uncovered_count, findings, input_sha256, changed_paths, boundary_scope
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
RETURNING *;

-- name: LatestPRBoundaryCheck :one
SELECT * FROM issue_pr_boundary_check
WHERE workspace_id = $1 AND issue_id = $2 AND project_id IS NOT DISTINCT FROM $3
  AND (NOT sqlc.arg('exact')::boolean OR (pull_request_id IS NOT DISTINCT FROM sqlc.narg('pr') AND base_sha = sqlc.arg('base')::text))
  AND (sqlc.arg('head')::text = '' OR head_sha = sqlc.arg('head'))
  AND (sqlc.narg('pr')::uuid IS NULL OR pull_request_id = sqlc.narg('pr'))
  AND (sqlc.narg('revision')::uuid IS NULL OR c4_revision_id = sqlc.narg('revision'))
ORDER BY created_at DESC, id DESC LIMIT 1;

-- name: LockBoundaryInput :exec
SELECT pg_advisory_xact_lock(hashtextextended(sqlc.arg(comparison)::text, 9106));

-- name: ListBoundaryPRs :many
-- The same scope serves a review entry (one issue), a snapshot (one PR)
-- and the report reader. Prefer the current pair even after a retarget back.
WITH linked AS (
    SELECT 'github'::text AS kind, l.issue_id, p.id, p.pr_number, p.head_sha, p.base_sha,
           p.repo_owner, p.repo_name, p.installation_id, p.changed_files, 'https://github.com'::text AS instance_url
    FROM issue_pull_request l JOIN github_pull_request p ON p.id = l.pull_request_id
    WHERE p.workspace_id = $1
    UNION ALL
    SELECT 'vcs'::text, l.issue_id, p.id, p.pr_number, p.head_sha, p.base_sha,
           p.repo_owner, p.repo_name, 0::bigint, p.changed_files, COALESCE(vc.instance_url, '')
    FROM issue_vcs_pull_request l JOIN vcs_pull_request p ON p.id = l.pull_request_id
    LEFT JOIN vcs_connection vc ON vc.id = p.connection_id AND vc.workspace_id = p.workspace_id
    WHERE p.workspace_id = $1 AND NOT sqlc.arg('review_only')::boolean
)
SELECT l.*, i.project_id, i.created_at, b.id AS check_id, b.c4_revision_id, b.boundary_scope,
       EXISTS (SELECT 1 FROM github_installation g WHERE g.workspace_id = i.workspace_id
         AND g.installation_id = l.installation_id) AS connected
FROM linked l JOIN issue i ON i.workspace_id = $1 AND i.id = l.issue_id
JOIN project_engineering e ON e.workspace_id = i.workspace_id AND e.project_id = i.project_id AND e.enabled
LEFT JOIN LATERAL (
    SELECT c.id, c.c4_revision_id, c.boundary_scope FROM issue_pr_boundary_check c
    WHERE c.workspace_id = $1 AND c.issue_id = i.id AND c.project_id = i.project_id
      AND c.pull_request_id = l.id AND c.pull_request_kind = l.kind
      -- Only fingerprinted reports recorded paths. Older reports remain
      -- readable but cannot suppress a new check on review entry.
      AND (c.head_sha <> l.head_sha OR c.base_sha <> l.base_sha
           OR c.status = 'no_model' OR c.input_sha256 = '' OR cardinality(c.changed_paths) >= l.changed_files)
      AND (NOT sqlc.arg('review_only')::boolean OR
          (c.head_sha = l.head_sha AND c.base_sha = l.base_sha AND c.input_sha256 <> ''))
      AND (sqlc.arg('head')::text = '' OR c.head_sha = sqlc.arg('head'))
      AND (sqlc.narg('revision')::uuid IS NULL OR c.c4_revision_id = sqlc.narg('revision'))
    ORDER BY (c.head_sha = l.head_sha AND c.base_sha = l.base_sha) DESC, c.created_at DESC, c.id DESC LIMIT 1
) b ON true
WHERE (sqlc.narg('issue_id')::uuid IS NULL OR i.id = sqlc.narg('issue_id'))
  AND (sqlc.narg('pr')::uuid IS NULL OR l.id = sqlc.narg('pr'))
  AND (NOT sqlc.arg('review_only')::boolean OR i.status = 'in_review')
ORDER BY l.pr_number, l.id;

-- name: BoundaryReports :many
SELECT * FROM issue_pr_boundary_check
WHERE workspace_id = $1 AND issue_id = $2 AND project_id = $3 AND id = ANY(sqlc.arg(ids)::uuid[]);

-- name: UnboundBoundaryClauses :many
-- Keys and anchors are project-local. Only an explicit ID can refer outside it.
SELECT sqlc.embed(c), p.slug, r.revision_number
FROM project_baseline_clause c
JOIN project_engineering e ON e.workspace_id = c.workspace_id AND e.project_id = c.project_id AND e.enabled
JOIN project_baseline_clause_version v ON v.workspace_id = c.workspace_id AND v.project_id = c.project_id
  AND v.clause_id = c.id AND v.id = c.effective_version_id AND v.version_state = 'effective'
JOIN project_baseline_revision r ON r.workspace_id = c.workspace_id AND r.project_id = c.project_id AND r.id = v.revision_id
JOIN project_baseline_page p ON p.workspace_id = c.workspace_id AND p.project_id = c.project_id AND p.id = r.page_id
WHERE c.workspace_id = $1 AND NOT c.retired AND p.archived_at IS NULL
  AND (c.project_id = $2 OR c.id = ANY(sqlc.arg('referenced_ids')::uuid[]))
  AND (sqlc.narg('hidden_project_ids')::uuid[] IS NULL OR NOT c.project_id = ANY(sqlc.narg('hidden_project_ids')::uuid[]))
  AND NOT EXISTS (
      SELECT 1 FROM issue_baseline_clause_binding b WHERE b.workspace_id = c.workspace_id
        AND b.issue_id = $3 AND b.target_project_id = c.project_id AND b.clause_id = c.id
  );

-- name: BoundaryClauseVersions :many
-- A page can contain other clauses saved after the section owning the model.
SELECT c.clause_key, ev.revision_id AS effective, tv.revision_id AS target,
       ev.content_sha256 AS effective_hash, tv.content_sha256 AS target_hash,
       tv.applies_to_scope, tv.approved_at, COALESCE(m.milestone::text, '')::text AS milestone
FROM project_baseline_clause c
LEFT JOIN project_baseline_clause_version ev ON ev.workspace_id = c.workspace_id
  AND ev.project_id = c.project_id AND ev.clause_id = c.id AND ev.id = c.effective_version_id
LEFT JOIN issue_baseline_clause_binding b ON b.workspace_id = c.workspace_id
  AND b.issue_project_id = c.project_id AND b.target_project_id = c.project_id
  AND b.clause_id = c.id AND b.issue_id = $3
LEFT JOIN project_baseline_clause_version tv ON tv.workspace_id = c.workspace_id
  AND tv.project_id = c.project_id AND tv.clause_id = c.id AND tv.id = b.target_clause_version_id
  AND tv.version_state IN ('effective', 'approved_pending')
LEFT JOIN project_engineering_issue_milestone m ON m.workspace_id = c.workspace_id
  AND m.project_id = c.project_id AND m.issue_id = b.issue_id
WHERE c.workspace_id = $1 AND c.project_id = $2 AND NOT c.retired;

-- name: BoundaryWikiRevisions :many
-- The substring is a coarse prefilter. The Wiki parser identifies actual fences.
SELECT sqlc.embed(p), sqlc.embed(r), COALESCE(e.enabled, false)::boolean AS enabled
FROM project_baseline_page p
LEFT JOIN project_engineering e ON e.workspace_id = p.workspace_id AND e.project_id = p.project_id
JOIN project_baseline_revision r ON r.workspace_id = p.workspace_id AND r.project_id = p.project_id AND r.page_id = p.id
WHERE p.workspace_id = $1 AND p.project_id = $2 AND p.archived_at IS NULL
  AND (r.id = sqlc.narg('revision')::uuid OR r.revision_number = sqlc.arg('number')::int
       OR (sqlc.narg('revision')::uuid IS NULL AND sqlc.arg('number') = 0
           AND (r.id = p.current_revision_id OR r.id = ANY(sqlc.arg('versions')::uuid[]))))
  AND strpos(lower(r.content_markdown), 'c4') > 0
ORDER BY r.revision_number DESC;

-- name: DeleteIssuePRBoundaryChecks :exec
DELETE FROM issue_pr_boundary_check WHERE workspace_id = $1 AND issue_id = $2;

-- name: DeleteProjectPRBoundaryChecks :exec
DELETE FROM issue_pr_boundary_check WHERE workspace_id = $1 AND project_id = $2;

-- name: DeleteWorkspacePRBoundaryChecks :exec
DELETE FROM issue_pr_boundary_check WHERE workspace_id = $1;

-- name: EngineeringPRIssues :many
-- A GitHub address can be shared across workspaces. Fetch optional reports
-- once for the address, then narrow to the local row when pinning evidence.
SELECT DISTINCT i.id FROM github_pull_request pr
JOIN issue_pull_request l ON l.pull_request_id=pr.id
JOIN issue i ON i.id=l.issue_id AND i.workspace_id=pr.workspace_id
JOIN project_engineering e ON e.workspace_id=i.workspace_id AND e.project_id=i.project_id AND e.enabled
JOIN issue_baseline_clause_binding b ON b.workspace_id=i.workspace_id AND b.issue_id=i.id AND b.issue_project_id=i.project_id
JOIN project_engineering target ON target.workspace_id=b.workspace_id AND target.project_id=b.target_project_id AND target.enabled
WHERE pr.id=sqlc.narg(pr_id)::uuid OR
  (sqlc.narg(pr_id)::uuid IS NULL AND pr.installation_id=$1 AND pr.repo_owner=$2 AND pr.repo_name=$3 AND pr.pr_number=$4);
