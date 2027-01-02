-- name: GetWikiAgent :one
SELECT * FROM project_wiki_agent_config WHERE workspace_id = $1 AND project_id = $2;

-- name: GetWikiPermission :one
SELECT * FROM project_wiki_agent_permission
WHERE workspace_id=$1 AND project_id=$2 AND (sqlc.arg(rev)::bigint=0 OR revision=sqlc.arg(rev))
ORDER BY revision DESC LIMIT 1;

-- name: SetWikiPermission :one
-- The engineering project lock serializes changes with the binding and writes.
INSERT INTO project_wiki_agent_permission
    (workspace_id, project_id, revision, binding_epoch, agent_id, can_decide, can_execute, member_id, input_id, task_id)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
RETURNING *;

-- name: SaveWikiAgent :one
-- All settings writers hold the engineering project lock, including first bind.
INSERT INTO project_wiki_agent_config
    (workspace_id, project_id, wiki_agent_id, chat_session_id, binding_epoch, fact_sync_scope,
     checkin_enabled, checkin_interval_seconds, checkin_due_at)
VALUES ($1, $2, $3, $4, 1, $5, $6, $7, now() + make_interval(secs => $7::int))
ON CONFLICT (workspace_id, project_id) DO UPDATE SET
    wiki_agent_id = excluded.wiki_agent_id, chat_session_id = excluded.chat_session_id,
    binding_epoch = project_wiki_agent_config.binding_epoch + (project_wiki_agent_config.wiki_agent_id IS DISTINCT FROM excluded.wiki_agent_id)::int,
    fact_sync_scope = excluded.fact_sync_scope, checkin_enabled = excluded.checkin_enabled,
    checkin_interval_seconds = excluded.checkin_interval_seconds, checkin_due_at = excluded.checkin_due_at,
    check_task_id = CASE WHEN project_wiki_agent_config.wiki_agent_id = excluded.wiki_agent_id THEN project_wiki_agent_config.check_task_id END,
    next_scan_at = now(), failures = 0
RETURNING *;

-- name: StopFailedWikiTurns :exec
UPDATE agent_task_queue SET context = context || '{"wiki_stopped":true}'::jsonb
WHERE chat_session_id = $1 AND status = 'failed' AND NOT (context ? 'wiki_stopped');

-- name: WikiAgentTaskCurrent :one
SELECT EXISTS (
    SELECT FROM agent_task_queue t
    JOIN project_wiki_agent_config c ON c.chat_session_id = t.chat_session_id AND c.wiki_agent_id = t.agent_id
    JOIN project_engineering e ON e.workspace_id = c.workspace_id AND e.project_id = c.project_id AND e.enabled
    WHERE t.id = $1 AND t.agent_id = $2 AND c.workspace_id = $3
      AND NOT (t.context ? 'wiki_stopped')
      AND CASE WHEN sqlc.arg(retry)::boolean THEN t.status = 'failed'
               ELSE t.status NOT IN ('completed', 'failed', 'cancelled') END
      AND c.project_id::text = t.context->>'wiki_project_id'
      AND c.binding_epoch::text = t.context->>'binding_epoch'
);

-- name: ListWikiCheckSources :many
-- Resolve only the current attempt of each check in this activity page.
-- Recheck the binding on primary even if history was read from a replica.
SELECT t.id, t.chat_input_task_id, p.id AS project_id, p.title
FROM agent_task_queue t
JOIN project_wiki_agent_config c ON c.chat_session_id=t.chat_session_id AND c.wiki_agent_id=t.agent_id
JOIN project p ON p.workspace_id=c.workspace_id AND p.id=c.project_id
JOIN project_engineering e ON e.workspace_id=c.workspace_id AND e.project_id=c.project_id AND e.enabled
WHERE c.workspace_id=$1 AND t.id=ANY(sqlc.arg(task_ids)::uuid[])
  AND NOT (c.project_id=ANY(COALESCE(sqlc.arg(hidden_ids)::uuid[], ARRAY[]::uuid[])))
  AND c.project_id::text=t.context->>'wiki_project_id' AND c.binding_epoch::text=t.context->>'binding_epoch'
  AND t.context->>'check'='true' AND t.chat_input_task_id IS NOT NULL
  AND NOT EXISTS (
      SELECT FROM agent_task_queue newer
      WHERE newer.chat_session_id=t.chat_session_id AND newer.chat_input_task_id=t.chat_input_task_id
        AND (newer.created_at, newer.id) > (t.created_at, t.id)
  );

