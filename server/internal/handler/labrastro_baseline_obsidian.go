package handler

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"maps"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (s *engineeringState) vaultPages(ctx context.Context) (engineering.WikiTree, error) {
	return s.q.LabrastroListBaselinePages(ctx, db.LabrastroListBaselinePagesParams{
		WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID,
	})
}

func (s *engineeringState) vaultAttachments(ctx context.Context, pageID pgtype.UUID) (map[string]db.Attachment, error) {
	rows, err := s.q.ListAttachmentsByBaselinePage(ctx, db.ListAttachmentsByBaselinePageParams{
		WorkspaceID: s.project.WorkspaceID, BaselinePageID: pageID,
	})
	latest := map[string]db.Attachment{}
	for _, attachment := range rows {
		if engineering.VaultAttachmentType(attachment.Filename) != "" {
			latest[attachment.Filename] = attachment
		}
	}
	return latest, err
}

type vaultExportNote struct {
	page     db.ProjectBaselinePage
	filename string
	assets   map[string]string // attachment name -> archive path
}

func (h *Handler) LabrastroExportVault(w http.ResponseWriter, r *http.Request) {
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	if err := s.wikiRequireEnabled(); err != nil {
		writeEngineeringError(w, err)
		return
	}

	ctx := r.Context()
	pages, err := s.vaultPages(ctx)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	pages = slices.DeleteFunc(pages, func(page db.ProjectBaselinePage) bool { return page.ArchivedAt.Valid })
	revisions, err := s.wikiCurrentRevisions(ctx, pages)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}

	file, err := os.CreateTemp("", "baseline-vault-*.zip")
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := h.writeVaultArchive(ctx, s, file, pages, revisions); err != nil {
		writeEngineeringError(w, err)
		return
	}
	info, err := file.Stat()
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if info.Size() > engineering.MaxVaultZIPBytes {
		writeEngineeringError(w, baselineError(422, "baseline_too_large"))
		return
	}
	name := uuidToString(s.project.ID) + "-obsidian-vault.zip"
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, name, time.Time{}, file)
}

func vaultExportNotes(pages engineering.WikiTree) []vaultExportNote {
	notes := []vaultExportNote{}
	var walk func(pgtype.UUID, string)
	walk = func(parent pgtype.UUID, dir string) {
		used := map[string]bool{"index": dir != "", "assets": dir == ""}
		for _, i := range pages.Siblings(parent) {
			page := pages[i]
			if page.ArchivedAt.Valid {
				continue
			}
			stem := engineering.VaultUniqueName(used, engineering.SanitizeObsidianName(page.Title, page.Slug), page.Slug, "")
			notes = append(notes, vaultExportNote{page, path.Join(dir, stem+".md"), map[string]string{}})
			walk(page.ID, path.Join(dir, stem))
		}
	}
	walk(pgtype.UUID{}, "")
	return notes
}

func vaultAssetStems(slug, name string) (plain, prefixed string) {
	plain = engineering.SanitizeObsidianName(strings.TrimSuffix(name, path.Ext(name)), slug)
	return plain, engineering.SanitizeObsidianName(slug+"--"+plain, slug)
}

