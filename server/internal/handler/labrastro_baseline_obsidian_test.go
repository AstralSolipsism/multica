package handler

import (
	"archive/zip"
	"bytes"
	"context"
	"image"
	"image/png"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type vaultReadStorage struct {
	*mockStorage
	beforeRead func()
}

func (s *vaultReadStorage) GetReader(ctx context.Context, key string) (io.ReadCloser, error) {
	if s.beforeRead != nil {
		s.beforeRead()
		s.beforeRead = nil
	}
	return s.mockStorage.GetReader(ctx, key)
}

func TestLabrastroBaselineVaultRoundTrip(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	store := useMockStorage(t)
	ctx := t.Context()

	brand := "Platform / Core"
	original := "---\ntags: [core]\naliases: [Original]\ncustom: {priority: 1}\n---\n# Platform\n\nRead [[guides|the guide]].\n\n图 ![[logo.png|Logo]]\n\n`![[logo.png]]`\n"
	canvasFence := "\n```html src=\"architecture.html\"\nArchitecture canvas\n```\n"
	original += canvasFence
	parent := f.create("session", brand, "platform", nil, nil, original)
	parentSlug := "platform"
	guide := f.create("session", "Guides", "guides", &parentSlug, nil, "Existing guide\n"+canvasFence)
	picture := []byte("fixture image bytes")
	dbfx.Cleanup(t, "DELETE FROM attachment WHERE baseline_page_id IN (SELECT id FROM project_baseline_page WHERE project_id=$1)", f.project)
	uploadBaselineAttachment(t, "logo.png", picture, map[string]string{
		"baseline_page_id": parent.Page.ID, "baseline_revision_id": parent.Revision.ID,
	}).Want(200)

	for _, page := range []baselineWikiWriteOut{parent, guide} {
		uploadBaselineAttachment(t, "architecture.html", []byte("<p>"+page.Page.Title+"</p>"), map[string]string{
			"baseline_page_id": page.Page.ID, "baseline_revision_id": page.Revision.ID,
		}).Want(200)
	}

	storage := testHandler.Storage
	testHandler.Storage = nil
	unavailable := testutil.Call(t, testHandler.LabrastroExportVault, f.request("session", "GET", "/baseline/export.zip", nil, nil)).Want(503).Map()
	testHandler.Storage = storage
	if unavailable["code"] != "storage_unavailable" {
		t.Fatal(unavailable)
	}

	archive := testutil.Call(t, testHandler.LabrastroExportVault, f.request("session", "GET", "/baseline/export.zip", nil, nil)).
		Want(200).Body.Bytes()
	entries, err := engineering.ReadVaultZIP(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		t.Fatal(err)
	}
	files := map[string][]byte{}
	for name, file := range entries {
		err := engineering.ReadVaultEntry(file, func(r io.Reader) error { var err error; files[name], err = io.ReadAll(r); return err })
		if err != nil {
			t.Fatal(err)
		}
		if strings.HasSuffix(name, ".md") && (bytes.Count(files[name], []byte("labrastro_")) != 1 || !bytes.Contains(files[name], []byte("labrastro_slug: "))) {
			t.Fatalf("unexpected Vault properties: %s", files[name])
		}
	}
	root := "Platform - Core.md"
	child := "Platform - Core/Guides.md"
	if _, ok := files[child]; !ok || !bytes.Equal(files["assets/logo.png"], picture) {
		t.Fatalf("wrong Vault layout: %v", files)
	}
	if string(files["assets/architecture.html"]) != "<p>Platform / Core</p>" ||
		string(files["assets/guides--architecture.html"]) != "<p>Guides</p>" {
		t.Fatal("Vault must keep both same-named canvases under distinct paths")
	}

	if text := string(files[root]); !strings.Contains(text, "aliases: [Original]") || !strings.Contains(text, "[[Platform - Core/Guides|the guide]]") || !strings.Contains(text, "图 ![[assets/logo.png|Logo]]") || !strings.Contains(text, "`![[logo.png]]`") {
		t.Fatalf("incorrect attachment rewrite: %s", text)
	}
	preview := callVaultImport(t, f, archive, true, http.StatusOK)
	if !preview.OK || preview.Summary.Unchanged != 2 || preview.Summary.Reuse != 3 {
		t.Fatalf("unchanged Vault preview = %+v", preview)
	}

	files["Core Architecture.md"] = append(files[root], []byte("\nRevised architecture.\n")...)
	delete(files, root)
	files["Core Architecture/Guides.md"] = files[child]
	delete(files, child)
	files["Core Architecture/Tutorials/Start.md"] = []byte("# Start\n\n![](../../assets/example.png)\n\n![[assets/sample.jpg | Photo]]\n\n```html src=\"../../assets/board.html\"\nDiagram\n```\n")
	var pngData bytes.Buffer
	if err := png.Encode(&pngData, image.NewRGBA(image.Rect(0, 0, 23, 17))); err != nil {
		t.Fatal(err)
	}
	files["assets/example.png"] = pngData.Bytes()
	files["assets/sample.jpg"] = append(testJPEG(t, 42, 29), make([]byte, thumbnailMinSourceBytes)...)
	files["assets/board.html"] = []byte("<p>Board</p>")

	edited := testVaultArchive(t, files)
	preview = callVaultImport(t, f, edited, true, 200)
	if !preview.OK || preview.Summary.Create != 2 || preview.Summary.Update != 1 || preview.Summary.Upload != 3 || preview.Summary.Reuse != 3 ||
		len(f.tree().Pages) != 2 || f.currentPage("platform").CurrentRevisionNumber != 1 {
		t.Fatalf("preview changed persisted state or was incomplete: %+v", preview)
	}
	result := callVaultImport(t, f, edited, false, 200)
	if !result.OK || result.Summary != preview.Summary {
		t.Fatalf("execution diverged from preview: %+v", result)
	}
	live := f.currentPage("platform")
	if live.ID != parent.Page.ID || live.Title != "Core Architecture" || live.CurrentRevisionNumber != 2 {
		t.Fatalf("existing page identity and revision = %+v", live)
	}
	old := f.readPage("platform", "?revision=1")
	if old.Content != original {
		t.Fatalf("historical Markdown changed: %q", old.Content)
	}
	latest := f.readPage("platform", "")
	if !strings.Contains(latest.Content, "Revised architecture.") || !strings.Contains(latest.Content, "custom: {priority: 1}") ||
		!strings.Contains(latest.Content, "[[guides|the guide]]") || strings.Contains(latest.Content, "labrastro_slug") || strings.Contains(latest.Content, "assets/logo.png") {
		t.Fatalf("stored Markdown = %q", latest.Content)
	}
	folder, start := f.currentPage("tutorials"), f.currentPage("start")
	if start.ParentID == nil || *start.ParentID != folder.ID {
		t.Fatalf("new note was not bound to its containing folder: %+v", start)
	}
	startBody := f.readPage("start", "").Content
	if !strings.Contains(startBody, "![[example.png]]") || !strings.Contains(startBody, "![[sample.jpg| Photo]]") || !strings.Contains(startBody, `src="board.html"`) {
		t.Fatalf("relative references were not normalized: %s", startBody)
	}
	attachments, err := testHandler.Queries.ListAttachmentsByBaselinePage(ctx, db.ListAttachmentsByBaselinePageParams{
		WorkspaceID: parseUUID(testWorkspaceID), BaselinePageID: parseUUID(start.ID),
	})
	if err != nil || len(attachments) != 3 {
		t.Fatalf("new page attachments = %+v, error = %v", attachments, err)
	}
	want := map[string][2]int32{"example.png": {23, 17}, "sample.jpg": {42, 29}, "board.html": {}}
	var thumbKey string
	for _, att := range attachments {
		if att.Filename == "sample.jpg" {
			thumbKey = store.KeyFromURL(att.Url) + ".thumb"
		}
		size, found := want[att.Filename]
		if !found || att.Width.Valid != (size[0] > 0) || att.Height.Valid != (size[1] > 0) || att.Width.Int32 != size[0] || att.Height.Int32 != size[1] {
			t.Fatalf("unexpected dimensions for %s: %v x %v", att.Filename, att.Width, att.Height)
		}
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, ok := readStoredThumbnail(ctx, store, thumbKey); ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("missing prewarmed JPEG thumbnail")
		}
		time.Sleep(10 * time.Millisecond)
	}
	// A concurrent edit during a reuse-only import must be possible and invalidate the plan.
	testHandler.Storage = &vaultReadStorage{store, func() {
		if _, err := testPool.Exec(ctx, "SELECT id FROM project WHERE id=$1 FOR UPDATE NOWAIT", f.project); err != nil {
			t.Fatalf("project locked during storage read: %v", err)
		}
		f.create("session", "Concurrent", "concurrent", nil, nil, "New note")
	}}
	callVaultImport(t, f, edited, false, http.StatusConflict)
	retry := callVaultImport(t, f, edited, false, 200)
	if retry.Summary.Unchanged != 4 || retry.Summary.Reuse != 6 {
		t.Fatalf("retry should be idempotent: %+v", retry)
	}
}

