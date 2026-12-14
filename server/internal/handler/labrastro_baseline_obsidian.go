package handler

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/imagemetadata"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type vaultRequest struct {
	notes  []engineering.VaultNote
	source pgtype.UUID
	actor  baselineActor
	write  bool
}

func (h *Handler) vaultState(w http.ResponseWriter, r *http.Request, req vaultRequest, plan *engineering.VaultPlan) (*engineeringState, engineering.VaultSnapshot) {
	ctx := r.Context()
	var v engineering.VaultSnapshot
	s, ok := h.engineeringStateWithAccess(w, r, req.write, func(q *db.Queries, p db.Project) error {
		return lockBaselineAttachmentAccess(ctx, r, q, req.actor.attachmentParams(p.WorkspaceID), p.ID)
	})
	if !ok {
		return nil, v
	}
	failed := func(err error) (*engineeringState, engineering.VaultSnapshot) {
		s.fail(w, r, vaultHTTPError(err))
		return nil, v
	}
	if err := s.wikiRequireEnabled(); err != nil {
		return failed(err)
	}
	if err := s.wikiValidateSourceIssue(ctx, req.source); err != nil {
		return failed(err)
	}
	pages, err := s.q.LabrastroListBaselinePages(ctx, db.LabrastroListBaselinePagesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		return failed(err)
	}
	rows, err := s.q.ListBaselineVaultAttachments(ctx, db.ListBaselineVaultAttachmentsParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		return failed(err)
	}
	v = engineering.NewVaultSnapshot(pages, rows)
	if plan != nil {
		err = plan.Recheck(v)
	} else {
		v.Revisions, err = s.wikiCurrentRevisions(ctx, v.RevisionPages(req.notes))
	}
	if err != nil {
		return failed(err)
	}
	return s, v
}

func (a baselineActor) attachmentParams(workspace pgtype.UUID) db.CreateAttachmentParams {
	return db.CreateAttachmentParams{WorkspaceID: workspace, UploaderID: a.id, UploaderType: a.kind}
}

func (h *Handler) vaultOpener(ctx context.Context) engineering.VaultOpener {
	return func(a db.Attachment) (io.ReadCloser, error) {
		if h.Storage == nil {
			return nil, baselineError(503, "storage_unavailable")
		}
		return h.Storage.GetReader(ctx, h.Storage.KeyFromURL(a.Url))
	}
}

func vaultHTTPError(err error) error {
	if errors.Is(err, engineering.ErrVaultChanged) {
		return baselineError(409, "baseline_changed")
	}
	return err
}

func writeVaultError(w http.ResponseWriter, out *engineering.VaultImportResult, err error) {
	if issue, ok := errors.AsType[*engineering.VaultIssue](err); ok {
		out.Errors = append(out.Errors, *issue)
		status := 422
		if out.DryRun && issue.Code != "baseline_import_unsafe_path" {
			status = 200
		}
		writeJSON(w, status, out)
	} else if !writeStorageLimitReached(w, err, false) {
		writeEngineeringError(w, vaultHTTPError(err))
	}
}

func (h *Handler) LabrastroExportVault(w http.ResponseWriter, r *http.Request) {
	s, v := h.vaultState(w, r, vaultRequest{}, nil)
	if s == nil {
		return
	}
	file, err := os.CreateTemp("", "baseline-vault-*.zip")
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := v.WriteZIP(file, h.vaultOpener(r.Context())); err != nil {
		writeEngineeringError(w, vaultHTTPError(err))
		return
	}
	name := uuidToString(s.project.ID) + "-obsidian-vault.zip"
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, name, time.Time{}, file)
}

// DimensionsFromReader only seeks back within the decoded header for JPEG EXIF.
// Keep that prefix for replay without seeking the compressed ZIP stream.
type vaultImageHeader struct {
	io.Reader
	prefix bytes.Buffer
}

