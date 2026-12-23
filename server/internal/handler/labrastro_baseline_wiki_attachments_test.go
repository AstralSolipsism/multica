package handler

import (
	"bytes"
	"context"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type baselineWikiAttachmentsOut struct {
	Page struct {
		ID string `json:"id"`
	} `json:"page"`
	Revision struct {
		ID string `json:"id"`
	} `json:"revision"`
	Attachments []struct {
		ID          string `json:"id"`
		Filename    string `json:"filename"`
		ContentType string `json:"content_type"`
		SizeBytes   int64  `json:"size_bytes"`
	} `json:"attachments"`
}

func uploadBaselineAttachment(t *testing.T, filename string, data []byte, fields map[string]string) *testutil.Response {
	return uploadBaselineAttachmentAs(t, testUserID, filename, data, fields)
}

func uploadBaselineAttachmentAs(t *testing.T, userID, filename string, data []byte, fields map[string]string) *testutil.Response {
	t.Helper()
	return uploadBaselineAttachmentWithHeaders(t, filename, data, fields, map[string]string{
		"X-User-ID":      userID,
		"X-Workspace-ID": testWorkspaceID,
	})
}

func uploadBaselineAttachmentWithHeaders(t *testing.T, filename string, data []byte, fields, headers map[string]string) *testutil.Response {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", filename)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(data); err != nil {
		t.Fatal(err)
	}
	for name, value := range fields {
		if err := writer.WriteField(name, value); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/upload-file", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	return testutil.Call(t, testHandler.UploadFile, req)
}

func TestBaselineWikiPageAttachmentReadAndUpload(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	page := f.create("session", "架构", "architecture", nil, nil, "## 架构\n\n```html src=\"architecture.html\"\n交互画布见附件。\n```\n")

	store := &mockStorage{}
	originalStorage, originalSigner := testHandler.Storage, testHandler.CFSigner
	testHandler.Storage, testHandler.CFSigner = store, nil
	t.Cleanup(func() { testHandler.Storage, testHandler.CFSigner = originalStorage, originalSigner })
	t.Cleanup(func() {
		testPool.Exec(context.Background(), "DELETE FROM attachment WHERE baseline_page_id = $1", page.Page.ID)
	})

	canvas := []byte("<!doctype html><html><body>canvas</body></html>")
	var uploaded AttachmentResponse
	uploadBaselineAttachment(t, "architecture.html", canvas, map[string]string{
		"baseline_page_id":     page.Page.ID,
		"baseline_revision_id": page.Revision.ID,
	}).Want(200).JSON(&uploaded)
	if uploaded.Filename != "architecture.html" || !strings.HasPrefix(uploaded.ContentType, "text/html") {
		t.Fatalf("uploaded = %+v", uploaded)
	}

	stored, err := testHandler.Queries.GetAttachment(context.Background(), db.GetAttachmentParams{
		ID: parseUUID(uploaded.ID), WorkspaceID: parseUUID(testWorkspaceID),
	})
	if err != nil {
		t.Fatal(err)
	}
	if uuidToString(stored.BaselinePageID) != page.Page.ID || uuidToString(stored.BaselineRevisionID) != page.Revision.ID {
		t.Fatalf("binding = page %s revision %s", uuidToString(stored.BaselinePageID), uuidToString(stored.BaselineRevisionID))
	}

	var read baselineWikiAttachmentsOut
	testutil.Call(t, testHandler.LabrastroReadWikiPage, f.request("session", "GET", "/baseline/pages/architecture", nil, map[string]string{"page": "architecture"})).Want(200).JSON(&read)
	if len(read.Attachments) != 1 || read.Attachments[0].ID != uploaded.ID || read.Attachments[0].Filename != "architecture.html" || read.Attachments[0].SizeBytes != int64(len(canvas)) {
		t.Fatalf("page attachments = %+v", read.Attachments)
	}
}

func TestBaselineWikiPageReadIncludesCrossPageEmbeds(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	source := f.create("session", "引用页", "source", nil, nil, "![[shared.png]]\n![[assets/canvas.html]]\n![[shared.png]]")
	target := f.create("session", "附件页", "target", nil, nil, "attachments")

	store := &mockStorage{}
	originalStorage, originalSigner := testHandler.Storage, testHandler.CFSigner
	testHandler.Storage, testHandler.CFSigner = store, nil
	t.Cleanup(func() { testHandler.Storage, testHandler.CFSigner = originalStorage, originalSigner })
	t.Cleanup(func() {
		testPool.Exec(context.Background(), "DELETE FROM attachment WHERE baseline_page_id = ANY($1::uuid[])", []string{source.Page.ID, target.Page.ID})
	})

	var old, newest, canvas AttachmentResponse
	fields := map[string]string{"baseline_page_id": target.Page.ID, "baseline_revision_id": target.Revision.ID}
	uploadBaselineAttachment(t, "shared.png", []byte("old"), fields).Want(200).JSON(&old)
	uploadBaselineAttachment(t, "canvas.html", []byte("<html></html>"), fields).Want(200).JSON(&canvas)
	uploadBaselineAttachment(t, "shared.png", []byte("newest"), fields).Want(200).JSON(&newest)

	var read baselineWikiAttachmentsOut
	testutil.Call(t, testHandler.LabrastroReadWikiPage, f.request("session", "GET", "/baseline/pages/source", nil, map[string]string{"page": "source"})).Want(200).JSON(&read)
	if len(read.Attachments) != 2 {
		t.Fatalf("cross-page attachments=%+v", read.Attachments)
	}
	byFilename := map[string]string{}
	for _, attachment := range read.Attachments {
		byFilename[attachment.Filename] = attachment.ID
	}
	if byFilename["shared.png"] != newest.ID || byFilename["shared.png"] == old.ID || byFilename["canvas.html"] != canvas.ID {
		t.Fatalf("cross-page attachments=%+v", read.Attachments)
	}
}

func TestBaselineWikiPageReadIncludesEveryMissingCrossPageFilename(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	filenames := make([]string, 11)
	var content strings.Builder
	for i := range filenames {
		filenames[i] = fmt.Sprintf("image-%02d.png", i)
		fmt.Fprintf(&content, "![[%s]]\n", filenames[i])
	}
	source := f.create("session", "引用页", "source", nil, nil, content.String())
	pageIDs := []string{source.Page.ID}

	store := &mockStorage{}
	originalStorage, originalSigner := testHandler.Storage, testHandler.CFSigner
	testHandler.Storage, testHandler.CFSigner = store, nil
	t.Cleanup(func() { testHandler.Storage, testHandler.CFSigner = originalStorage, originalSigner })
	t.Cleanup(func() {
		testPool.Exec(context.Background(), "DELETE FROM attachment WHERE baseline_page_id = ANY($1::uuid[])", pageIDs)
	})
	for i, filename := range filenames {
		target := f.create("session", fmt.Sprintf("附件页 %d", i), fmt.Sprintf("target-%02d", i), nil, nil, "attachments")
		pageIDs = append(pageIDs, target.Page.ID)
		uploadBaselineAttachment(t, filename, []byte(filename), map[string]string{
			"baseline_page_id": target.Page.ID, "baseline_revision_id": target.Revision.ID,
		}).Want(200)
	}

	var read baselineWikiAttachmentsOut
	testutil.Call(t, testHandler.LabrastroReadWikiPage, f.request("session", "GET", "/baseline/pages/source", nil, map[string]string{"page": "source"})).Want(200).JSON(&read)
	if len(read.Attachments) != len(filenames) {
		t.Fatalf("cross-page attachments=%+v", read.Attachments)
	}
	byFilename := map[string]bool{}
	for _, attachment := range read.Attachments {
		byFilename[attachment.Filename] = true
	}
	for _, filename := range filenames {
		if !byFilename[filename] {
			t.Errorf("missing attachment %q in %+v", filename, read.Attachments)
		}
	}
}

func TestBaselineWikiAttachmentUploadRejectsForeignOwners(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	first := f.create("session", "架构", "architecture", nil, nil, "## 架构\n")
	second := f.create("session", "另一页", "other", nil, nil, "## 另一页\n")

	store := &mockStorage{}
	originalStorage, originalSigner := testHandler.Storage, testHandler.CFSigner
	testHandler.Storage, testHandler.CFSigner = store, nil
	t.Cleanup(func() { testHandler.Storage, testHandler.CFSigner = originalStorage, originalSigner })
	t.Cleanup(func() {
		testPool.Exec(context.Background(), "DELETE FROM attachment WHERE baseline_page_id = ANY($1::uuid[])",
			[]string{first.Page.ID, second.Page.ID})
	})

	// A revision of another page must not be attached to this one.
	uploadBaselineAttachment(t, "architecture.html", []byte("<html></html>"), map[string]string{
		"baseline_page_id":     first.Page.ID,
		"baseline_revision_id": second.Revision.ID,
	}).Want(http.StatusForbidden)

	// A revision id without a page has no owner to validate against.
	uploadBaselineAttachment(t, "architecture.html", []byte("<html></html>"), map[string]string{
		"baseline_revision_id": first.Revision.ID,
	}).Want(http.StatusBadRequest)

	// An unknown page id is rejected before anything is stored.
	uploadBaselineAttachment(t, "architecture.html", []byte("<html></html>"), map[string]string{
		"baseline_page_id": "00000000-0000-4000-8000-000000000000",
	}).Want(http.StatusForbidden)

	var count int
	if err := testPool.QueryRow(context.Background(), "SELECT count(*) FROM attachment WHERE baseline_page_id = $1", first.Page.ID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("rejected uploads left %d attachment rows", count)
	}
}

func TestUploadFileRejectsMixedAttachmentOwners(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	page := f.create("session", "架构", "architecture", nil, nil, "## 架构\n")
	issue := dbfx.Issue(t, "mixed owner target")

	store := &recordingStorage{}
	originalStorage, originalSigner := testHandler.Storage, testHandler.CFSigner
	testHandler.Storage, testHandler.CFSigner = store, nil
	t.Cleanup(func() { testHandler.Storage, testHandler.CFSigner = originalStorage, originalSigner })

	uploadBaselineAttachment(t, "architecture.html", []byte("<html></html>"), map[string]string{
		"baseline_page_id": page.Page.ID,
		"issue_id":         issue,
	}).Want(http.StatusBadRequest)

	if len(store.files) != 0 || len(store.deleted) != 0 {
		t.Fatalf("rejected mixed upload touched storage: files=%v deleted=%v", store.files, store.deleted)
	}
}

func TestBaselinePageAttachmentIsNotClaimedByIssueOrComment(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	page := f.create("session", "架构", "architecture", nil, nil, "## 架构\n")
	issue := dbfx.Issue(t, "claim target")
	comment := dbfx.Comment(t, issue, "claim comment")

	store := &mockStorage{}
	originalStorage, originalSigner := testHandler.Storage, testHandler.CFSigner
	testHandler.Storage, testHandler.CFSigner = store, nil
	t.Cleanup(func() { testHandler.Storage, testHandler.CFSigner = originalStorage, originalSigner })
	t.Cleanup(func() {
		testPool.Exec(context.Background(), "DELETE FROM attachment WHERE baseline_page_id = $1", page.Page.ID)
	})

	var uploaded AttachmentResponse
	uploadBaselineAttachment(t, "architecture.html", []byte("<html></html>"), map[string]string{
		"baseline_page_id": page.Page.ID,
	}).Want(200).JSON(&uploaded)
	attachmentID := parseUUID(uploaded.ID)

	linked, err := testHandler.Queries.LinkAttachmentsToIssue(context.Background(), db.LinkAttachmentsToIssueParams{
		IssueID: parseUUID(issue), WorkspaceID: parseUUID(testWorkspaceID),
		AttachmentIds: []pgtype.UUID{attachmentID}, BumpRevision: true,
	})
	if err != nil || linked.LinkedCount != 0 {
		t.Fatalf("issue claim = (%+v, %v), want no link", linked, err)
	}
	if err := testHandler.Queries.LinkAttachmentsToComment(context.Background(), db.LinkAttachmentsToCommentParams{
		CommentID: parseUUID(comment), IssueID: parseUUID(issue), WorkspaceID: parseUUID(testWorkspaceID),
		AttachmentIds: []pgtype.UUID{attachmentID},
	}); err != nil {
		t.Fatal(err)
	}
	locked, err := testHandler.Queries.LockUnboundAttachmentsForCommentLink(context.Background(), db.LockUnboundAttachmentsForCommentLinkParams{
		WorkspaceID: parseUUID(testWorkspaceID), AttachmentIds: []pgtype.UUID{attachmentID},
	})
	if err != nil || len(locked) != 0 {
		t.Fatalf("comment lock = (%v, %v), want none", locked, err)
	}
	lockedForIssue, err := testHandler.Queries.LockAttachmentsForIssueLink(context.Background(), db.LockAttachmentsForIssueLinkParams{
		WorkspaceID: parseUUID(testWorkspaceID), AttachmentIds: []pgtype.UUID{attachmentID},
	})
	if err != nil || len(lockedForIssue) != 0 {
		t.Fatalf("issue lock = (%v, %v), want none", lockedForIssue, err)
	}
	linkedChat, err := testHandler.Queries.LinkAttachmentsToChatMessage(context.Background(), db.LinkAttachmentsToChatMessageParams{
		ChatMessageID: parseUUID(uuid.NewString()), ChatSessionID: parseUUID(uuid.NewString()),
		WorkspaceID: parseUUID(testWorkspaceID), UploaderType: "member", UploaderID: parseUUID(testUserID),
		AttachmentIds: []pgtype.UUID{attachmentID},
	})
	if err != nil || len(linkedChat) != 0 {
		t.Fatalf("chat claim = (%v, %v), want none", linkedChat, err)
	}
	bound, err := testHandler.Queries.BindChatAttachmentsToMessage(context.Background(), db.BindChatAttachmentsToMessageParams{
		ChatMessageID: parseUUID(uuid.NewString()), WorkspaceID: parseUUID(testWorkspaceID),
		TaskID: parseUUID(uuid.NewString()),
	})
	if err != nil || len(bound) != 0 {
		t.Fatalf("chat task bind = (%v, %v), want none", bound, err)
	}
	if _, err := testHandler.Queries.ReplaceCommentAttachments(context.Background(), db.ReplaceCommentAttachmentsParams{
		CommentID: parseUUID(comment), IssueID: parseUUID(issue), AttachmentIds: []pgtype.UUID{attachmentID},
	}); err != nil {
		t.Fatal(err)
	}
	stored, err := testHandler.Queries.GetAttachment(context.Background(), db.GetAttachmentParams{
		ID: attachmentID, WorkspaceID: parseUUID(testWorkspaceID),
	})
	if err != nil {
		t.Fatal(err)
	}
	if stored.IssueID.Valid || stored.CommentID.Valid || uuidToString(stored.BaselinePageID) != page.Page.ID {
		t.Fatalf("page attachment was claimed: issue=%v comment=%v page=%s", stored.IssueID.Valid, stored.CommentID.Valid, uuidToString(stored.BaselinePageID))
	}
}

func TestPrivateProjectHidesMixedPageAttachment(t *testing.T) {
	f := newPrivateProjectFixture(t)
	var pageID string
	if err := testPool.QueryRow(context.Background(), `
		INSERT INTO project_baseline_page (workspace_id, project_id, title, slug, position, current_revision_id, last_revision_number)
		VALUES ($1, $2, 'secret canvas', $3, 0, gen_random_uuid(), 0)
		RETURNING id::text
	`, testWorkspaceID, f.projectID, "secret-canvas-"+uuid.NewString()[:8]).Scan(&pageID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		testPool.Exec(context.Background(), "DELETE FROM attachment WHERE baseline_page_id = $1", pageID)
		testPool.Exec(context.Background(), "DELETE FROM project_baseline_page WHERE id = $1", pageID)
	})

	store := &mockStorage{}
	originalStorage, originalSigner := testHandler.Storage, testHandler.CFSigner
	testHandler.Storage, testHandler.CFSigner = store, nil
	t.Cleanup(func() { testHandler.Storage, testHandler.CFSigner = originalStorage, originalSigner })

	body := []byte("<html><body>secret canvas</body></html>")
	url, err := store.Upload(context.Background(), "secret-canvas.html", body, "text/html", "secret.html")
	if err != nil {
		t.Fatal(err)
	}
	var attachmentID string
	if err := testPool.QueryRow(context.Background(), `
		INSERT INTO attachment (workspace_id, issue_id, baseline_page_id, uploader_type, uploader_id, filename, url, content_type, size_bytes)
		VALUES ($1, $2, $3, 'member', $4, 'secret.html', $5, 'text/html', $6)
		RETURNING id::text
	`, testWorkspaceID, f.publicIssue, pageID, testUserID, url, len(body)).Scan(&attachmentID); err != nil {
		t.Fatal(err)
	}

	read := func(userID string) *testutil.Response {
		req, _ := newPreviewRequest(t, attachmentID, testWorkspaceID)
		req.Header.Set("X-User-ID", userID)
		return testutil.Call(t, testHandler.GetAttachmentContent, req)
	}
	// The row also carries a visible issue; the hidden page owner must win.
	read(f.outsider).Want(http.StatusNotFound)
	read(f.insider).Want(http.StatusOK)
}