-- name: ListWikiAgentTurns :many
-- Retries inherit the original input. Only the last attempt owns its answer.
SELECT DISTINCT ON (t.chat_input_task_id) t.id, t.chat_input_task_id, t.created_at, t.status, t.attempt,
       t.context, COALESCE(m.content, '')::text AS answer
FROM agent_task_queue t
LEFT JOIN chat_message m ON m.task_id = t.id AND m.chat_session_id = t.chat_session_id
    AND m.role = 'assistant' AND m.message_kind = 'message'
WHERE t.chat_session_id = $1 AND t.context->>'binding_epoch' = sqlc.arg(epoch)::text
  AND (t.originator_user_id = $2 OR t.context->>'check' = 'true')
  AND (sqlc.narg(before_input)::uuid IS NULL OR t.chat_input_task_id < sqlc.narg(before_input))
  AND (sqlc.narg(check_input)::uuid IS NULL OR
       (t.chat_input_task_id=sqlc.narg(check_input) AND t.context->>'check'='true'))
ORDER BY t.chat_input_task_id DESC, t.created_at DESC, t.id DESC, m.created_at DESC
LIMIT sqlc.arg(max_turns);

-- name: WikiFactMatchesBinding :one
-- Unregistered projects can backfill historical receipts. Once a delivery
-- has a declared target, it cannot serve as evidence for an unrelated rule.
SELECT COALESCE(bool_or(issue_project_id=$3 AND target_project_id=$3 AND clause_id=$4), true)::boolean AS matches
FROM issue_baseline_clause_binding WHERE workspace_id=$1 AND issue_id=$2;

-- name: CreateWikiProposal :one
INSERT INTO project_wiki_change_proposal
    (workspace_id, project_id, page_id, base_revision_number, section, content_markdown, reason, agent_id, task_id)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
ON CONFLICT (workspace_id, project_id, task_id, page_id, section) DO NOTHING
RETURNING *;

-- name: ListWikiProposals :many
SELECT p.*, b.slug AS page_slug FROM project_wiki_change_proposal p
JOIN project_baseline_page b ON b.workspace_id=p.workspace_id AND b.project_id=p.project_id AND b.id=p.page_id
WHERE p.workspace_id=$1 AND p.project_id=$2
ORDER BY p.status = 'pending' DESC, p.created_at DESC;

-- name: LockWikiProposal :one
SELECT * FROM project_wiki_change_proposal
WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND status='pending' FOR UPDATE;

-- name: DecideWikiProposal :one
UPDATE project_wiki_change_proposal SET status=$4, decided_by=$5, decided_at=clock_timestamp(), revision_id=$6,
    decided_by_type=$7, decision_task_id=$8, decision_input_id=$9, decision_member_id=$10, decision_reason=$11
WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND status='pending' RETURNING *;

-- name: DueWikiAgents :many
SELECT c.workspace_id, c.project_id FROM project_wiki_agent_config c
JOIN project_engineering e USING (workspace_id, project_id)
JOIN project p ON p.workspace_id=c.workspace_id AND p.id=c.project_id
WHERE e.enabled AND p.archived_at IS NULL AND c.wiki_agent_id IS NOT NULL
  AND c.next_scan_at <= now() AND c.failures < 3
ORDER BY c.next_scan_at LIMIT 25;

-- name: RecordWikiScan :one
UPDATE project_wiki_agent_config SET next_scan_at=now()+interval '1 minute',
    checked_events=$3, check_task_id=$4, failures=$5,
    last_checked_at=CASE WHEN sqlc.arg(scanned)::boolean THEN now() ELSE last_checked_at END,
    checkin_due_at=CASE WHEN sqlc.arg(scanned)::boolean AND checkin_due_at <= now() THEN now()+make_interval(secs => checkin_interval_seconds) ELSE checkin_due_at END
WHERE workspace_id=$1 AND project_id=$2 RETURNING last_checked_at;

