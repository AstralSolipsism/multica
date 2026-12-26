package handler

import (
	"context"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type wikiContextLink struct {
	Slug    string `json:"slug"`
	Anchor  string `json:"anchor,omitempty"`
	Summary string `json:"summary"`
}
type wikiContextSource struct {
	Identifier    string `json:"identifier"`
	Title         string `json:"title"`
	ChangeSummary string `json:"change_summary"`
}
type wikiReadContext struct {
	Breadcrumbs  []string               `json:"breadcrumbs"`
	Outlinks     []wikiContextLink      `json:"outlinks"`
	Backlinks    []engineering.Backlink `json:"backlinks"`
	Sources      []wikiContextSource    `json:"source_issues"`
	OpenThreads  int                    `json:"open_threads"`
	FirstComment string                 `json:"first_comment,omitempty"`
}

func wikiShort(s string, n int) string {
	runes := []rune(strings.Join(strings.Fields(s), " "))
	return string(runes[:min(n, len(runes))])
}
func wikiOpenThreads(ctx context.Context, s *engineeringState, page db.ProjectBaselinePage, anchors map[string]bool) (int, string, error) {
	threads, err := s.q.LabrastroListBaselineThreads(ctx, db.LabrastroListBaselineThreadsParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, PageID: page.ID})
	if err != nil {
		return 0, "", err
	}
	var ids []pgtype.UUID
	for _, t := range threads {
		if !t.ResolvedAt.Valid && (len(anchors) == 0 || anchors[t.SectionAnchor]) {
			ids = append(ids, t.ID)
		}
	}
	if len(ids) == 0 {
		return 0, "", nil
	}
	comments, err := s.q.LabrastroListBaselineComments(ctx, db.LabrastroListBaselineCommentsParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ThreadIds: ids[:1]})
	if err != nil {
		return 0, "", err
	}
	if len(comments) == 0 {
		return len(ids), "", nil
	}
	return len(ids), wikiShort(comments[0].BodyMarkdown, 160), nil
}

func wikiLinkSummary(m engineering.PageMap, anchor string) (summary, hash string) {
	if anchor != "" {
		for _, section := range m.Sections {
			if section.Anchor == anchor {
				return section.Summary, section.SHA
			}
		}
	}
	if m.AdoptsFirstSummary() {
		hash = m.Sections[0].SHA
	}
	return m.Summary, hash
}

func (h *Handler) buildWikiContext(ctx context.Context, s *engineeringState, pages []db.ProjectBaselinePage, page db.ProjectBaselinePage, body string, sections []engineering.SectionSlice, idx *engineering.WikiIndex) (wikiReadContext, error) {
	result := wikiReadContext{Breadcrumbs: []string{}, Outlinks: []wikiContextLink{}, Backlinks: []engineering.Backlink{}, Sources: []wikiContextSource{}}
	tree := engineering.WikiTree(pages)
	for parent := page.ParentID; parent.Valid; {
		i := tree.IndexByID(parent)
		if i < 0 {
			break
		}
		result.Breadcrumbs = append([]string{pages[i].Slug}, result.Breadcrumbs...)
		parent = pages[i].ParentID
	}
	anchors := engineering.SectionScopeAnchors(body, sections)
	contents := []string{body}
	if len(sections) > 0 {
		contents = nil
		for _, section := range sections {
			contents = append(contents, section.ContentMarkdown)
		}
	}
	// One batched lookup completes every target; the index skeleton is the fallback.
	type target struct {
		link wikiContextLink
		hash string // section whose cached model summary replaces the fallback
	}
	targets, seen := []target{}, map[string]bool{}
	for _, content := range contents {
		for _, raw := range engineering.ExtractWikiLinks(content) {
			link := idx.ResolveWikiLink(idx.PageIndex(page.Slug), raw)
			key := link.TargetSlug + "\x00" + link.SectionAnchor
			if link.Kind != "page" || link.State != "resolved" || seen[key] || len(targets) >= 20 {
				continue
			}
			seen[key] = true
			if tree.Resolve(link.TargetSlug) < 0 {
				continue
			}
			summary, hash := wikiLinkSummary(idx.Map(link.TargetSlug), link.SectionAnchor)
			targets = append(targets, target{wikiContextLink{link.TargetSlug, link.SectionAnchor, summary}, hash})
		}
	}
	hashes := make([]string, 0, len(targets))
	for _, t := range targets {
		if t.hash != "" {
			hashes = append(hashes, t.hash)
		}
	}
	summaries, _ := h.summaryValues(ctx, page.WorkspaceID, page.ProjectID, hashes)
	for _, t := range targets {
		if summary, ok := summaries[t.hash]; ok {
			t.link.Summary = summary
		}
		result.Outlinks = append(result.Outlinks, t.link)
	}
	for _, edge := range idx.BacklinksFor(page.Slug) {
		if len(result.Backlinks) >= 20 {
			break
		}
		if len(anchors) == 0 || anchors[edge.SectionAnchor] {
			result.Backlinks = append(result.Backlinks, edge)
		}
	}
	rows, err := s.q.LabrastroBaselineSourceIssues(ctx, db.LabrastroBaselineSourceIssuesParams{WorkspaceID: page.WorkspaceID, ProjectID: page.ProjectID, PageID: page.ID})
	if err != nil {
		return result, err
	}
	for _, row := range rows {
		result.Sources = append(result.Sources, wikiContextSource{Identifier: s.issuePrefix + "-" + strconv.Itoa(int(row.Number)), Title: row.Title, ChangeSummary: wikiShort(row.ChangeSummary, 160)})
	}
	result.OpenThreads, result.FirstComment, err = wikiOpenThreads(ctx, s, page, anchors)
	return result, err
}

func (h *Handler) wikiImpactIssues(ctx context.Context, s *engineeringState, pages []db.ProjectBaselinePage, nodes []engineering.ImpactNode) ([]wikiRelatedIssue, error) {
	out := []wikiRelatedIssue{}
	if len(nodes) == 0 {
		return out, nil
	}
	slugs := map[string]bool{}
	for _, node := range nodes {
		slugs[node.Slug] = true
	}
	ids := []pgtype.UUID{}
	for _, p := range pages {
		if slugs[p.Slug] {
			ids = append(ids, p.ID)
		}
	}
	keys, err := issuestatus.ExpandCategories(ctx, h.issueStatusCatalog(), s.project.WorkspaceID, []string{issuestatus.CategoryUnstarted, issuestatus.CategoryStarted})
	if err != nil {
		return nil, err
	}
	rows, err := s.q.LabrastroBaselineImpactIssues(ctx, db.LabrastroBaselineImpactIssuesParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, PageIds: ids, StatusKeys: keys})
	if err != nil {
		return nil, err
	}
	resolver := issuestatus.NewResolver(s.project.WorkspaceID)
	for _, row := range rows {
		out = append(out, wikiRelatedIssue{ID: uuidToString(row.ID), Identifier: s.issuePrefix + "-" + strconv.Itoa(int(row.Number)), Title: row.Title, Status: row.Status, StatusCategory: resolver.Category(ctx, h.issueStatusCatalog(), row.Status)})
	}
	return out, nil
}
