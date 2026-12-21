-- name: LabrastroSetWorkspaceInspirationAgent :one
-- Binds the workspace's inspiration management agent, or unbinds it when
-- agent_id is NULL. One statement, so a settings page saving another key at
-- the same time cannot drop this one (or vice versa).
UPDATE workspace SET
    settings = CASE
        WHEN sqlc.narg('agent_id')::text IS NULL THEN COALESCE(settings, '{}'::jsonb) - 'inspiration_agent_id'
        ELSE COALESCE(settings, '{}'::jsonb) || jsonb_build_object('inspiration_agent_id', sqlc.narg('agent_id')::text)
    END,
    updated_at = now()
WHERE id = sqlc.arg('id')
RETURNING *;
