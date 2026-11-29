package cli

import (
	"context"
)

// UploadBaselinePageAttachment uploads a rendered artifact (the compiled
// LikeC4 canvas) bound to an engineering-baseline wiki page. The revision id
// is optional traceability for the revision that referenced the file.
func (c *APIClient) UploadBaselinePageAttachment(ctx context.Context, fileData []byte, filename, pageID, revisionID string) (AttachmentResponse, error) {
	return c.uploadAttachmentForm(ctx, fileData, filename, map[string]string{
		"baseline_page_id":     pageID,
		"baseline_revision_id": revisionID,
	})
}