func (h *Handler) writeVaultArchive(ctx context.Context, s *engineeringState, output io.Writer, pages engineering.WikiTree, revisions map[pgtype.UUID]db.ProjectBaselineRevision) error {
	z := zip.NewWriter(output)
	notes := vaultExportNotes(pages)
	assetNames := map[string]bool{}
	globalNames, assetURLs := map[string]string{}, map[string]string{}
	remaining := int64(engineering.MaxVaultExpandedBytes)
	entries := len(notes)
	for _, note := range notes {
		attachments, err := s.vaultAttachments(ctx, note.page.ID)
		if err != nil {
			return err
		}
		for _, name := range slices.Sorted(maps.Keys(attachments)) {
			att := attachments[name]
			ext := path.Ext(name)
			stem, prefixed := vaultAssetStems(note.page.Slug, name)
			if assetNames[strings.ToLower(stem+ext)] {
				stem = prefixed
			}
			asset := path.Join("assets", engineering.VaultUniqueName(assetNames, stem, note.page.Slug, ext))
			note.assets[name] = asset
			if _, exists := globalNames[name]; !exists {
				globalNames[name] = asset
			}
			assetURLs[att.Url] = asset
			assetURLs["/api/attachments/"+uuidToString(att.ID)+"/download"] = asset
			entries++
			if entries > engineering.MaxVaultEntries {
				return baselineError(422, "baseline_too_large")
			}
			if att.SizeBytes > min(remaining, int64(engineering.MaxVaultAttachmentBytes)) || h.Storage == nil {
				return baselineError(422, "baseline_too_large")
			}
			key := h.Storage.KeyFromURL(att.Url)
			reader, err := h.Storage.GetReader(ctx, key)
			if err != nil {
				return err
			}
			entry, err := z.Create(asset)
			if err == nil {
				var n int64
				n, err = io.Copy(entry, io.LimitReader(reader, att.SizeBytes+1))
				if err == nil && n != att.SizeBytes {
					err = fmt.Errorf("unexpected size for attachment %s", uuidToString(att.ID))
				}
				remaining -= n
			}
			reader.Close()
			if err != nil {
				return err
			}
		}
	}
	paths := make(map[string]string, len(notes))
	wikiPages := make([]engineering.WikiPageContent, 0, len(notes))
	for _, note := range notes {
		revision, exists := revisions[note.page.CurrentRevisionID]
		if !exists {
			return baselineError(409, "baseline_changed")
		}
		paths[note.page.Slug] = strings.TrimSuffix(note.filename, ".md")
		wikiPages = append(wikiPages, engineering.WikiPageContent{
			Slug: note.page.Slug, Title: note.page.Title, Content: revision.ContentMarkdown,
		})
	}
	index := engineering.NewWikiIndex(wikiPages)
	for i, note := range notes {

		content := engineering.RewriteVaultReferences(wikiPages[i].Content, func(raw string, embedded bool) string {
			target, display, _ := strings.Cut(raw, "|")
			name := strings.TrimPrefix(strings.TrimSpace(target), "assets/")
			if embedded && engineering.VaultAttachmentType(name) != "" {
				asset := note.assets[name]
				if asset == "" {
					asset = globalNames[name]
				}
				if asset != "" {
					return engineering.VaultLinkTarget(asset, display)
				}
			}
			link := index.ResolveWikiLink(i, raw)
			resolved := paths[link.TargetSlug]
			if resolved == "" || link.Target == "" || link.Target == resolved {
				return ""
			}
			if link.Section != "" {
				resolved += "#" + link.Section
			}
			return engineering.VaultLinkTarget(resolved, link.Display)
		}, func(target, display string) string {
			asset := assetURLs[target]
			if asset == "" {
				if parsed, err := url.Parse(target); err == nil {
					asset = assetURLs[parsed.Path]
				}
			}
			if asset == "" {
				return ""
			}
			return engineering.VaultEmbed(asset, display)
		}, func(target string) string { return note.assets[target] })
		content, err := engineering.EncodeVaultNote(content, note.page.Slug)
		if err != nil {
			return err
		}
		remaining -= int64(len(content))
		if remaining < 0 || len(content) > engineering.MaxVaultNoteBytes {
			return baselineError(422, "baseline_too_large")
		}
		entry, err := z.Create(note.filename)
		if err != nil {
			return err
		}
		if _, err := io.WriteString(entry, content); err != nil {
			return err
		}
	}
	return z.Close()
}

type vaultImportSummary struct {
	Create     int `json:"create_count"`
	Update     int `json:"update_count"`
	Restore    int `json:"restore_count"`
	Unchanged  int `json:"unchanged_count"`
	Upload     int `json:"attachment_upload_count"`
	Reuse      int `json:"attachment_reuse_count"`
	TotalPages int `json:"total_active_pages_after"`
	MaxDepth   int `json:"max_depth_after"`
	TotalBytes int `json:"total_markdown_bytes_after"`
}