func TestLabrastroBaselineVaultRejectsConflictingIdentities(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	files := map[string][]byte{
		"Original.md": []byte("---\nlabrastro_slug: same\n---\nOriginal"),
		"Copy.md":     []byte("---\nlabrastro_slug: same\n---\nCopy"),
	}
	for _, dryRun := range []bool{true, false} {
		status := 422
		if dryRun {
			status = 200
		}
		result := callVaultImport(t, f, testVaultArchive(t, files), dryRun, status)
		if result.OK || len(result.Errors) != 1 || result.Errors[0].Code != "baseline_import_conflict" || len(f.tree().Pages) != 0 {
			t.Fatalf("conflicting Vault result = %+v", result)
		}
	}
}

func TestLabrastroBaselineVaultUnsafePathIsUnprocessableOnDryRun(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	files := map[string][]byte{"Handbook.md": []byte("# Handbook"), "../Outside.md": []byte("# Outside")}
	result := callVaultImport(t, f, testVaultArchive(t, files), true, http.StatusUnprocessableEntity)
	if result.OK || !result.DryRun || len(result.Errors) != 1 || result.Errors[0].Code != "baseline_import_unsafe_path" || len(f.tree().Pages) != 0 {
		t.Fatalf("unsafe Vault result = %+v", result)
	}
}

