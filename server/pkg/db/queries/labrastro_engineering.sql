-- name: LabrastroLockEngineeringProject :one
-- Serializes wiki writes, configuration changes and project deletion.
SELECT * FROM project WHERE workspace_id = $1 AND id = $2 FOR UPDATE;

-- name: LabrastroReadEngineeringProject :one
SELECT * FROM project WHERE workspace_id = $1 AND id = $2 FOR SHARE;

-- name: LabrastroLockEngineeringMember :one
SELECT * FROM member WHERE workspace_id = $1 AND user_id = $2 FOR SHARE;

-- name: LabrastroGetEngineering :one
SELECT * FROM project_engineering WHERE workspace_id = $1 AND project_id = $2;

-- name: LabrastroClaimEngineering :one
-- Recheck both facts under the project lock, after any concurrent rebind.
SELECT e.enabled, w.wiki_agent_id
FROM project_engineering e
LEFT JOIN project_wiki_agent_config w
    ON sqlc.arg(project_main)::boolean AND e.enabled
    AND w.workspace_id = e.workspace_id AND w.project_id = e.project_id
WHERE e.workspace_id = sqlc.arg(workspace_id) AND e.project_id = sqlc.arg(project_id);

-- name: LabrastroEngineeringPendingComments :many
-- Rank only candidate IDs. Fetch full comment rows only for the winners.
WITH RECURSIVE scoped AS (
    SELECT c.id, c.issue_id, c.parent_id, c.created_at, c.resolved_at,
           CASE
             WHEN c.deleted_at IS NOT NULL THEN NULL
             WHEN c.question IS NOT NULL AND c.question_answered_at IS NULL
                  AND c.question->'questions'->0 IS NOT NULL THEN 0
             WHEN c.question IS NOT NULL OR c.question_answer IS NOT NULL
                  OR btrim(c.content, E' \t\r\n') = '' THEN NULL
             WHEN c.content LIKE ANY(sqlc.arg(mentions)::text[]) THEN 1
             WHEN c.parent_id IS NULL THEN 2
           END AS priority
    FROM comment c
    JOIN issue i ON i.id = c.issue_id AND i.workspace_id = c.workspace_id AND i.project_id = sqlc.arg(project_id)
    WHERE c.workspace_id = sqlc.arg(workspace_id) AND c.issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
), resolved AS (
    SELECT id, issue_id FROM scoped WHERE resolved_at IS NOT NULL
    UNION
    SELECT s.id, s.issue_id FROM scoped s
    JOIN resolved r ON r.issue_id = s.issue_id AND r.id = s.parent_id
), picked AS (
    SELECT DISTINCT ON (s.issue_id) s.id, s.priority
    FROM scoped s LEFT JOIN resolved r ON r.id = s.id
    WHERE s.priority = 0 OR (s.priority IS NOT NULL AND r.id IS NULL)
    ORDER BY s.issue_id, s.priority, s.created_at DESC, s.id DESC
)
SELECT sqlc.embed(c), picked.priority::int AS priority
FROM picked JOIN comment c ON c.id = picked.id;

-- name: LabrastroPutEngineering :one
INSERT INTO project_engineering (workspace_id, project_id, enabled, current_stage, mode_summary,
    decider_member_ids, updated_by_type, updated_by_id, stages)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
ON CONFLICT (workspace_id, project_id) DO UPDATE SET
    enabled = EXCLUDED.enabled, current_stage = EXCLUDED.current_stage, mode_summary = EXCLUDED.mode_summary,
    decider_member_ids = EXCLUDED.decider_member_ids, stages = EXCLUDED.stages,
    updated_by_type = EXCLUDED.updated_by_type, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()
RETURNING *;

-- name: LabrastroListEngineeringIssueMilestones :many
SELECT m.issue_id, m.milestone, i.number, i.title, i.status
FROM project_engineering_issue_milestone m
JOIN issue i ON i.id = m.issue_id AND i.workspace_id = $1 AND i.project_id = $2
WHERE m.workspace_id = $1 AND m.project_id = $2
ORDER BY m.milestone, i.number;

-- name: LabrastroEngineeringMilestoneContext :one
SELECT coalesce(max(m.milestone), 0)::int AS max_milestone,
       coalesce(max(m.milestone) FILTER (WHERE m.issue_id = sqlc.arg(issue_id)::uuid), 0)::int AS issue_milestone