type vaultImportChange struct {
	Action      string   `json:"action"`
	Path        string   `json:"vault_path"`
	Slug        string   `json:"slug"`
	Title       string   `json:"title"`
	Parent      *string  `json:"parent_slug"`
	Base        int32    `json:"base_revision_number,omitempty"`
	Next        int32    `json:"next_revision_number,omitempty"`
	Attachments []string `json:"attachments"`
}

type vaultImportResult struct {
	OK       bool                       `json:"ok"`
	DryRun   bool                       `json:"dry_run"`
	Summary  vaultImportSummary         `json:"summary"`
	Changes  []vaultImportChange        `json:"changes"`
	Warnings []engineering.VaultProblem `json:"warnings"`
	Errors   []engineering.VaultProblem `json:"errors"`
}

func (out *vaultImportResult) writeError(w http.ResponseWriter, err error) {
	var problem *engineering.VaultProblem
	if errors.As(err, &problem) {
		out.Errors = append(out.Errors, *problem)
		status := http.StatusUnprocessableEntity
		if out.DryRun && problem.Code != "baseline_import_unsafe_path" {
			status = http.StatusOK
		}
		writeJSON(w, status, out)
		return
	}
	writeEngineeringError(w, err)
}

func (h *Handler) LabrastroImportVault(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	actor, err := engineeringActor(r)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	s, ok := h.engineeringState(w, r, false)
	if !ok {
		return
	}
	if err := s.wikiRequireEnabled(); err != nil {
		writeEngineeringError(w, err)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, engineering.MaxVaultZIPBytes+(64<<10))
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		writeErrorCode(w, 422, "baseline_import_invalid_upload", "Expected multipart ZIP upload up to 128 MiB")
		return
	}
	defer r.MultipartForm.RemoveAll()
	dryRun := r.URL.Query().Get("dry_run")
	if dryRun == "" {
		dryRun = r.PostFormValue("dry_run")
	}
	if dryRun != "" && dryRun != "true" && dryRun != "false" {
		writeErrorCode(w, 400, "invalid_request", "dry_run must be true or false")
		return
	}
	out := vaultImportResult{DryRun: dryRun == "true", Changes: []vaultImportChange{}, Warnings: []engineering.VaultProblem{}, Errors: []engineering.VaultProblem{}}
	summary := r.PostFormValue("change_summary")
	if !wikiChangeSummaryValid(&summary) {
		writeErrorCode(w, 422, "invalid_request", "change summary exceeds 500 characters")
		return
	}
	summary = wikiSummary(summary, "从 Obsidian Vault 导入")
	var source pgtype.UUID
	if value := r.PostFormValue("source_issue_id"); value != "" {
		source, ok = wikiOptionalUUID(w, &value, "source_issue_id")
		if !ok {
			return
		}
	}
	if err := s.wikiValidateSourceIssue(ctx, source); err != nil {
		writeEngineeringError(w, err)
		return
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		writeErrorCode(w, 400, "invalid_request", "file is required")
		return
	}
	defer file.Close()
	files, err := engineering.ReadVaultZIP(file, header.Size)
	if err != nil {
		out.writeError(w, err)
		return
	}
	notes, assets, err := engineering.ParseVault(files)
	if err != nil {
		out.writeError(w, err)
		return
	}
	plan, err := h.planVaultImport(ctx, s, notes, assets, &out)
	if err != nil {
		out.writeError(w, err)
		return
	}
	if out.DryRun {
		out.OK = true
		writeJSON(w, 200, out)
		return
	}

	params := db.CreateAttachmentParams{WorkspaceID: s.project.WorkspaceID, UploaderID: actor.id, UploaderType: actor.kind}
	var uploaded []string
	committed := false
	defer func() {
		if !committed && len(uploaded) != 0 {
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
			defer cancel()
			h.deleteS3Objects(cleanupCtx, uploaded)
		}
	}()
	if plan.uploadBytes > 0 {
		if err := h.storageQuota().Admit(ctx, s.project.WorkspaceID, plan.uploadBytes, service.StorageSourceUpload); err != nil {
			if !writeStorageLimitReached(w, err, false) {
				writeEngineeringError(w, err)
			}
			return
		}
	}
	for i := range plan.attachments {
		attachment := &plan.attachments[i]
		if attachment.reuse {
			continue
		}
		if h.Storage == nil {
			writeErrorCode(w, 503, "storage_unavailable", "Attachment storage is unavailable")
			return
		}
		id, err := uuid.NewV7()
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		attachment.params = params
		attachment.params.ID = pgtype.UUID{Bytes: id, Valid: true}
		attachment.params.Filename = attachment.name
		attachment.params.ContentType = engineering.VaultAttachmentType(attachment.name)
		attachment.params.SizeBytes = int64(assets[attachment.asset].UncompressedSize64)
		key := "workspaces/" + uuidToString(params.WorkspaceID) + "/" + id.String() + path.Ext(attachment.name)
		err = engineering.ReadVaultEntry(assets[attachment.asset], func(reader io.Reader) error {
			link, err := h.uploadAttachmentStream(ctx, key, reader, attachment.params.SizeBytes, attachment.params.ContentType, attachment.name)
			if err == nil {
				attachment.params.Url = link
				uploaded = append(uploaded, link)
			}
			return err
		})
		if err != nil {
			out.writeError(w, err)
			return
		}
	}
	s, ok = h.engineeringStateWithAccess(w, r, true, func(q *db.Queries, project db.Project) error {
		return lockBaselineAttachmentAccess(ctx, r, q, params, project.ID)
	})
	if !ok {
		return
	}
	defer s.tx.Rollback(ctx)
	if err := s.wikiRequireEnabled(); err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err := s.wikiValidateSourceIssue(ctx, source); err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err := plan.recheck(ctx, s); err != nil {
		writeEngineeringError(w, err)
		return
	}
	revisions, err := plan.apply(ctx, s, actor, source, summary)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if err := s.tx.Commit(ctx); err != nil {
		writeEngineeringError(w, err)
		return
	}
	committed = true
	if len(revisions) > 0 || len(uploaded) > 0 {
		for i, revision := range revisions {
			h.compileWikiSummary(plan.pages[i], revision)
		}
		page := plan.pages[plan.indices[0]]
		h.wikiChanged(s, actor, page, "tree", page.LastRevisionNumber)
	}
	out.OK = true
	writeJSON(w, 200, out)
}