func callVaultImport(t *testing.T, f baselineWikiFixture, archive []byte, dryRun bool, status int) engineering.VaultImportResult {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	entry, err := writer.CreateFormFile("file", "fixture.zip")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := entry.Write(archive); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	endpoint := "/baseline/import"
	if dryRun {
		endpoint += "?dry_run=true"
	}
	req := f.request("session", "POST", endpoint, nil, nil)
	req.Body = io.NopCloser(&body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	var result engineering.VaultImportResult
	response := testutil.Call(t, testHandler.LabrastroImportVault, req).Want(status)
	if status == http.StatusConflict {
		if response.Map()["code"] != "baseline_changed" {
			t.Fatal(response.Text())
		}
	} else {
		response.JSON(&result)
	}
	return result
}

func testVaultArchive(t *testing.T, files map[string][]byte) []byte {
	t.Helper()
	var body bytes.Buffer
	writer := zip.NewWriter(&body)
	for name, data := range files {
		file, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := file.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return body.Bytes()
}

func TestVaultKeepsSiblingOrderAndDisambiguatedTitles(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("session", "Z/A", "first", nil, nil, "[[second]]")
	f.create("session", "Z:A", "second", nil, nil, "Existing")
	files := map[string][]byte{
		"Z-A.md":          []byte("---\nlabrastro_slug: first\n---\n[[Z-A (second)|second]]"),
		"Z-A (second).md": []byte("---\nlabrastro_slug: second\n---\nExisting"),
		"A.md":            []byte("New"),
	}
	result := callVaultImport(t, f, testVaultArchive(t, files), false, 200)
	if result.Summary.Unchanged != 2 || result.Summary.Create != 1 || f.currentPage("a").Position != 2 {
		t.Fatalf("unexpected order or revisions: %+v", result)
	}
}
