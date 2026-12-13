package handler

import (
	"context"
	"maps"
	"path"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type vaultPlannedAttachment struct {
	page        int
	asset, name string
	reuse       bool
	params      db.CreateAttachmentParams
}

type vaultImportPlan struct {
	original      engineering.WikiTree
	pages         engineering.WikiTree
	indices       []int
	kinds         map[int]string
	bodies        map[int]string
	attachments   []vaultPlannedAttachment
	attachmentIDs map[pgtype.UUID]map[string]pgtype.UUID
	uploadBytes   int64
}

func (h *Handler) planVaultImport(ctx context.Context, s *engineeringState, notes []engineering.VaultNote, assets map[string][]byte, out *vaultImportResult) (*vaultImportPlan, error) {
	original, err := s.vaultPages(ctx)
	if err != nil {
		return nil, err
	}
	plan := &vaultImportPlan{
		original: original, pages: slices.Clone(original),
		kinds: map[int]string{}, bodies: map[int]string{},
		attachmentIDs: map[pgtype.UUID]map[string]pgtype.UUID{},
	}
	slugs := map[string]int{}
	reserved := map[string]bool{}
	for i, page := range original {
		slugs[page.Slug] = i
	}
	for _, note := range notes {
		if note.Slug != "" {
			reserved[note.Slug] = true
		}
	}
	byPath := map[string]pgtype.UUID{}
	assigned := map[int]bool{}
	groups := map[pgtype.UUID][]int{}
	positions := map[int]*int32{}
	for _, note := range notes {
		parent := byPath[note.ParentPath]
		i := -1
		slug := note.Slug
		if slug != "" {
			if match, exists := slugs[slug]; exists {
				i = match
			}
		} else {
			for j, page := range original {
				if page.ParentID != parent || page.ArchivedAt.Valid || assigned[j] || reserved[page.Slug] || !strings.EqualFold(page.Title, note.Title) {
					continue
				}
				if i >= 0 {
					return nil, vaultIssue("baseline_import_conflict", note.Path, "Multiple existing pages match this title and directory")
				}
				i = j
			}
		}
		if i < 0 {
			if slug == "" {
				slug = engineering.VaultSlug(note.Title)
				for vaultSlugTaken(slugs, slug) || reserved[slug] || !engineering.ValidSlug(slug) {
					slug = plan.pages.GenerateSlug()
					if slug == "" {
						return nil, baselineError(500, "baseline_slug_unavailable")
					}
				}
			}
			id := pgtype.UUID{Bytes: uuid.New(), Valid: true}
			i = len(plan.pages)
			plan.pages = append(plan.pages, db.ProjectBaselinePage{ID: id, Slug: slug, WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
			slugs[slug] = i
		}
		page := &plan.pages[i]
		page.ParentID, page.Title, page.ArchivedAt = parent, note.Title, pgtype.Timestamptz{}
		assigned[i] = true
		byPath[note.Path] = page.ID
		groups[parent] = append(groups[parent], i)
		positions[i] = note.Position
		plan.indices = append(plan.indices, i)
	}
	plan.orderPages(groups, positions)
	currentPages := make([]db.ProjectBaselinePage, 0, engineering.MaxWikiPages)
	for i, page := range original {
		if !page.ArchivedAt.Valid || assigned[i] {
			currentPages = append(currentPages, page)
		}
	}
	revisions, err := s.wikiCurrentRevisions(ctx, currentPages)
	if err != nil {
		return nil, err
	}

	assetNames := map[string]string{}
	used := map[string]bool{}
	originalNames := map[string]string{}
	for name := range assets {
		base := path.Base(name)
		if _, exists := assetNames[base]; exists {
			assetNames[base] = ""
		} else {
			assetNames[base] = name
		}
	}
	for _, note := range notes {
		for asset, filename := range note.Assets {
			originalNames[asset] = filename
		}
	}
	noteTargets := map[string]string{}
	stems := map[string]string{}
	for i, note := range notes {
		key := strings.TrimSuffix(note.Path, path.Ext(note.Path))
		if strings.HasSuffix(note.Path, "/") {
			key = strings.TrimSuffix(note.Path, "/")
		}
		slug := plan.pages[plan.indices[i]].Slug
		noteTargets[key] = slug
		stem := path.Base(key)
		if _, exists := stems[stem]; exists {
			stems[stem] = ""
		} else {
			stems[stem] = slug
		}
	}
	for at, note := range notes {
		i := plan.indices[at]
		page := plan.pages[i]
		bindings := map[string]string{}
		localNames := map[string]bool{}
		for asset, name := range note.Assets {
			if _, exists := assets[asset]; exists {
				bindings[asset] = name
				localNames[name] = true
				used[asset] = true
			} else {
				out.Warnings = append(out.Warnings, engineering.VaultProblem{Code: "missing_asset", Path: asset, Message: "An attachment listed in page metadata is missing"})
			}
		}
		bind := func(target string) string {
			// Exported fences retain the page-local filename even when the
			// archive entry is renamed to avoid a cross-page collision.
			if localNames[target] {
				return target
			}
			asset := vaultRelativeAsset(assets, assetNames, note.Path, target)
			if asset == "" {
				return ""
			}
			name := bindings[asset]
			if name == "" {
				name = originalNames[asset]
				if name == "" {
					name = path.Base(asset)
				}
				bindings[asset] = name
			}
			used[asset] = true
			return name
		}
		content := engineering.RewriteVaultReferences(note.Content, func(raw string, embedded bool) string {
			if original := note.Links[raw]; original != "" {
				return original
			}
			target, display, _ := strings.Cut(raw, "|")
			if embedded && engineering.VaultAttachmentType(target) != "" {
				if name := bind(strings.TrimSpace(target)); name != "" {
					return engineering.VaultLinkTarget(name, display)
				}
			}
			destination, section, _ := engineering.ParseWikiLinkRaw(raw)
			if destination == "" || vaultSlugTaken(slugs, destination) {
				return ""
			}
			destination = strings.TrimSuffix(destination, ".md")
			slug := noteTargets[path.Join(path.Dir(note.Path), destination)]
			if slug == "" {
				slug = noteTargets[destination]
			}
			if slug == "" {
				slug = stems[destination]
			}
			if slug == "" || slug == destination {
				return ""
			}
			if section != "" {
				slug += "#" + section
			}
			if display == "" {
				display = target
			}
			return engineering.VaultLinkTarget(slug, display)

		}, func(target, display string) string {
			if name := bind(target); name != "" {
				return engineering.VaultEmbed(name, display)
			}
			return ""
		}, bind)
		if err := engineering.ValidateContent(content); err != nil {
			return nil, vaultIssue("baseline_import_invalid_content", note.Path, err.Error())
		}

		change := vaultImportChange{Path: note.Path, Slug: page.Slug, Title: page.Title, Attachments: []string{}}
		if page.ParentID.Valid {
			change.Parent = &plan.pages[plan.pages.IndexByID(page.ParentID)].Slug
		}
		if len(bindings) > 0 {
			if err := h.planVaultAttachments(ctx, s, plan, i, page, bindings, assets, &change, &out.Summary); err != nil {
				return nil, err
			}
		}
		if i >= len(original) {
			plan.kinds[i] = "create"
			out.Summary.Create++
			change.Action, change.Next = "create", 1
		} else {
			old := original[i]
			change.Base = old.LastRevisionNumber
			oldBody := revisions[old.CurrentRevisionID].ContentMarkdown
			sameContent := engineering.EquivalentVaultContent(oldBody, content)
			if sameContent {
				content = oldBody
			}
			switch {
			case old.ArchivedAt.Valid:
				plan.kinds[i] = "restore"
				change.Action = "restore"
				out.Summary.Restore++
			case !sameContent:
				plan.kinds[i] = "content"
			case page.Title != old.Title:
				plan.kinds[i] = "rename"
			case page.ParentID != old.ParentID || page.Position != old.Position:
				plan.kinds[i] = "move"
			}
			switch {
			case plan.kinds[i] == "":
				change.Action = "unchanged"
				out.Summary.Unchanged++
			case change.Action == "":
				change.Action = "update"
				out.Summary.Update++
			}
			if change.Action != "unchanged" {
				change.Next = change.Base + 1
			}
		}
		plan.bodies[i] = content
		out.Changes = append(out.Changes, change)
	}
	for name := range assets {
		if !used[name] {
			out.Warnings = append(out.Warnings, engineering.VaultProblem{Code: "unreferenced_asset_skipped", Path: name, Message: "Unreferenced attachment skipped"})
		}
	}
	slices.SortStableFunc(out.Warnings, func(a, b engineering.VaultProblem) int { return strings.Compare(a.Path, b.Path) })
	if err := plan.validateBudget(revisions, &out.Summary); err != nil {
		return nil, err
	}
	return plan, nil
}

func vaultSlugTaken(slugs map[string]int, slug string) bool {
	_, exists := slugs[slug]
	return exists
}

func (p *vaultImportPlan) orderPages(groups map[pgtype.UUID][]int, positions map[int]*int32) {
	for _, old := range p.original {
		if _, exists := groups[old.ParentID]; !exists {
			groups[old.ParentID] = nil
		}
	}
	for parent, imports := range groups {
		order := p.pages.Siblings(parent)
		reposition := map[int]bool{}
		for _, i := range imports {
			if i >= len(p.original) || p.original[i].ParentID != parent || positions[i] != nil {
				reposition[i] = true
			}
		}
		order = slices.DeleteFunc(order, func(i int) bool { return reposition[i] })
		previous := -1
		for _, i := range imports {
			if !reposition[i] {
				continue
			}
			position := len(order)
			if positions[i] != nil {
				position = min(position, max(int(*positions[i]), previous+1))
			}
			order = slices.Insert(order, position, i)
			previous = position
		}
		for pos, i := range order {
			p.pages[i].Position = int32(pos)
		}
	}
}

func (p *vaultImportPlan) validateBudget(revisions map[pgtype.UUID]db.ProjectBaselineRevision, summary *vaultImportSummary) error {
	counts := map[pgtype.UUID]int{}
	for i, page := range p.pages {
		counts[page.ParentID]++
		if counts[page.ParentID] > engineering.MaxWikiSiblings {
			return vaultIssue("baseline_tree_too_large", page.Slug, "Too many pages under the same parent")
		}
		// Bound the parent walk before using the tree. External identity
		// metadata must never introduce a cycle into the persisted hierarchy.
		depth := 1
		for parent := page.ParentID; parent.Valid; depth++ {
			if depth >= engineering.MaxWikiDepth {
				return vaultIssue("baseline_tree_too_deep", page.Slug, "Page hierarchy is too deep or cyclic")
			}
			ancestor := p.pages[p.pages.IndexByID(parent)]
			if !page.ArchivedAt.Valid && ancestor.ArchivedAt.Valid {
				return vaultIssue("baseline_import_conflict", page.Slug, "An active page cannot have an archived ancestor")
			}
			parent = ancestor.ParentID
		}
		if page.ArchivedAt.Valid {
			continue
		}
		body, exists := p.bodies[i]
		if !exists {
			body = revisions[page.CurrentRevisionID].ContentMarkdown
		}
		summary.TotalPages++
		summary.MaxDepth = max(summary.MaxDepth, depth)
		summary.TotalBytes += len(body)
	}
	if summary.TotalPages > engineering.MaxWikiPages || summary.TotalBytes > engineering.MaxWikiProjectContentBytes {
		return vaultIssue("baseline_too_large", "", "The resulting project exceeds its page or Markdown budget")
	}
	return nil
}

func (h *Handler) planVaultAttachments(ctx context.Context, s *engineeringState, plan *vaultImportPlan, index int, page db.ProjectBaselinePage, bindings map[string]string, assets map[string][]byte, change *vaultImportChange, summary *vaultImportSummary) error {
	latest := map[string]db.Attachment{}
	if index < len(plan.original) {
		var err error
		latest, err = s.vaultAttachments(ctx, page.ID)
		if err != nil {
			return err
		}
		plan.attachmentIDs[page.ID] = vaultAttachmentIDs(latest)
	}
	paths := slices.Sorted(maps.Keys(bindings))
	names := map[string]bool{}
	for _, asset := range paths {
		name := bindings[asset]
		if engineering.VaultAttachmentType(name) != engineering.VaultAttachmentType(asset) {
			return vaultIssue("baseline_import_invalid_attachment", asset, "Attachment filename and archive entry must have the same file type")
		}
		if names[name] {
			return vaultIssue("baseline_import_conflict", asset, "Two attachments on this page have the same filename")
		}
		names[name] = true
		reuse, err := h.vaultAssetMatches(ctx, latest[name], assets[asset])
		if err != nil {
			return err
		}
		if reuse {
			summary.Reuse++
		} else {
			summary.Upload++
			plan.uploadBytes += int64(len(assets[asset]))
			if plan.uploadBytes > engineering.MaxVaultExpandedBytes || summary.Upload > engineering.MaxVaultEntries {
				return vaultIssue("baseline_import_too_large", asset, "Attachment bindings exceed the import budget")
			}
		}
		plan.attachments = append(plan.attachments, vaultPlannedAttachment{page: index, asset: asset, name: name, reuse: reuse})
		change.Attachments = append(change.Attachments, name)
	}
	return nil
}

func vaultAttachmentIDs(attachments map[string]db.Attachment) map[string]pgtype.UUID {
	out := make(map[string]pgtype.UUID, len(attachments))
	for name, attachment := range attachments {
		out[name] = attachment.ID
	}
	return out
}

func (p *vaultImportPlan) recheck(ctx context.Context, s *engineeringState) error {
	current, err := s.vaultPages(ctx)
	if err != nil {
		return err
	}
	if !slices.EqualFunc(current, p.original, func(a, b db.ProjectBaselinePage) bool {
		return a.ID == b.ID && a.CurrentRevisionID == b.CurrentRevisionID &&
			a.ParentID == b.ParentID && a.Position == b.Position && a.ArchivedAt == b.ArchivedAt
	}) {
		return baselineError(409, "baseline_changed")
	}
	for id, expected := range p.attachmentIDs {
		rows, err := s.vaultAttachments(ctx, id)
		if err != nil {
			return err
		}
		if !maps.Equal(expected, vaultAttachmentIDs(rows)) {
			return baselineError(409, "baseline_changed")
		}
	}
	return nil
}

func (p *vaultImportPlan) apply(ctx context.Context, s *engineeringState, actor baselineActor, source pgtype.UUID, summary string) (map[int]db.ProjectBaselineRevision, error) {
	for _, i := range p.indices {
		page := &p.pages[i]
		if i < len(p.original) {
			continue
		}
		created, err := s.q.LabrastroCreateBaselinePage(ctx, db.LabrastroCreateBaselinePageParams{
			WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ParentID: page.ParentID,
			Slug: page.Slug, Title: page.Title, Position: page.Position, CurrentRevisionID: wikiZeroUUID(),
		})
		if err != nil {
			return nil, err
		}
		placeholder := page.ID
		*page = created
		for j := range p.pages {
			if p.pages[j].ParentID == placeholder {
				p.pages[j].ParentID = created.ID
			}
		}
	}
	for i, old := range p.original {
		page := p.pages[i]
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
	for _, i := range p.indices {
		kind := p.kinds[i]
		if kind == "" {
			continue
		}
		page := &p.pages[i]
		base := page.CurrentRevisionID
		if kind == "create" {
			base = pgtype.UUID{}
		}
		revision, err := s.wikiAppendRevision(ctx, page, kind, p.bodies[i], summary, base, pgtype.UUID{}, source, actor)
		if err != nil {
			return nil, err
		}
		revisions[i] = revision
	}
	for _, attachment := range p.attachments {
		if !attachment.reuse {
			params := attachment.params
			params.BaselinePageID = p.pages[attachment.page].ID
			params.BaselineRevisionID = p.pages[attachment.page].CurrentRevisionID
			if _, err := s.q.CreateAttachment(ctx, params); err != nil {
				return nil, err
			}
		}
	}
	return revisions, nil
}
