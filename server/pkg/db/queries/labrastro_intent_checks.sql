-- name: DeleteIntentChecks :exec
WITH removed AS (
    DELETE FROM project_intent_check
    WHERE workspace_id=$1
      AND (sqlc.narg(project_id)::uuid IS NULL OR project_id=sqlc.narg(project_id)
           OR (NOT sqlc.arg(private_only)::boolean AND contract->'obligations' @>
               jsonb_build_array(jsonb_build_object('target_project_id',sqlc.narg(project_id)::uuid))))
      AND (sqlc.narg(issue_id)::uuid IS NULL OR issue_id=sqlc.narg(issue_id))
      AND (NOT sqlc.arg(private_only)::boolean OR audience='turn')
    RETURNING id
)
DELETE FROM project_intent_result WHERE project_intent_result.workspace_id=$1 AND check_id IN (SELECT id FROM removed);

-- name: GetIntentProposal :one
SELECT * FROM project_wiki_change_proposal
WHERE workspace_id=$1 AND project_id=$2 AND page_id=$3 AND id=$4 AND status='pending';

-- name: IntentOriginCurrent :one
-- A candidate depends on its exact base. A saved clause survives unrelated
-- revisions while its semantic version remains effective or pending.
SELECT EXISTS (
    SELECT FROM project_baseline_clause c
    JOIN project_baseline_page p ON p.workspace_id=c.workspace_id AND p.project_id=c.project_id AND p.id=c.page_id
    JOIN project_baseline_clause_version v ON v.workspace_id=c.workspace_id AND v.project_id=c.project_id AND v.clause_id=c.id
        AND v.id IN (c.effective_version_id,c.approved_pending_version_id)
    WHERE c.workspace_id=$1 AND c.project_id=$2 AND c.id=$3 AND c.page_id=$4
        AND NOT c.retired AND p.archived_at IS NULL AND v.semantic_version_id=$5
        AND (sqlc.arg(base_revision)::int = 0 OR p.last_revision_number=sqlc.arg(base_revision)::int)
);

-- name: IntentBoundIssues :many
SELECT DISTINCT b.issue_id FROM issue_baseline_clause_binding b
WHERE b.workspace_id=$1 AND b.target_project_id=$2
  AND (EXISTS (SELECT FROM issue_pull_request l WHERE l.issue_id=b.issue_id)
    OR EXISTS (SELECT FROM issue_vcs_pull_request l WHERE l.issue_id=b.issue_id));

-- name: IntentClauseVersion :one
SELECT v.*, r.page_id, r.revision_number, p.slug
FROM project_baseline_clause_version v
JOIN project_baseline_revision r ON r.id=v.revision_id AND r.workspace_id=v.workspace_id AND r.project_id=v.project_id
JOIN project_baseline_page p ON p.id=r.page_id AND p.workspace_id=v.workspace_id AND p.project_id=v.project_id
WHERE v.workspace_id=$1 AND v.project_id=$2 AND v.id=$3;

-- name: CreateIntentCheck :one
INSERT INTO project_intent_check
(workspace_id,project_id,request_key,input_sha256,scene,audience,phase,clause_id,issue_id,
 task_id,chat_session_id,binding_epoch,originator_user_id,contract,patch,input,budget)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
RETURNING *;

-- name: FindIntentCheck :one
SELECT * FROM project_intent_check WHERE workspace_id=$1 AND project_id=$2 AND request_key=$3;

-- name: GetIntentCheck :one
SELECT * FROM project_intent_check WHERE workspace_id=$1 AND project_id=$2 AND id=$3;

-- name: ListIntentChecks :many
SELECT * FROM project_intent_check c
WHERE c.workspace_id=$1 AND c.project_id=$2
  AND (sqlc.narg(clause_id)::uuid IS NULL OR c.clause_id=sqlc.narg(clause_id))
  AND (sqlc.narg(issue_id)::uuid IS NULL OR c.issue_id=sqlc.narg(issue_id))
  AND (sqlc.narg(task_id)::uuid IS NULL OR c.task_id=sqlc.narg(task_id))
  AND (c.audience='project' OR c.originator_user_id=sqlc.narg(viewer)::uuid
       OR c.task_id=sqlc.narg(turn_id)::uuid OR (sqlc.arg(decider)::boolean AND c.phase='pending_confirmation'))
  AND (sqlc.narg(after_id)::uuid IS NULL OR (c.created_at,c.id) <
       (SELECT b.created_at,b.id FROM project_intent_check b WHERE b.workspace_id=$1 AND b.project_id=$2 AND b.id=sqlc.narg(after_id)))
ORDER BY c.created_at DESC,c.id DESC LIMIT 51;

-- name: IntentBudgetUsage :many
-- A pending or denied retry still carries usage from earlier attempts.
SELECT task_id, budget FROM project_intent_check
WHERE workspace_id=$1 AND project_id=$2
  AND ((audience='turn' AND chat_session_id=$3 AND binding_epoch=$4)
    OR (audience='project' AND issue_id=$5 AND patch=$6
        AND contract->>'contract_snapshot_sha256'=sqlc.arg(snapshot)::text));

-- name: CancelEngineeringChecks :exec
-- A delivery may consume a contract from a different project.
UPDATE project_intent_check
SET phase='cancelled', budget=budget - 'reserved', updated_at=clock_timestamp()
WHERE workspace_id=$1 AND phase IN ('pending_confirmation','queued','running')
  AND (project_id=$2 OR contract->'obligations' @>
       jsonb_build_array(jsonb_build_object('target_project_id', $2::uuid)));

-- name: SetIntentPhase :one
UPDATE project_intent_check SET phase=$4,budget=$5,updated_at=clock_timestamp()
WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND phase=sqlc.arg(previous) AND updated_at=sqlc.arg(updated_at)
RETURNING *;

-- name: AppendIntentResult :exec
INSERT INTO project_intent_result
(workspace_id,project_id,check_id,attempt,collection_sha256,reused_result_id,tools,evaluations,observations,findings)
SELECT $1,$2,$3,COALESCE(MAX(attempt),0)+1,$4,$5,$6,$7,$8,$9 FROM project_intent_result
WHERE workspace_id=$1 AND project_id=$2 AND check_id=$3;

-- name: IntentResults :many
SELECT * FROM project_intent_result WHERE workspace_id=$1 AND project_id=$2 AND check_id=$3 ORDER BY attempt;

-- name: ReusableIntentResult :one
SELECT r.* FROM project_intent_result r JOIN project_intent_check c
ON c.id=r.check_id AND c.workspace_id=r.workspace_id AND c.project_id=r.project_id
WHERE c.workspace_id=$1 AND c.project_id=$2 AND c.issue_id=$3 AND c.clause_id=$4
AND c.audience='project' AND r.collection_sha256=$5 AND r.observations <> '[]'::jsonb
ORDER BY r.finished_at DESC LIMIT 1;