func (h *vaultImageHeader) Seek(offset int64, whence int) (int64, error) {
	replay := bytes.NewReader(h.prefix.Bytes())
	h.Reader = replay
	return replay.Seek(offset, whence)
}

func (h *Handler) LabrastroImportVault(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	actor, err := engineeringActor(r)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, engineering.MaxVaultZIPBytes+(64<<10))
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		writeErrorCode(w, 422, "baseline_import_invalid_upload", "Expected multipart ZIP upload up to 128 MiB")
		return
	}
	defer r.MultipartForm.RemoveAll()
	dryRun := cmp.Or(r.URL.Query().Get("dry_run"), r.PostFormValue("dry_run"))
	if dryRun != "" && dryRun != "true" && dryRun != "false" {
		writeErrorCode(w, 400, "invalid_request", "dry_run must be true or false")
		return
	}
	out := engineering.VaultImportResult{DryRun: dryRun == "true", Changes: []engineering.VaultImportChange{}, Warnings: []engineering.VaultIssue{}, Errors: []engineering.VaultIssue{}}
	summary := r.PostFormValue("change_summary")
	if !wikiChangeSummaryValid(&summary) {
		writeErrorCode(w, 422, "invalid_request", "change summary exceeds 500 characters")
		return
	}
	summary = wikiSummary(summary, "从 Obsidian Vault 导入")
	var source pgtype.UUID
	if value := r.PostFormValue("source_issue_id"); value != "" {
		var ok bool
		source, ok = wikiOptionalUUID(w, &value, "source_issue_id")
		if !ok {
			return
		}
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		writeErrorCode(w, 400, "invalid_request", "file is required")
		return
	}
	defer file.Close()
	files, err := engineering.ReadVaultZIP(file, header.Size)
	if err != nil {
		writeVaultError(w, &out, err)
		return
	}
	notes, assets, err := engineering.ParseVault(files)
	if err != nil {
		writeVaultError(w, &out, err)
		return
	}

	// Even a fully reused Vault can require storage reads to compare digests.
	req := vaultRequest{notes: notes, source: source, actor: actor, write: !out.DryRun && len(assets) == 0}
	s, v := h.vaultState(w, r, req, nil)
	if s == nil {
		return
	}
	if s.tx != nil {
		defer s.tx.Rollback(ctx)
	}
	plan, err := v.PlanImport(notes, assets, h.vaultOpener(ctx), &out)
	if err != nil {
		writeVaultError(w, &out, err)
		return
	}
	if out.DryRun {
		out.OK = true
		writeJSON(w, 200, out)
		return
	}
	var uploaded []string
	if len(plan.Uploads) > 0 {
		if h.Storage == nil {
			writeEngineeringError(w, baselineError(503, "storage_unavailable"))
			return
		}
		if err := h.storageQuota().Admit(ctx, s.project.WorkspaceID, plan.UploadBytes, service.StorageSourceUpload); err != nil {
			writeVaultError(w, &out, err)
			return
		}

		defer func() {
			if len(uploaded) > 0 {
				cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
				defer cancel()
				h.deleteS3Objects(cleanup, uploaded)
			}
		}()
		for i, upload := range plan.Uploads {
			params := actor.attachmentParams(s.project.WorkspaceID)
			id, err := uuid.NewV7()
			if err != nil {
				writeEngineeringError(w, err)
				return
			}
			params.ID = pgtype.UUID{Bytes: id, Valid: true}
			params.Filename, params.ContentType, params.SizeBytes = upload.Name, engineering.VaultAttachmentType(upload.Name), int64(upload.File.UncompressedSize64)
			key := "workspaces/" + uuidToString(params.WorkspaceID) + "/" + id.String() + path.Ext(upload.Name)
			err = engineering.ReadVaultEntry(upload.File, func(reader io.Reader) error {
				if strings.HasPrefix(params.ContentType, "image/") {
					var header vaultImageHeader
					header.Reader = io.TeeReader(reader, &header.prefix)
					if size, ok := imagemetadata.DimensionsFromReader(&header); ok {
						params.Width = pgtype.Int4{Int32: size.Width, Valid: true}
						params.Height = pgtype.Int4{Int32: size.Height, Valid: true}
					}
					reader = io.MultiReader(&header.prefix, reader)
				}
				link, err := h.uploadAttachmentStream(ctx, key, reader, params.SizeBytes, params.ContentType, params.Filename)
				if err == nil {
					params.Url = link
					uploaded = append(uploaded, link)
				}
				return err
			})
			if err != nil {
				writeVaultError(w, &out, err)
				return
			}
			plan.Uploads[i].Params = params
		}
	}
	if s.tx == nil {
		req.write = true
		s, _ = h.vaultState(w, r, req, plan)
		if s == nil {
			return
		}
		defer s.tx.Rollback(ctx)
	}
	revisions, err := h.applyVault(ctx, s, plan, req, summary)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	uploaded = nil
	if len(revisions) > 0 || len(plan.Uploads) > 0 {
		for i, revision := range revisions {
			h.compileWikiSummary(plan.Pages[i], revision)
		}
		page := plan.Pages[plan.Edits[0].Index]
		h.wikiChanged(s, actor, page, "tree", page.LastRevisionNumber)
	}
	out.OK = true
	writeJSON(w, 200, out)
}