-- name: FailWikiScan :exec
UPDATE project_wiki_agent_config SET failures=failures+1, next_scan_at=now()+interval '1 minute'
WHERE workspace_id=$1 AND project_id=$2 AND binding_epoch=$3 AND next_scan_at<=now();

-- name: WikiSemanticChanges :many
-- Compare semantic identities, so editorial or fact-only saves cannot wake the agent.
SELECT c.clause_key, p.slug, r.revision_number, v.id, c.retired, p.id AS page_id
FROM project_baseline_clause c JOIN project_baseline_page p ON p.id=c.page_id
JOIN LATERAL (
    SELECT id, revision_id FROM project_baseline_clause_version
    WHERE workspace_id=c.workspace_id AND project_id=c.project_id AND clause_id=c.id AND edit_kind='contract_change'
    ORDER BY created_at DESC LIMIT 1
) v ON true
JOIN project_baseline_revision r ON r.id=v.revision_id
WHERE c.workspace_id=$1 AND c.project_id=$2
UNION ALL
-- A standalone LikeC4 model or a page without headings has no clause ledger.
SELECT ''::text, p.slug, r.revision_number, r.id, false, p.id
FROM project_baseline_page p
JOIN LATERAL (
    SELECT id, revision_number FROM project_baseline_revision
    WHERE page_id=p.id AND revision_kind IN ('create','content','rollback')
    ORDER BY revision_number DESC LIMIT 1
) r ON true
WHERE p.workspace_id=$1 AND p.project_id=$2 AND p.archived_at IS NULL
  AND NOT EXISTS (SELECT FROM project_baseline_clause c WHERE c.page_id=p.id AND NOT c.retired)
ORDER BY clause_key, slug;

-- name: DeleteWikiAgentForSession :exec
UPDATE project_wiki_agent_config SET chat_session_id=NULL, wiki_agent_id=NULL, check_task_id=NULL,
    binding_epoch=binding_epoch+1, checkin_enabled=false, fact_sync_scope='[]'
WHERE chat_session_id=$1;

-- name: DeleteWikiAgents :exec
WITH permissions AS (
    DELETE FROM project_wiki_agent_permission
    WHERE workspace_id=$1 AND (sqlc.narg(project_id)::uuid IS NULL OR project_id=sqlc.narg(project_id))
), proposals AS (
    DELETE FROM project_wiki_change_proposal
    WHERE workspace_id=$1 AND (sqlc.narg(project_id)::uuid IS NULL OR project_id=sqlc.narg(project_id))
)
DELETE FROM project_wiki_agent_config
WHERE project_wiki_agent_config.workspace_id=$1 AND (sqlc.narg(project_id)::uuid IS NULL OR project_wiki_agent_config.project_id=sqlc.narg(project_id));

-- name: WikiDeliveries :many
-- A delivered binding and a newly merged patch can arrive in either order.
WITH linked AS (
    SELECT b.id, b.issue_id, b.issue_project_id, b.target_clause_version_id, i.status,
           p.slug, p.id AS page_id, v.revision_id, r.revision_number, c.clause_key
    FROM issue_baseline_clause_binding b
    JOIN issue i ON i.workspace_id=b.workspace_id AND i.id=b.issue_id AND i.project_id=b.issue_project_id
    JOIN project_engineering e ON e.workspace_id=i.workspace_id AND e.project_id=i.project_id AND e.enabled
    JOIN project_baseline_clause c ON c.id=b.clause_id AND c.project_id=b.target_project_id
    JOIN project_baseline_clause_version v ON v.id=b.target_clause_version_id
    JOIN project_baseline_revision r ON r.id=v.revision_id
    JOIN project_baseline_page p ON p.id=r.page_id
    WHERE b.workspace_id=$1 AND b.target_project_id=$2
      AND NOT (b.issue_project_id = ANY(COALESCE(sqlc.arg(hidden_ids)::uuid[], ARRAY[]::uuid[])))
), merged AS (
    SELECT l.issue_id, pr.id FROM issue_pull_request l JOIN github_pull_request pr ON pr.id=l.pull_request_id
    WHERE pr.workspace_id=$1 AND pr.state='merged'
    UNION ALL
    SELECT l.issue_id, pr.id FROM issue_vcs_pull_request l JOIN vcs_pull_request pr ON pr.id=l.pull_request_id
    WHERE pr.workspace_id=$1 AND pr.state='merged'
)
SELECT b.*, m.id AS pr_id FROM linked b LEFT JOIN merged m ON m.issue_id=b.issue_id
WHERE b.status=ANY(sqlc.arg(done_keys)::text[]) OR m.id IS NOT NULL
ORDER BY b.id, m.id;

