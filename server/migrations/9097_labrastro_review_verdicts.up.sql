-- A check records a past comparison. Only the provider mirror can say
-- which target the PR has now. Existing PRs stay unknown until synced.
ALTER TABLE github_pull_request ADD COLUMN base_sha text NOT NULL DEFAULT '';
ALTER TABLE vcs_pull_request ADD COLUMN base_sha text NOT NULL DEFAULT '';

CREATE TABLE issue_review_verdict (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    pull_request_kind text NOT NULL,
    pull_request_id uuid NOT NULL,
    head_sha text NOT NULL,
    base_sha text NOT NULL,
    stage_kind text NOT NULL CHECK (stage_kind IN ('admission', 'primary_review', 're_review', 'qa')),
    verdict text NOT NULL CHECK (verdict IN ('approved', 'changes_requested', 'exempted', 'blocked')),
    reviewed_paths jsonb NOT NULL,
    contract_snapshot_sha256 text NOT NULL,
    target_project_ids uuid[] NOT NULL,
    clause_versions jsonb NOT NULL,
    summary text NOT NULL,
    evidence_refs jsonb NOT NULL,
    actor_type text NOT NULL,
    actor_id uuid NOT NULL,
    task_id uuid,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
