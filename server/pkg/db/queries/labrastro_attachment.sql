-- name: LockWorkspaceForAttachmentUpload :one
-- Uploads that bind to an engineering-baseline page serialize with workspace
-- deletion: the delete holds this row FOR UPDATE, so either the upload commits
-- first (and its row is seen by the teardown snapshot) or it waits and then
-- finds the page gone.
SELECT id FROM workspace WHERE id = $1 FOR SHARE;

-- name: LockAttachmentAccessMembers :many
-- Share-locks every workspace member row the upload depends on until the
-- attachment commits. Member removal takes the same row FOR UPDATE, so it
-- either lands before this read (the row disappears and the upload is
-- refused) or waits until the attachment is durable.
SELECT user_id FROM member
WHERE workspace_id = sqlc.arg(workspace_id)
  AND user_id = ANY(sqlc.arg(user_ids)::uuid[])
ORDER BY user_id
FOR SHARE;

-- name: LockAttachmentAccessProjectMembers :many
-- Same boundary for private-project membership: an explicit removal waits, or
-- lands first and the visibility re-read sees the project as hidden.
SELECT user_id FROM project_member
WHERE workspace_id = sqlc.arg(workspace_id)
  AND project_id = sqlc.arg(project_id)
  AND user_id = ANY(sqlc.arg(user_ids)::uuid[])
ORDER BY user_id
FOR SHARE;

-- name: LabrastroListProjectAttachmentsByFilenames :many
-- One bounded read for embeds that resolve against another active page.
SELECT DISTINCT ON (a.baseline_page_id, a.filename) a.*
FROM attachment a
JOIN project_baseline_page p ON p.id = a.baseline_page_id
WHERE a.workspace_id = sqlc.arg(workspace_id)
  AND p.workspace_id = sqlc.arg(workspace_id)
  AND p.project_id = sqlc.arg(project_id)
  AND p.archived_at IS NULL
  AND a.filename = ANY(sqlc.arg(filenames)::text[])
ORDER BY a.baseline_page_id, a.filename, a.created_at DESC, a.id DESC;

-- name: ListAttachmentsByBaselinePage :many
-- Every artifact ever bound to the page, oldest first. Readers resolve a
-- `src="name.html"` fence by filename against the newest row (the same rule
-- Issue and Chat use), so old revisions stay resolvable without extra joins.
SELECT * FROM attachment
WHERE baseline_page_id = $1 AND workspace_id = $2
ORDER BY created_at ASC, id ASC;

-- name: ListBaselineAttachmentURLsByProject :many
-- Collected before deletion so the handler can remove the stored objects after
-- the metadata transaction commits.
SELECT a.url FROM attachment a
JOIN project_baseline_page p ON p.id = a.baseline_page_id
WHERE a.workspace_id = sqlc.arg(workspace_id) AND p.project_id = sqlc.arg(project_id);

-- name: ListBaselineAttachmentURLsByWorkspace :many
SELECT url FROM attachment
WHERE workspace_id = sqlc.arg(workspace_id) AND baseline_page_id IS NOT NULL;

-- name: ListBaselineVaultAttachments :many
-- Include archived pages for restores. Only the latest binding is visible.
SELECT DISTINCT ON (a.baseline_page_id, a.filename) a.*
FROM attachment a
JOIN project_baseline_page p ON p.id = a.baseline_page_id
WHERE a.workspace_id = sqlc.arg(workspace_id)
  AND p.workspace_id = sqlc.arg(workspace_id)
  AND p.project_id = sqlc.arg(project_id)
ORDER BY a.baseline_page_id, a.filename, a.created_at DESC, a.id DESC;
