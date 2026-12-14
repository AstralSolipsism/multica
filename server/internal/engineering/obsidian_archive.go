package engineering

import (
	"archive/zip"
	"bytes"
	"cmp"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/url"
	"path"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

var ErrVaultChanged = errors.New("baseline changed")

type VaultOpener func(db.Attachment) (io.ReadCloser, error)

type VaultSnapshot struct {
	Pages       WikiTree
	Revisions   map[pgtype.UUID]db.ProjectBaselineRevision
	Attachments map[pgtype.UUID]map[string]db.Attachment
}

func NewVaultSnapshot(pages WikiTree, rows []db.Attachment) VaultSnapshot {
	latest := map[pgtype.UUID]map[string]db.Attachment{}
	for _, a := range rows {
		if VaultAttachmentType(a.Filename) == "" {
			continue
		}
		if latest[a.BaselinePageID] == nil {
			latest[a.BaselinePageID] = map[string]db.Attachment{}
		}
		latest[a.BaselinePageID][a.Filename] = a
	}
	return VaultSnapshot{Pages: pages, Attachments: latest}
}

// Only active pages and explicit restores need their Markdown loaded.
func (v VaultSnapshot) RevisionPages(notes []VaultNote) WikiTree {
	restore := map[string]bool{}
	for _, note := range notes {
		restore[note.Slug] = true
	}
	return slices.DeleteFunc(slices.Clone(v.Pages), func(p db.ProjectBaselinePage) bool { return p.ArchivedAt.Valid && !restore[p.Slug] })
}

func (open VaultOpener) matches(old db.Attachment, file *zip.File) (bool, error) {
	if !old.ID.Valid || old.SizeBytes != int64(file.UncompressedSize64) {
		return false, nil
	}
	reader, err := open(old)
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
	err = ReadVaultEntry(file, func(r io.Reader) error { _, err := io.Copy(digest, r); return err })
	return bytes.Equal(digest.Sum(nil), sum), err
}

type vaultExportNote struct {
	page     db.ProjectBaselinePage
	filename string
	assets   map[string]string // attachment name -> archive path
}

func vaultExportNotes(pages WikiTree) []vaultExportNote {
	notes := []vaultExportNote{}
	var walk func(pgtype.UUID, string)
	walk = func(parent pgtype.UUID, dir string) {
		used := map[string]bool{"index": dir != "", "assets": dir == ""}
		for _, i := range pages.Siblings(parent) {
			page := pages[i]
			if page.ArchivedAt.Valid {
				continue
			}
			stem := VaultUniqueName(used, SanitizeObsidianName(page.Title, page.Slug), page.Slug, "")
			notes = append(notes, vaultExportNote{page, path.Join(dir, stem+".md"), map[string]string{}})
			walk(page.ID, path.Join(dir, stem))
		}
	}
	walk(pgtype.UUID{}, "")
	return notes
}

func vaultAssetStems(slug, name string) (plain, prefixed string) {
	plain = SanitizeObsidianName(strings.TrimSuffix(name, path.Ext(name)), slug)
	return plain, SanitizeObsidianName(slug+"--"+plain, slug)
}

// WriteVaultFile bounds both directory packing and stored attachment exports.
func WriteVaultFile(z *zip.Writer, name string, reader io.Reader, size int64) error {
	entry, err := z.Create(name)
	if err != nil {
		return err
	}
	n, err := io.Copy(entry, io.LimitReader(reader, size+1))
	if err == nil && n != size {
		return fmt.Errorf("Vault file %q changed size", name)
	}
	return err
}

func (v VaultSnapshot) WriteZIP(output io.WriteSeeker, open VaultOpener) error {
	z := zip.NewWriter(output)
	notes := vaultExportNotes(v.Pages)
	assetNames := map[string]bool{}
	globalNames, assetURLs := map[string]string{}, map[string]string{}
	remaining := int64(MaxVaultExpandedBytes)
	entries := len(notes)
	paths := map[string]string{}
	wikiPages := make([]WikiPageContent, 0, len(notes))
	for _, note := range notes {
		revision, exists := v.Revisions[note.page.CurrentRevisionID]
		if !exists {
			return ErrVaultChanged
		}
		paths[note.page.Slug] = strings.TrimSuffix(note.filename, ".md")
		wikiPages = append(wikiPages, WikiPageContent{
			Slug: note.page.Slug, Title: note.page.Title, Content: revision.ContentMarkdown,
		})
		attachments := v.Attachments[note.page.ID]
		for _, name := range slices.Sorted(maps.Keys(attachments)) {
			att := attachments[name]
			ext := path.Ext(name)
			stem, prefixed := vaultAssetStems(note.page.Slug, name)
			if assetNames[strings.ToLower(stem+ext)] {
				stem = prefixed
			}
			asset := path.Join("assets", VaultUniqueName(assetNames, stem, note.page.Slug, ext))
			note.assets[name] = asset
			globalNames[name] = cmp.Or(globalNames[name], asset)
			assetURLs[att.Url] = asset
			assetURLs["/api/attachments/"+util.UUIDToString(att.ID)+"/download"] = asset
			entries++
			if entries > MaxVaultEntries || att.SizeBytes > min(remaining, int64(MaxVaultAttachmentBytes)) {
				return &Error{"baseline_too_large"}
			}
			reader, err := open(att)
			if err != nil {
				return err
			}
			err = WriteVaultFile(z, asset, reader, att.SizeBytes)
			remaining -= att.SizeBytes
			reader.Close()
			if err != nil {
				return err
			}
		}
	}

	index := NewWikiIndex(wikiPages)
	for i, note := range notes {
		content := RewriteVaultReferences(wikiPages[i].Content, func(raw string, embedded bool) string {
			target, display, _ := strings.Cut(raw, "|")
			name := strings.TrimPrefix(strings.TrimSpace(target), "assets/")
			if embedded && VaultAttachmentType(name) != "" {
				asset := cmp.Or(note.assets[name], globalNames[name])
				if asset != "" {
					return VaultLinkTarget(asset, display)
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
			return VaultLinkTarget(resolved, link.Display)
		}, func(target, display string) string {
			asset := assetURLs[target]
			if parsed, err := url.Parse(target); asset == "" && err == nil {
				asset = assetURLs[parsed.Path]
			}
			return VaultEmbed(asset, display)
		}, func(target string) string { return note.assets[target] })
		content, err := EncodeVaultNote(content, note.page.Slug)
		if err != nil {
			return err
		}
		remaining -= int64(len(content))
		if remaining < 0 || len(content) > MaxVaultNoteBytes {
			return &Error{"baseline_too_large"}
		}
		if err := WriteVaultFile(z, note.filename, strings.NewReader(content), int64(len(content))); err != nil {
			return err
		}
	}
	if err := z.Close(); err != nil {
		return err
	}
	size, err := output.Seek(0, io.SeekCurrent)
	if size > MaxVaultZIPBytes {
		return &Error{"baseline_too_large"}
	}
	return err
}
