CREATE TABLE issue_baseline_clause_binding (
 workspace_id uuid NOT NULL,
 issue_id uuid NOT NULL,
 issue_project_id uuid NOT NULL,
 target_project_id uuid NOT NULL,
 clause_id uuid NOT NULL,
 relation_kind text NOT NULL CHECK(relation_kind IN ('follows','changes','verifies')),
 basis_clause_version_id uuid,
 target_clause_version_id uuid,
 id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(relation_kind <> 'changes' OR (basis_clause_version_id IS NOT NULL AND target_clause_version_id IS NOT NULL)),
 UNIQUE (workspace_id, issue_id, clause_id, relation_kind)
);