// A page-bound row whose page is gone is an orphan: it stays invisible to
// every member, including one who sees every project and therefore skips the
// hidden-owner lookups altogether. While the page exists, a member of its
// project still reads it.
func TestOrphanPageAttachmentFailsClosed(t *testing.T) {
	f := newPrivateProjectFixture(t)
	var pageID string
	if err := testPool.QueryRow(context.Background(), `
		INSERT INTO project_baseline_page (workspace_id, project_id, title, slug, position, current_revision_id, last_revision_number)
		VALUES ($1, $2, 'orphaned canvas', $3, 0, gen_random_uuid(), 0)
		RETURNING id::text
	`, testWorkspaceID, f.projectID, "orphaned-canvas-"+uuid.NewString()[:8]).Scan(&pageID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		testPool.Exec(context.Background(), "DELETE FROM attachment WHERE baseline_page_id = $1", pageID)
		testPool.Exec(context.Background(), "DELETE FROM project_baseline_page WHERE id = $1", pageID)
	})

	store := &mockStorage{}
	originalStorage, originalSigner := testHandler.Storage, testHandler.CFSigner
	testHandler.Storage, testHandler.CFSigner = store, nil
	t.Cleanup(func() { testHandler.Storage, testHandler.CFSigner = originalStorage, originalSigner })

	body := []byte("<html><body>orphaned canvas</body></html>")
	url, err := store.Upload(context.Background(), "orphaned-canvas.html", body, "text/html", "orphan.html")
	if err != nil {
		t.Fatal(err)
	}
	// One row answers to the page alone; the other also carries a visible
	// issue, which must not rescue it once the page is gone.
	var attachments []string
	for _, issue := range []any{nil, f.publicIssue} {
		var attachmentID string
		if err := testPool.QueryRow(context.Background(), `
			INSERT INTO attachment (workspace_id, issue_id, baseline_page_id, uploader_type, uploader_id, filename, url, content_type, size_bytes)
			VALUES ($1, $2, $3, 'member', $4, 'orphan.html', $5, 'text/html', $6)
			RETURNING id::text
		`, testWorkspaceID, issue, pageID, testUserID, url, len(body)).Scan(&attachmentID); err != nil {
			t.Fatal(err)
		}
		attachments = append(attachments, attachmentID)
	}

	read := func(attachmentID, userID string) *testutil.Response {
		req, _ := newPreviewRequest(t, attachmentID, testWorkspaceID)
		req.Header.Set("X-User-ID", userID)
		return testutil.Call(t, testHandler.GetAttachmentContent, req)
	}
	// Guard the premise of the insider cases: no project is hidden from them,
	// so their 404 below can only come from the page check.
	req := newRequest("GET", "/", nil)
	req.Header.Set("X-User-ID", f.insider)
	if hidden, ok := testHandler.requestHiddenProjects(httptest.NewRecorder(), req, testWorkspaceID); !ok || !hidden.Empty() {
		t.Fatal("the insider must see every project for this test to exercise the page check")
	}

	for _, attachmentID := range attachments {
		read(attachmentID, f.insider).Want(http.StatusOK)
		read(attachmentID, f.outsider).Want(http.StatusNotFound)
	}

	if _, err := testPool.Exec(context.Background(), "DELETE FROM project_baseline_page WHERE id = $1", pageID); err != nil {
		t.Fatal(err)
	}
	for _, attachmentID := range attachments {
		read(attachmentID, f.insider).Want(http.StatusNotFound)
		read(attachmentID, f.outsider).Want(http.StatusNotFound)
	}
}