func (h *Handler) applyVault(ctx context.Context, s *engineeringState, p *engineering.VaultPlan, req vaultRequest, summary string) (map[int]db.ProjectBaselineRevision, error) {
	for i := len(p.Original.Pages); i < len(p.Pages); i++ {
		page := &p.Pages[i]
		created, err := s.q.LabrastroCreateBaselinePage(ctx, db.LabrastroCreateBaselinePageParams{
			WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ParentID: page.ParentID,
			Slug: page.Slug, Title: page.Title, Position: page.Position, CurrentRevisionID: wikiZeroUUID(),
		})
		if err != nil {
			return nil, err
		}
		placeholder := page.ID
		*page = created
		for j := range p.Pages {
			if p.Pages[j].ParentID == placeholder {
				p.Pages[j].ParentID = created.ID
			}
		}
	}
	for i, old := range p.Original.Pages {
		page := p.Pages[i]
		if page.Title != old.Title {
			if err := s.q.LabrastroRenameBaselinePage(ctx, db.LabrastroRenameBaselinePageParams{
				WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: page.ID, Title: page.Title, Slug: page.Slug,
			}); err != nil {
				return nil, err
			}
		}
		if page.ParentID != old.ParentID || page.Position != old.Position || page.ArchivedAt != old.ArchivedAt {
			if err := s.q.LabrastroSetBaselinePage(ctx, db.LabrastroSetBaselinePageParams{
				WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ID: page.ID,
				ParentID: page.ParentID, Position: page.Position, ArchivedAt: page.ArchivedAt,
			}); err != nil {
				return nil, err
			}
		}
	}
	revisions := map[int]db.ProjectBaselineRevision{}
	for _, edit := range p.Edits {
		if edit.Kind == "" {
			continue
		}
		page := &p.Pages[edit.Index]

		revision, err := s.wikiAppendRevision(ctx, page, edit.Kind, edit.Content, summary, edit.Base, pgtype.UUID{}, req.source, req.actor)
		if err != nil {
			return nil, err
		}
		revisions[edit.Index] = revision
	}

	var images []db.Attachment
	for _, upload := range p.Uploads {
		params := upload.Params
		page := p.Pages[upload.Page]
		params.BaselinePageID, params.BaselineRevisionID = page.ID, page.CurrentRevisionID
		att, err := s.q.CreateAttachment(ctx, params)
		if err != nil {
			return nil, err
		}
		if strings.HasPrefix(params.ContentType, "image/") {
			images = append(images, att.Attachment())
		}
	}
	if err := s.tx.Commit(ctx); err != nil {
		return nil, err
	}
	for _, image := range images {
		h.prewarmAttachmentThumbnail(image)
	}
	return revisions, nil
}