FROM project_engineering_issue_milestone m
JOIN issue i ON i.id = m.issue_id AND i.workspace_id = m.workspace_id AND i.project_id = m.project_id
WHERE m.workspace_id = sqlc.arg(workspace_id) AND m.project_id = sqlc.arg(project_id);

-- name: LabrastroPruneMismatchedEngineeringIssueMilestones :exec
DELETE FROM project_engineering_issue_milestone m
WHERE m.workspace_id = $1 AND m.issue_id = ANY(sqlc.arg(issue_ids)::uuid[])
  AND NOT EXISTS (
      SELECT 1 FROM issue i
      WHERE i.id = m.issue_id AND i.workspace_id = m.workspace_id AND i.project_id = m.project_id
  );

-- name: LabrastroCountProjectIssuesByIDs :one
SELECT count(*)::int FROM issue
WHERE workspace_id = $1 AND project_id = $2 AND id = ANY(sqlc.arg('issue_ids')::uuid[]);

-- name: LabrastroUpsertEngineeringIssueMilestones :exec
INSERT INTO project_engineering_issue_milestone (workspace_id, project_id, issue_id, milestone)
SELECT $1, $2, u.issue_id, $3
FROM (SELECT DISTINCT unnest(sqlc.arg('issue_ids')::uuid[]) AS issue_id) u
ON CONFLICT (workspace_id, project_id, issue_id) DO UPDATE SET
    milestone = EXCLUDED.milestone, updated_at = now();

-- name: LabrastroDeleteEngineeringIssueMilestones :exec
DELETE FROM project_engineering_issue_milestone
WHERE workspace_id = $1 AND project_id = $2 AND issue_id = ANY(sqlc.arg('issue_ids')::uuid[]);

-- name: LabrastroListBaselinePages :many
SELECT * FROM project_baseline_page WHERE workspace_id = $1 AND project_id = $2
    ORDER BY parent_id NULLS FIRST, position, created_at, id;

-- name: LabrastroBaselineGraphSignals :many
-- Aggregates all graph badges in one round trip; issue references from all
-- revisions and threads collapse to distinct live issues in this project.
WITH active_pages AS (
    SELECT p.id FROM project_baseline_page p
    WHERE p.workspace_id = $1 AND p.project_id = $2 AND p.archived_at IS NULL
), open_threads AS (
    SELECT t.page_id FROM project_baseline_thread t
    JOIN active_pages p ON p.id = t.page_id
    WHERE t.workspace_id = $1 AND t.project_id = $2 AND t.resolved_at IS NULL
    GROUP BY t.page_id
), issue_refs AS (
    SELECT r.page_id, r.source_issue_id AS issue_id FROM project_baseline_revision r
    JOIN active_pages p ON p.id = r.page_id
    WHERE r.workspace_id = $1 AND r.project_id = $2 AND r.source_issue_id IS NOT NULL
    UNION ALL
    SELECT t.page_id, t.issue_id FROM project_baseline_thread t
    JOIN active_pages p ON p.id = t.page_id
    WHERE t.workspace_id = $1 AND t.project_id = $2 AND t.issue_id IS NOT NULL
), related_issue_counts AS (
    SELECT refs.page_id, count(DISTINCT refs.issue_id)::int AS related_issue_count
    FROM issue_refs refs
    JOIN issue i ON i.id = refs.issue_id AND i.workspace_id = $1 AND i.project_id = $2
    GROUP BY refs.page_id
)
SELECT p.id AS page_id, (o.page_id IS NOT NULL)::bool AS has_open_threads,
    coalesce(c.related_issue_count, 0)::int AS related_issue_count
FROM active_pages p
LEFT JOIN open_threads o ON o.page_id = p.id
LEFT JOIN related_issue_counts c ON c.page_id = p.id
ORDER BY p.id;

-- name: LabrastroGetBaselinePage :one
-- Upload validation resolves an attachment's target page (and from it the
-- project that owns access) before the row is written.
SELECT * FROM project_baseline_page WHERE workspace_id = $1 AND id = $2;

-- name: LabrastroLockBaselinePage :one
SELECT * FROM project_baseline_page WHERE workspace_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE;

