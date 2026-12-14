package engineering

import (
	"archive/zip"
	"cmp"
	"errors"
	"maps"
	"net/url"
	"path"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type VaultImportSummary struct {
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

type VaultImportChange struct {
	Action      string   `json:"action"`
	Path        string   `json:"vault_path"`
	Slug        string   `json:"slug"`
	Title       string   `json:"title"`
	Parent      *string  `json:"parent_slug"`
	Base        int32    `json:"base_revision_number,omitempty"`
	Next        int32    `json:"next_revision_number,omitempty"`
	Attachments []string `json:"attachments"`
}

type VaultImportResult struct {
	OK       bool                `json:"ok"`
	DryRun   bool                `json:"dry_run"`
	Summary  VaultImportSummary  `json:"summary"`
	Changes  []VaultImportChange `json:"changes"`
	Warnings []VaultIssue        `json:"warnings"`
	Errors   []VaultIssue        `json:"errors"`
}

type VaultEdit struct {
	Index         int
	Base          pgtype.UUID
	Kind, Content string
}

type VaultUpload struct {
	Params db.CreateAttachmentParams
	Page   int
	Name   string
	File   *zip.File
}

type VaultPlan struct {
	Original       VaultSnapshot
	Pages          WikiTree
	Edits          []VaultEdit
	Uploads        []VaultUpload
	UploadBytes    int64
	targets, stems map[string]string
}

func vaultRelativeAsset(assets VaultFiles, names map[string]string, notePath, target string) string {
	if unescaped, err := url.PathUnescape(target); err == nil {
		target = unescaped
	}
	if strings.ContainsAny(target, ":\\") || strings.HasPrefix(target, "/") {
		return ""
	}
	relative := path.Join(path.Dir(notePath), target)
	if assets[relative] != nil {
		return relative
	}
	if assets[target] != nil {
		return target
	}
	return names[target]
}

func (v VaultSnapshot) matchPages(notes []VaultNote) (*VaultPlan, error) {
	original := v.Pages
	plan := &VaultPlan{Original: v, Pages: slices.Clone(original), targets: map[string]string{}, stems: map[string]string{}}
	reserved := map[string]bool{}
	for _, note := range notes {
		reserved[note.Slug] = true
	}
	byPath := map[string]pgtype.UUID{}
	indexBySlug := func(slug string) int {
		return slices.IndexFunc(original, func(p db.ProjectBaselinePage) bool { return p.Slug == slug })
	}
	exportNames := map[string]string{}
	for _, note := range vaultExportNotes(original) {
		name := strings.TrimSuffix(note.filename, ".md")
		exportNames[note.page.Slug] = path.Base(name)
		plan.targets[name] = note.page.Slug
	}
	for _, note := range notes {
		parent := byPath[note.ParentPath]
		slug := note.Slug
		i := indexBySlug(slug)
		if i >= 0 && (note.Title == exportNames[slug] || note.Title == SanitizeObsidianName(original[i].Title, slug)) {
			note.Title = original[i].Title
		}
		if slug == "" {
			for j, page := range original {
				if page.ParentID != parent || page.ArchivedAt.Valid || reserved[page.Slug] || !strings.EqualFold(page.Title, note.Title) {
					continue
				}
				if i >= 0 {
					return nil, vaultProblem("baseline_import_conflict", note.Path, "Multiple existing pages match this title and directory")
				}
				i = j
			}
		}
		if i < 0 && slug == "" {
			slug = VaultSlug(note.Title)
			for !ValidSlug(slug) || reserved[slug] || indexBySlug(slug) >= 0 {
				slug = plan.Pages.GenerateSlug()
				if slug == "" {
					return nil, errors.New("baseline slug unavailable")
				}
			}
		}
		if i < 0 {
			id := pgtype.UUID{Bytes: uuid.New(), Valid: true}
			i = len(plan.Pages)
			plan.Pages = append(plan.Pages, db.ProjectBaselinePage{ID: id, Slug: slug})
		}
		page := &plan.Pages[i]
		if i < len(original) && page.ParentID != parent {
			for pos, j := range plan.Pages.SiblingsExcept(page.ParentID, i) {
				plan.Pages[j].Position = int32(pos)
			}
		}
		if i >= len(original) || page.ParentID != parent {
			page.Position = int32(len(plan.Pages.SiblingsExcept(parent, i)))
			page.ParentID = parent
		}
		page.Title, page.ArchivedAt = note.Title, pgtype.Timestamptz{}
		reserved[page.Slug] = true
		byPath[note.Path] = page.ID
		key := strings.TrimSuffix(strings.TrimSuffix(note.Path, path.Ext(note.Path)), "/")
		plan.targets[key] = page.Slug
		addVaultTarget(plan.stems, path.Base(key), page.Slug)
		plan.Edits = append(plan.Edits, VaultEdit{Index: i})
	}

	return plan, nil
}

func (v VaultSnapshot) PlanImport(notes []VaultNote, assets VaultFiles, open VaultOpener, out *VaultImportResult) (*VaultPlan, error) {
	plan, err := v.matchPages(notes)
	if err != nil {
		return nil, err
	}
	original := v.Pages
	assetNames := map[string]string{}
	used := map[string]bool{}

	for name := range assets {
		addVaultTarget(assetNames, path.Base(name), name)
	}
	for at, note := range notes {
		edit := &plan.Edits[at]
		i := edit.Index
		page := plan.Pages[i]
		bindings := map[string]string{}
		latest := v.Attachments[page.ID]
		originals := map[string]string{}
		for _, name := range slices.Sorted(maps.Keys(latest)) {
			plain, prefixed := vaultAssetStems(page.Slug, name)
			ext := path.Ext(name)
			originals["assets/"+plain+ext], originals["assets/"+prefixed+ext] = name, name
		}
		bind := func(target string) string {
			asset := vaultRelativeAsset(assets, assetNames, note.Path, target)
			if asset == "" {
				return ""
			}
			name := path.Base(asset)
			if !latest[name].ID.Valid {
				name = cmp.Or(originals[asset], name)
			}
			bindings[asset] = name
			used[asset] = true
			return name
		}
		content := RewriteVaultReferences(note.Content, func(raw string, embedded bool) string {
			target, display, _ := strings.Cut(raw, "|")
			target = strings.TrimSpace(target)
			if embedded && VaultAttachmentType(target) != "" {
				if name := bind(target); name != "" {
					return VaultLinkTarget(name, display)
				}
			}
			destination, section, _ := ParseWikiLinkRaw(raw)
			if destination == "" {
				return ""
			}
			destination = strings.TrimSuffix(destination, ".md")
			slug := cmp.Or(plan.targets[destination], plan.targets[path.Join(path.Dir(note.Path), destination)], plan.stems[path.Base(destination)])
			if slug == "" || slug == destination {
				return ""
			}
			if section != "" {
				slug += "#" + section
			}
			if display == slug {
				display = ""
			} else if display == "" {
				display = target
			}
			return VaultLinkTarget(slug, display)
		}, func(target, display string) string {
			return VaultEmbed(bind(target), display)
		}, bind)
		if len(content) > MaxWikiContentBytes {
			return nil, vaultProblem("baseline_import_invalid_content", note.Path, "Rewritten page exceeds the Markdown budget")
		}

		change := VaultImportChange{Path: note.Path, Slug: page.Slug, Title: page.Title, Attachments: []string{}}
		if page.ParentID.Valid {
			change.Parent = &plan.Pages[plan.Pages.IndexByID(page.ParentID)].Slug
		}
		if err := plan.bindAttachments(open, latest, i, bindings, assets, &change, &out.Summary); err != nil {
			return nil, err
		}
		edit.Content = content
		old := db.ProjectBaselinePage{}
		if i < len(original) {
			old = original[i]
		}
		change.Base, edit.Base = old.LastRevisionNumber, old.CurrentRevisionID
		body := v.Revisions[edit.Base].ContentMarkdown
		if EquivalentVaultContent(body, content) {
			edit.Content = body
		}
		switch {
		case i >= len(original):
			edit.Kind, change.Action = "create", "create"
			out.Summary.Create++
		case old.ArchivedAt.Valid:
			edit.Kind, change.Action = "restore", "restore"
			out.Summary.Restore++
		case edit.Content != body:
			edit.Kind = "content"
		case page.Title != old.Title:
			edit.Kind = "rename"
		// Import preserves relative sibling order. Compaction alone is not a move.
		case page.ParentID != old.ParentID:
			edit.Kind = "move"
		default:
			change.Action = "unchanged"
			out.Summary.Unchanged++
		}
		if change.Action == "" {
			change.Action = "update"
			out.Summary.Update++
		}
		if edit.Kind != "" {
			change.Next = change.Base + 1
		}
		out.Changes = append(out.Changes, change)
	}
	for _, name := range slices.Sorted(maps.Keys(assets)) {
		if !used[name] {
			out.Warnings = append(out.Warnings, VaultIssue{Code: "unreferenced_asset_skipped", Path: name, Message: "Unreferenced attachment skipped"})
		}
	}
	return plan, plan.validateBudget(&out.Summary)
}

func addVaultTarget(targets map[string]string, key, value string) {
	if _, exists := targets[key]; exists {
		value = ""
	}
	targets[key] = value
}

func (p *VaultPlan) validateBudget(summary *VaultImportSummary) error {
	counts := map[pgtype.UUID]int{}
	for _, page := range p.Pages {
		counts[page.ParentID]++
		if counts[page.ParentID] > MaxWikiSiblings {
			return vaultProblem("baseline_tree_too_large", page.Slug, "Too many pages under the same parent")
		}
		// Bound the parent walk before using the tree. External identity
		// metadata must never introduce a cycle into the persisted hierarchy.
		depth := 1
		for parent := page.ParentID; parent.Valid; depth++ {
			if depth >= MaxWikiDepth {
				return vaultProblem("baseline_tree_too_deep", page.Slug, "Page hierarchy is too deep or cyclic")
			}
			ancestor := p.Pages[p.Pages.IndexByID(parent)]
			if !page.ArchivedAt.Valid && ancestor.ArchivedAt.Valid {
				return vaultProblem("baseline_import_conflict", page.Slug, "An active page cannot have an archived ancestor")
			}
			parent = ancestor.ParentID
		}
		if page.ArchivedAt.Valid {
			continue
		}
		summary.TotalPages++
		summary.MaxDepth = max(summary.MaxDepth, depth)
		summary.TotalBytes += len(p.Original.Revisions[page.CurrentRevisionID].ContentMarkdown)
	}
	// Apply edits only after counting the entire active tree, including restores.
	for _, edit := range p.Edits {
		summary.TotalBytes += len(edit.Content) - len(p.Original.Revisions[edit.Base].ContentMarkdown)
	}
	if summary.TotalPages > MaxWikiPages || summary.TotalBytes > MaxWikiProjectContentBytes {
		return vaultProblem("baseline_too_large", "", "The resulting project exceeds its page or Markdown budget")
	}
	return nil
}

func (plan *VaultPlan) bindAttachments(open VaultOpener, latest map[string]db.Attachment, index int, bindings map[string]string, assets VaultFiles, change *VaultImportChange, summary *VaultImportSummary) error {
	names := map[string]bool{}
	for _, asset := range slices.Sorted(maps.Keys(bindings)) {
		name := bindings[asset]
		if names[name] {
			return vaultProblem("baseline_import_conflict", asset, "Two attachments on this page have the same filename")
		}
		names[name] = true
		reuse, err := open.matches(latest[name], assets[asset])
		if err != nil {
			return err
		}
		change.Attachments = append(change.Attachments, name)
		if reuse {
			summary.Reuse++
			continue
		}
		summary.Upload++
		plan.UploadBytes += int64(assets[asset].UncompressedSize64)
		if plan.UploadBytes > MaxVaultExpandedBytes || summary.Upload > MaxVaultEntries {
			return vaultProblem("baseline_import_too_large", asset, "Attachment bindings exceed the import budget")
		}
		plan.Uploads = append(plan.Uploads, VaultUpload{Page: index, Name: name, File: assets[asset]})
	}
	return nil
}

func (p *VaultPlan) Recheck(current VaultSnapshot) error {
	if len(current.Attachments) != len(p.Original.Attachments) || !slices.EqualFunc(current.Pages, p.Original.Pages, func(a, b db.ProjectBaselinePage) bool {
		return a.ID == b.ID && a.CurrentRevisionID == b.CurrentRevisionID &&
			a.ParentID == b.ParentID && a.Position == b.Position && a.ArchivedAt == b.ArchivedAt
	}) {
		return ErrVaultChanged
	}
	for id, expected := range p.Original.Attachments {
		if !maps.EqualFunc(expected, current.Attachments[id], func(a, b db.Attachment) bool { return a.ID == b.ID }) {
			return ErrVaultChanged
		}
	}
	return nil
}