func vaultIssue(code, name, message string) error {
	return &engineering.VaultProblem{Code: code, Path: name, Message: message}
}

func vaultRelativeAsset(assets engineering.VaultFiles, names map[string]string, notePath, target string) string {
	if unescaped, err := url.PathUnescape(target); err == nil {
		target = unescaped
	}
	if strings.ContainsAny(target, ":\\") || strings.HasPrefix(target, "/") {
		return ""
	}
	relative := path.Join(path.Dir(notePath), target)
	if _, exists := assets[relative]; exists {
		return relative
	}
	if _, exists := assets[target]; exists {
		return target
	}
	return names[target]
}

func (h *Handler) vaultAssetMatches(ctx context.Context, old db.Attachment, file *zip.File) (bool, error) {
	if !old.ID.Valid || old.SizeBytes != int64(file.UncompressedSize64) {
		return false, nil
	}
	if h.Storage == nil {
		return false, errors.New("attachment storage is unavailable")
	}
	reader, err := h.Storage.GetReader(ctx, h.Storage.KeyFromURL(old.Url))
	if err != nil {
		return false, err
	}
	defer reader.Close()
	digest := sha256.New()
	if _, err := io.Copy(digest, io.LimitReader(reader, old.SizeBytes+1)); err != nil {
		return false, err
	}
	sum := digest.Sum(nil)
	digest.Reset()
	err = engineering.ReadVaultEntry(file, func(r io.Reader) error { _, err := io.Copy(digest, r); return err })
	return bytes.Equal(digest.Sum(nil), sum), err
}