-- name: LabrastroSetBaselinePage :exec
UPDATE project_baseline_page SET parent_id = $4, position = $5, archived_at = $6, updated_at = now()
WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: LabrastroSetBaselinePagePosition :exec
UPDATE project_baseline_page SET position = $4, updated_at = now()
WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: LabrastroRenameBaselinePage :exec
UPDATE project_baseline_page SET title = $4, slug = $5, updated_at = now()
WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: LabrastroAllocateBaselineRevisionNumber :one
-- The page-row allocator keeps numbers monotonic under the project lock and
-- never reuses numbers from rolled-back transactions.
UPDATE project_baseline_page SET last_revision_number = last_revision_number + 1, updated_at = now()
WHERE workspace_id = $1 AND project_id = $2 AND id = $3
RETURNING last_revision_number;

-- name: LabrastroCreateBaselinePage :one
INSERT INTO project_baseline_page (workspace_id, project_id, parent_id, slug, title, position,
    current_revision_id, last_revision_number, archived_at)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *;

-- name: LabrastroCreateBaselineWikiRevision :one
INSERT INTO project_baseline_revision (workspace_id, project_id, page_id, revision_number, revision_kind,

    title, slug, parent_id, position, archived_at, content_markdown, change_summary,
    base_revision_id, restored_from_revision_id, source_issue_id, created_by_type, created_by_id, created_by_task_id)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *;

-- name: LabrastroListBaselineRevisionsByID :many
-- Loads the current revision of every page in one round trip.
SELECT * FROM project_baseline_revision WHERE workspace_id = $1 AND project_id = $2 AND id = ANY(sqlc.arg('ids')::uuid[]);

-- name: LabrastroListBaselineRevisionMetaByID :many
-- Loads current revision metadata without detoasting content_markdown.
SELECT id, revision_number, revision_kind, change_summary, source_issue_id,
    created_by_type, created_by_id, created_at
FROM project_baseline_revision
WHERE workspace_id = $1 AND project_id = $2 AND id = ANY(sqlc.arg('ids')::uuid[]);

-- name: LabrastroSetBaselineCurrentRevision :exec
UPDATE project_baseline_page SET current_revision_id = $4, updated_at = now()
WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: LabrastroGetBaselineRevisionByNumber :one
SELECT * FROM project_baseline_revision WHERE workspace_id = $1 AND project_id = $2
    AND page_id = $3 AND revision_number = $4;

-- name: LabrastroGetBaselineRevision :one
SELECT * FROM project_baseline_revision WHERE workspace_id = $1 AND project_id = $2 AND id = $3;

-- name: LabrastroListBaselineWikiRevisions :many
SELECT * FROM project_baseline_revision WHERE workspace_id = $1 AND project_id = $2 AND page_id = $3
    AND (sqlc.narg('before_number')::int IS NULL OR revision_number < sqlc.narg('before_number'))
ORDER BY revision_number DESC LIMIT sqlc.arg('page_limit');

-- name: LabrastroListBaselineWikiRevisionSummaries :many
-- Same page as LabrastroListBaselineWikiRevisions without detoasting page bodies.
SELECT id, workspace_id, project_id, page_id, revision_number, revision_kind, title, slug, parent_id,
    position, archived_at, ''::text AS content_markdown, change_summary, base_revision_id,
    restored_from_revision_id, source_issue_id, created_by_type, created_by_id, created_by_task_id, created_at
FROM project_baseline_revision WHERE workspace_id = $1 AND project_id = $2 AND page_id = $3
    AND (sqlc.narg('before_number')::int IS NULL OR revision_number < sqlc.narg('before_number'))
ORDER BY revision_number DESC LIMIT sqlc.arg('page_limit');

-- name: LabrastroListBaselineRevisionsBetween :many
-- The half-open (base, current] window drives orthogonal auto-rebase checks.
SELECT * FROM project_baseline_revision WHERE workspace_id = $1 AND project_id = $2 AND page_id = $3
    AND revision_number > $4 AND revision_number <= $5 ORDER BY revision_number;

-- name: LabrastroListBaselinePageBodies :many
-- Current content of every unarchived page; feeds the WikiIndex symbol table.
SELECT p.id AS page_id, p.slug, p.title, r.revision_number, r.content_markdown
FROM project_baseline_page p
JOIN project_baseline_revision r ON r.id = p.current_revision_id
WHERE p.workspace_id = $1 AND p.project_id = $2 AND p.archived_at IS NULL
ORDER BY p.parent_id NULLS FIRST, p.position, p.created_at, p.id;