func TestBaselineAttachmentUploadRevalidatesPageUnderLock(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	page := f.create("session", "架构", "architecture", nil, nil, "## 架构\n")

	store := &recordingStorage{}
	originalStorage, originalSigner := testHandler.Storage, testHandler.CFSigner
	testHandler.Storage, testHandler.CFSigner = store, nil
	t.Cleanup(func() { testHandler.Storage, testHandler.CFSigner = originalStorage, originalSigner })
	t.Cleanup(func() {
		testPool.Exec(context.Background(), "DELETE FROM attachment WHERE baseline_page_id = $1", page.Page.ID)
	})

	// Hold the project lock exactly like DeleteProject does, delete the page,
	// then commit. The upload's first pre-check already saw the page, so only
	// the in-transaction revalidation can reject it.
	tx, err := testPool.Begin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	qtx := testHandler.Queries.WithTx(tx)
	if _, err := qtx.LabrastroLockEngineeringProject(context.Background(), db.LabrastroLockEngineeringProjectParams{
		WorkspaceID: parseUUID(testWorkspaceID), ID: parseUUID(f.project),
	}); err != nil {
		t.Fatal(err)
	}

	done := make(chan *testutil.Response, 1)
	go func() {
		done <- uploadBaselineAttachment(t, "architecture.html", []byte("<html></html>"), map[string]string{
			"baseline_page_id": page.Page.ID,
		})
	}()
	select {
	case res := <-done:
		t.Fatalf("upload did not wait for the project lock: %+v", res)
	case <-time.After(300 * time.Millisecond):
	}
	if _, err := tx.Exec(context.Background(), "DELETE FROM project_baseline_page WHERE id = $1", page.Page.ID); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case res := <-done:
		res.Want(http.StatusForbidden)
	case <-time.After(5 * time.Second):
		t.Fatal("upload did not finish after the page lock was released")
	}
	var count int
	if err := testPool.QueryRow(context.Background(), "SELECT count(*) FROM attachment WHERE baseline_page_id = $1", page.Page.ID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 || len(store.deleted) != 1 {
		t.Fatalf("rejected upload left rows=%d cleanup=%v", count, store.deleted)
	}
}

