CREATE TABLE project_baseline_clause (
 workspace_id uuid NOT NULL, project_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 clause_kind text NOT NULL, clause_key text NOT NULL, page_id uuid NOT NULL,
 title text NOT NULL, effective_version_id uuid, approved_pending_version_id uuid,
 retired boolean NOT NULL DEFAULT false
);
CREATE TABLE project_baseline_clause_version (
 workspace_id uuid NOT NULL, project_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 clause_id uuid NOT NULL, revision_id uuid NOT NULL, content_sha256 text NOT NULL,
 semantic_version_id uuid NOT NULL, edit_kind text NOT NULL CHECK(edit_kind IN ('editorial','fact_sync','contract_change')),
 version_state text NOT NULL CHECK(version_state IN ('draft','approved_pending','effective','superseded','retired')),
 applies_to_scope jsonb, activation_rule text, approved_by uuid, approved_at timestamptz, effective_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE project_baseline_clause_lineage (
 workspace_id uuid NOT NULL, project_id uuid NOT NULL, from_clause_id uuid NOT NULL,
 to_clause_id uuid, revision_id uuid NOT NULL, relation_kind text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