-- name: LabrastroCountBaselinePageRevisions :many
SELECT page_id, count(*)::int AS revision_count FROM project_baseline_revision
WHERE workspace_id = $1 AND project_id = $2 GROUP BY page_id;

-- name: LabrastroBaselineActivity :many
SELECT r.page_id, p.slug, p.title, r.id AS revision_id, r.revision_number, r.revision_kind,
    r.change_summary, r.source_issue_id, r.created_by_type, r.created_by_id, r.created_at
FROM project_baseline_revision r
JOIN project_baseline_page p ON p.id = r.page_id
WHERE r.workspace_id = $1 AND r.project_id = $2
    AND (sqlc.narg('before_time')::timestamptz IS NULL OR r.created_at < sqlc.narg('before_time'))
ORDER BY r.created_at DESC, r.id DESC LIMIT sqlc.arg('page_limit');

-- name: LabrastroSearchBaselinePages :many
SELECT p.id AS page_id, p.slug, p.title, r.revision_number, r.content_markdown
FROM project_baseline_page p
JOIN project_baseline_revision r ON r.id = p.current_revision_id
WHERE p.workspace_id = $1 AND p.project_id = $2 AND p.archived_at IS NULL
    AND (strpos(lower(p.title), sqlc.arg('query')) > 0 OR strpos(lower(r.content_markdown), sqlc.arg('query')) > 0)
ORDER BY p.parent_id NULLS FIRST, p.position, p.created_at, p.id
LIMIT sqlc.arg('page_limit');

-- name: LabrastroBaselineRelatedIssues :many
WITH sources AS (
    SELECT r.source_issue_id AS id, max(r.created_at) AS at FROM project_baseline_revision r
    WHERE r.workspace_id = $1 AND r.project_id = $2 AND r.page_id = $3 AND r.source_issue_id IS NOT NULL
    GROUP BY r.source_issue_id ORDER BY at DESC, id LIMIT 20
), carriers AS (
    SELECT t.issue_id AS id, max(t.updated_at) AS at FROM project_baseline_thread t
    WHERE t.workspace_id = $1 AND t.project_id = $2 AND t.page_id = $3 AND t.issue_id IS NOT NULL
    GROUP BY t.issue_id ORDER BY at DESC, id LIMIT 20
), related AS (
    SELECT id, max(at) AS at, bool_or(source) AS revision_source, bool_or(NOT source) AS discussion
    FROM (SELECT *, true AS source FROM sources UNION ALL SELECT *, false AS source FROM carriers) refs GROUP BY id
)
SELECT i.id, i.number, i.title, i.status, r.revision_source::boolean AS revision_source, r.discussion::boolean AS discussion FROM related r JOIN issue i ON i.id = r.id
WHERE i.workspace_id = $1 AND i.project_id = $2 ORDER BY r.at DESC, i.id;

-- name: LabrastroListBaselineIssueSummariesByNumbers :many
-- Batch lookup of mentioned issue summaries using the (workspace_id, number) unique index.
SELECT id, number, title, status, project_id
FROM issue
WHERE workspace_id = $1 AND number = ANY(sqlc.arg('numbers')::int[])
ORDER BY number;

-- name: LabrastroBaselineOpenIssues :many
SELECT i.id, i.title, i.status, i.number, i.assignee_type, i.assignee_id
FROM issue i WHERE i.workspace_id = $1 AND i.project_id = $2 AND i.status = ANY(sqlc.arg('status_keys')::text[])
ORDER BY i.created_at, i.id LIMIT 201;

-- name: LabrastroDeleteProjectEngineering :exec
WITH issue_milestones AS (DELETE FROM project_engineering_issue_milestone WHERE workspace_id = $1 AND project_id = $2),
issue_bindings AS (DELETE FROM issue_baseline_clause_binding WHERE workspace_id = $1 AND (target_project_id = $2 OR issue_project_id = $2)),
clause AS (DELETE FROM project_baseline_clause WHERE workspace_id = $1 AND project_id = $2),
clause_version AS (DELETE FROM project_baseline_clause_version WHERE workspace_id = $1 AND project_id = $2),
clause_lineage AS (DELETE FROM project_baseline_clause_lineage WHERE workspace_id = $1 AND project_id = $2),
summaries AS (DELETE FROM project_baseline_section_summary WHERE workspace_id = $1 AND project_id = $2),
comments AS (DELETE FROM project_baseline_comment WHERE workspace_id = $1 AND project_id = $2),
threads AS (DELETE FROM project_baseline_thread WHERE workspace_id = $1 AND project_id = $2),
attachments AS (DELETE FROM attachment a USING project_baseline_page p
    WHERE a.baseline_page_id = p.id AND p.workspace_id = $1 AND p.project_id = $2),