-- name: WikiUnregisteredDeliveries :many
SELECT i.id FROM issue i
WHERE i.workspace_id=$1 AND i.project_id=$2 AND i.status=ANY(sqlc.arg(done_keys)::text[])
  AND NOT EXISTS (SELECT FROM issue_baseline_clause_binding b WHERE b.workspace_id=$1 AND b.issue_id=i.id)
  AND NOT EXISTS (SELECT FROM project_baseline_revision r WHERE r.workspace_id=$1 AND r.project_id=$2 AND r.source_issue_id=i.id)
  AND (EXISTS (SELECT FROM issue_pull_request l JOIN github_pull_request pr ON pr.id=l.pull_request_id
               WHERE l.issue_id=i.id AND pr.workspace_id=$1 AND pr.state='merged')
    OR EXISTS (SELECT FROM issue_vcs_pull_request l JOIN vcs_pull_request pr ON pr.id=l.pull_request_id
               WHERE l.issue_id=i.id AND pr.workspace_id=$1 AND pr.state='merged'))
ORDER BY i.id;

-- name: SetWikiSessionOwner :exec
UPDATE chat_session SET creator_id=$2 WHERE id=$1;

-- The project lock orders new inputs and writes. Retries share their input ID.
-- A subsequent message from another member or the scheduler is independent.
-- name: WikiInputCurrent :one
SELECT NOT EXISTS (
    SELECT FROM agent_task_queue t WHERE t.chat_session_id=$1 AND t.originator_user_id=$2
      AND t.context->>'binding_epoch'=sqlc.arg(epoch)::text AND t.context->>'check'='false'
      AND t.chat_input_task_id > $3
);

-- name: LockWikiSettingsSessions :exec
-- Lock the source chat and any existing Wiki session in the same order as
-- LockRuntimeTeardownChatSessions. Read the latest input in a fresh statement
-- after any concurrent send has released its lock.
SELECT s.id FROM agent_task_queue t
JOIN chat_session s ON s.id IN (t.chat_session_id, sqlc.narg(wiki_session_id)::uuid)
WHERE t.id = @task_id AND t.chat_session_id IS NOT NULL
ORDER BY s.id
FOR UPDATE OF s;

-- name: WikiSettingsChatInput :one
-- A direct send records its authenticated sender separately from the run's
-- human attribution. A later acknowledgement can overtake an earlier one,
-- so the whole run must be clear of outstanding guidance.
SELECT s.id AS session_id, s.creator_id, s.is_project_main, latest.id AS input_id
FROM agent_task_queue t
JOIN chat_session s ON s.id=t.chat_session_id AND s.agent_id=t.agent_id
JOIN LATERAL (
    SELECT m.id, m.task_id FROM chat_message m
    WHERE m.chat_session_id=s.id AND m.role='user' AND m.message_kind='message'
    ORDER BY m.created_at DESC, m.id DESC LIMIT 1
) latest ON latest.task_id=t.chat_input_task_id
WHERE t.id=$1 AND t.agent_id=$2 AND t.status='running'
  AND t.context->>'chat_input_actor_type'='member'
  AND t.originator_user_id=s.creator_id AND t.initiator_user_id=s.creator_id
  AND s.workspace_id=$3 AND s.status='active' AND NOT s.is_project_channel
  AND NOT EXISTS (SELECT FROM channel_chat_session_binding b WHERE b.chat_session_id=s.id)
  AND NOT EXISTS (SELECT FROM labrastro_tip_chat tip WHERE tip.chat_session_id=s.id)
  AND NOT EXISTS (SELECT FROM chat_task_supplement g WHERE g.task_id=t.id AND g.status IN ('pending','delivering'));