func TestDeleteProjectRemovesBaselineAttachmentObjects(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	page := f.create("session", "架构", "architecture", nil, nil, "## 架构\n")

	store := &recordingStorage{}
	originalStorage, originalSigner := testHandler.Storage, testHandler.CFSigner
	testHandler.Storage, testHandler.CFSigner = store, nil
	t.Cleanup(func() { testHandler.Storage, testHandler.CFSigner = originalStorage, originalSigner })

	uploadBaselineAttachment(t, "architecture.html", []byte("<html></html>"), map[string]string{
		"baseline_page_id": page.Page.ID,
	}).Want(200)
	if len(store.files) != 1 {
		t.Fatalf("seed storage = %v", store.files)
	}

	testutil.Call(t, testHandler.DeleteProject, f.request("admin", "DELETE", "", nil, nil)).Want(http.StatusNoContent)
	if len(store.deleted) != 1 {
		t.Fatalf("project delete cleanup = %v", store.deleted)
	}
	var count int
	if err := testPool.QueryRow(context.Background(), "SELECT count(*) FROM attachment WHERE baseline_page_id = $1", page.Page.ID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("project delete left %d attachment rows", count)
	}
}

// An agent uploads a page artifact only through a live task that is still
// bounded by a human principal; a refused upload leaves no row and no object.
func TestBaselineAttachmentUploadRefusesAgentWithoutAuthority(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	page := f.create("session", "架构", "architecture", nil, nil, "## 架构\n")
	store := &mockStorage{}
	originalStorage, originalSigner := testHandler.Storage, testHandler.CFSigner
	testHandler.Storage, testHandler.CFSigner = store, nil
	t.Cleanup(func() { testHandler.Storage, testHandler.CFSigner = originalStorage, originalSigner })
	for _, c := range []struct {
		name   string
		revoke func(t *testing.T, agent, task string)
	}{
		{"task without human principal", func(t *testing.T, _, task string) {
			dbfx.Exec(t, `UPDATE agent_task_queue SET originator_user_id = NULL, accountable_user_id = NULL, originator_source = NULL WHERE id = $1`, task)
		}},
		{"task cancelled", func(t *testing.T, _, task string) {
			dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled' WHERE id = $1`, task)
		}},
		{"agent archived", func(t *testing.T, agent, _ string) {
			dbfx.Exec(t, `UPDATE agent SET archived_at = now() WHERE id = $1`, agent)
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			agent := dbfx.Agent(t, "baseline-agent-"+uuid.NewString(), testRuntimeID, testutil.Cols{"owner_id": f.memberUser})
			task := dbfx.Task(t, agent, testutil.Cols{
				"runtime_id": testRuntimeID, "originator_user_id": f.adminUser, "accountable_user_id": f.adminUser, "originator_source": "member",
			})
			c.revoke(t, agent, task)
			uploadBaselineAttachmentWithHeaders(t, "architecture.html", []byte("<html></html>"), map[string]string{
				"baseline_page_id": page.Page.ID,
			}, map[string]string{
				"X-User-ID": f.adminUser, "X-Workspace-ID": testWorkspaceID, "X-Actor-Source": "task_token", "X-Agent-ID": agent, "X-Task-ID": task,
			}).Want(http.StatusForbidden)
			var count int
			if err := testPool.QueryRow(context.Background(), "SELECT count(*) FROM attachment WHERE baseline_page_id = $1", page.Page.ID).Scan(&count); err != nil {
				t.Fatal(err)
			}
			if count != 0 || len(store.files) != 0 {
				t.Fatalf("refused upload left rows=%d files=%v", count, store.files)
			}
		})
	}
}