revisions AS (DELETE FROM project_baseline_revision WHERE project_baseline_revision.workspace_id = $1 AND project_baseline_revision.project_id = $2),
pages AS (DELETE FROM project_baseline_page WHERE project_baseline_page.workspace_id = $1 AND project_baseline_page.project_id = $2)
DELETE FROM project_engineering WHERE project_engineering.workspace_id = $1 AND project_engineering.project_id = $2;

-- name: LabrastroDeleteWorkspaceEngineering :exec
WITH issue_milestones AS (DELETE FROM project_engineering_issue_milestone WHERE workspace_id = $1),
issue_bindings AS (DELETE FROM issue_baseline_clause_binding WHERE workspace_id = $1),
clause AS (DELETE FROM project_baseline_clause WHERE workspace_id = $1),
clause_version AS (DELETE FROM project_baseline_clause_version WHERE workspace_id = $1),
clause_lineage AS (DELETE FROM project_baseline_clause_lineage WHERE workspace_id = $1),
summaries AS (DELETE FROM project_baseline_section_summary WHERE workspace_id = $1),
comments AS (DELETE FROM project_baseline_comment WHERE workspace_id = $1),
threads AS (DELETE FROM project_baseline_thread WHERE workspace_id = $1),
attachments AS (DELETE FROM attachment a USING project_baseline_page p
    WHERE a.baseline_page_id = p.id AND p.workspace_id = $1),
revisions AS (DELETE FROM project_baseline_revision WHERE project_baseline_revision.workspace_id = $1),
pages AS (DELETE FROM project_baseline_page WHERE project_baseline_page.workspace_id = $1)
DELETE FROM project_engineering WHERE project_engineering.workspace_id = $1;

-- name: LabrastroBaselineSectionSummaries :many
SELECT content_sha256, summary FROM project_baseline_section_summary
WHERE workspace_id = $1 AND project_id = $2 AND content_sha256 = ANY(sqlc.arg('hashes')::text[]);

-- name: LabrastroInsertBaselineSectionSummary :exec
INSERT INTO project_baseline_section_summary (workspace_id, project_id, content_sha256, summary, model)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (workspace_id, project_id, content_sha256) DO NOTHING;

-- name: LabrastroBaselineSourceIssues :many
SELECT i.number, i.title, src.change_summary
FROM (
    SELECT DISTINCT ON (r.source_issue_id) r.source_issue_id, r.change_summary, r.created_at
    FROM project_baseline_revision r
    WHERE r.workspace_id = $1 AND r.project_id = $2 AND r.page_id = $3 AND r.source_issue_id IS NOT NULL
    ORDER BY r.source_issue_id, r.created_at DESC, r.revision_number DESC
) src
JOIN issue i ON i.id = src.source_issue_id AND i.workspace_id = $1 AND i.project_id = $2
ORDER BY src.created_at DESC, i.id LIMIT 3;

-- name: LabrastroBaselineImpactIssues :many
WITH refs AS (
    SELECT r.source_issue_id AS id, r.created_at AS at FROM project_baseline_revision r
    WHERE r.workspace_id = $1 AND r.project_id = $2 AND r.page_id = ANY(sqlc.arg('page_ids')::uuid[]) AND r.source_issue_id IS NOT NULL
    UNION ALL
    SELECT t.issue_id AS id, t.updated_at AS at FROM project_baseline_thread t
    WHERE t.workspace_id = $1 AND t.project_id = $2 AND t.page_id = ANY(sqlc.arg('page_ids')::uuid[]) AND t.issue_id IS NOT NULL
), related AS (
    SELECT refs.id, max(refs.at) AS at FROM refs GROUP BY refs.id
)
SELECT i.id, i.number, i.title, i.status FROM related r JOIN issue i ON i.id = r.id
WHERE i.workspace_id = $1 AND i.project_id = $2 AND i.status = ANY(sqlc.arg('status_keys')::text[])
ORDER BY r.at DESC, i.id LIMIT 100;
