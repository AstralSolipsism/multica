package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/spf13/cobra"
)

func baselineTree(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, base string) error {
	query := url.Values{"excerpt": {"false"}}
	if noSections, _ := cmd.Flags().GetBool("no-sections"); noSections {
		query.Set("sections", "false")
	}
	var raw json.RawMessage
	if err := client.GetJSON(ctx, base+"/tree?"+query.Encode(), &raw); err != nil {
		return baselineRequestError(err, false)
	}
	if mustString(cmd, "output") == "json" {
		return cli.PrintJSON(cmd.OutOrStdout(), raw)
	}
	var tree baselineCLITree
	if json.Unmarshal(raw, &tree) != nil {
		return baselineFailure(1, "invalid baseline tree response")
	}
	if len(tree.Pages) == 0 {
		fmt.Fprintln(cmd.OutOrStdout(), "(no pages; enable engineering and create the first page)")
		return nil
	}
	children := map[string][]baselineCLITreePage{}
	roots := []baselineCLITreePage{}
	for _, page := range tree.Pages {
		if page.ArchivedAt != nil {
			continue
		}
		key := ""
		if page.ParentID != nil {
			key = *page.ParentID
		}
		if key == "" {
			roots = append(roots, page)
		} else {
			children[key] = append(children[key], page)
		}
	}
	var walk func(page baselineCLITreePage)
	walk = func(page baselineCLITreePage) {
		fmt.Fprintf(cmd.OutOrStdout(), "%s%s v%d %s\n", strings.Repeat("  ", page.Depth-1), page.Slug, page.currentRevision(), page.Title)
		for _, section := range page.Sections {
			if section.Level >= 2 && section.Level <= 3 {
				fmt.Fprintf(cmd.OutOrStdout(), "%s  # %s\n", strings.Repeat("  ", page.Depth-1), section.Title)
			}
		}
		for _, child := range children[page.ID] {
			walk(child)
		}
	}
	for _, root := range roots {
		walk(root)
	}
	archived := 0
	for _, page := range tree.Pages {
		if page.ArchivedAt != nil {
			archived++
		}
	}
	if archived > 0 {
		fmt.Fprintf(cmd.OutOrStdout(), "(%d archived page(s); restore with `restore`)\n", archived)
	}
	return nil
}

func (p baselineCLITreePage) currentRevision() int32 {
	if p.Current != nil {
		return p.Current.Number
	}
	return p.CurrentRevisionNumber
}

func baselineGet(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, base string) error {
	query := url.Values{}
	page, revision := mustString(cmd, "page"), mustString(cmd, "revision")
	sections, _ := cmd.Flags().GetStringArray("section")
	if page != "" {
		query.Set("page", "")
	}
	output := mustString(cmd, "output")
	if len(sections) > 0 && page == "" {
		// Cross-page section lookup falls back to tree + per-page reads.
		return baselineGetSectionAcrossPages(ctx, cmd, client, base, sections[0])
	}
	if page == "" {
		return baselineFailure(2, "--page is required (or --section for a cross-page lookup)")
	}
	path := base + "/pages/" + url.PathEscape(page)
	if revision != "" {
		query.Set("revision", revision)
	}
	for _, section := range sections {
		query.Add("section", section)
	}
	if output == "json" {
		query.Set("with", "links,backlinks,related_issues")
	}
	full, _ := cmd.Flags().GetBool("full")
	if output != "markdown" {
		query.Set("context", "true")
	}
	if output == "text" && !full && len(sections) == 0 && revision == "" {
		query.Set("navigation", "true")
	}
	var raw json.RawMessage
	if err := client.GetJSON(ctx, path+"?"+query.Encode(), &raw); err != nil {
		return baselineRequestError(err, false)
	}
	if output == "json" {
		return cli.PrintJSON(cmd.OutOrStdout(), raw)
	}
	var out struct {
		Navigation *baselineNavigationPage `json:"navigation"`
		Context    baselineReadContext     `json:"context"`
		Page       baselineCLIPage         `json:"page"`
		Revision   baselineCLIRevision     `json:"revision"`
		Content    string                  `json:"content_markdown"`
		Sections   []struct {
			Page   string `json:"page"`
			Anchor string `json:"anchor"`
			Title  string `json:"title"`
			Body   string `json:"content_markdown"`
		} `json:"sections"`
		ReferencedSections []struct {
			Page       string `json:"page"`
			Anchor     string `json:"anchor"`
			Title      string `json:"title"`
			Definition string `json:"definition"`
			Why        string `json:"why"`
		} `json:"referenced_sections"`
	}
	if json.Unmarshal(raw, &out) != nil {
		return baselineFailure(1, "invalid baseline page response")
	}
	if out.Navigation != nil {
		fmt.Fprintf(cmd.OutOrStdout(), "Page is large (%.1f KiB > 24 KiB); showing navigation map. Use --section or --full.\n", float64(out.Navigation.Map.Bytes)/1024)
		return printBaselineMap(cmd, []baselineNavigationPage{*out.Navigation}, true)
	}
	if out.Page.Slug == "" {
		return baselineFailure(1, "invalid baseline page response")
	}
	if output == "text" && len(sections) == 0 && !full && revision == "" && len(out.Content) > 24576 && out.Page.ArchivedAt == nil {
		fmt.Fprintf(cmd.OutOrStdout(), "Page is large (%.1f KiB > 24 KiB); showing navigation map. Use --section or --full.\n", float64(len(out.Content))/1024)
		return baselineMapOutput(ctx, cmd, client, base, page)
	}
	// The version header gives agents the --base number straight from `get`.
	// Markdown stdout must stay byte-identical to the page body so
	// `get --output markdown > page.md` → edit → `write --content-file page.md` round-trips
	// without polluting the body; the header goes to stderr there.
	if output == "markdown" {
		fmt.Fprintf(cmd.ErrOrStderr(), "%s v%d · %s\n\n", out.Page.Slug, out.Revision.Number, out.Page.Title)
	} else {
		fmt.Fprintf(cmd.OutOrStdout(), "%s v%d · %s\n\n", out.Page.Slug, out.Revision.Number, out.Page.Title)
	}
	if len(out.Sections) > 0 {
		for _, s := range out.Sections {
			if output == "markdown" {
				fmt.Fprint(cmd.OutOrStdout(), s.Body)
			} else {
				fmt.Fprintf(cmd.OutOrStdout(), "# %s\n\n%s\n", s.Title, s.Body)
			}
		}
		if output == "markdown" {
			return nil
		}
		printBaselineContext(cmd, out.Context)
		return nil
	}
	fmt.Fprint(cmd.OutOrStdout(), out.Content)
	if output == "text" {
		fmt.Fprintln(cmd.OutOrStdout())
		printBaselineContext(cmd, out.Context)
	}
	return nil
}

func baselineGetSectionAcrossPages(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, base, section string) error {
	var tree baselineCLITree
	if err := client.GetJSON(ctx, base+"/tree", &tree); err != nil {
		return baselineRequestError(err, false)
	}
	if mustString(cmd, "output") == "json" {
		return baselineFailure(2, "cross-page --section reads require --page with --output json")
	}
	query := strings.ToLower(section)
	matched := false
	output := mustString(cmd, "output")
	for _, page := range tree.Pages {
		if page.ArchivedAt != nil {
			continue
		}
		pageMatches := false
		for _, s := range page.Sections {
			if strings.Contains(strings.ToLower(s.Title), query) || strings.Contains(strings.ToLower(s.Anchor), query) {
				pageMatches = true
				break
			}
		}
		if !pageMatches {
			continue
		}
		matched = true
		var raw json.RawMessage
		q := url.Values{"section": {section}}
		if output == "text" {
			q.Set("context", "true")
		}
		path := base + "/pages/" + url.PathEscape(page.Slug) + "?" + q.Encode()
		if err := client.GetJSON(ctx, path, &raw); err != nil {
			return baselineRequestError(err, false)
		}
		var out struct {
			Sections []struct {
				Title string `json:"title"`
				Body  string `json:"content_markdown"`
			} `json:"sections"`
			Context baselineReadContext `json:"context"`
		}
		if json.Unmarshal(raw, &out) != nil {
			return baselineFailure(1, "invalid baseline section response")
		}
		for _, s := range out.Sections {
			if output == "markdown" {
				fmt.Fprint(cmd.OutOrStdout(), s.Body)
			} else {
				fmt.Fprintf(cmd.OutOrStdout(), "[%s] # %s\n\n%s\n", page.Slug, s.Title, s.Body)
			}
		}
		if output == "text" {
			printBaselineContext(cmd, out.Context)
		}

	}
	if !matched {
		return baselineFailure(2, "no section matches %q; run `multica project baseline tree <project-id>` for the outline", section)
	}
	return nil
}

func baselineHistory(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, base string) error {
	query := url.Values{"with_content": {"false"}}
	if flag := mustString(cmd, "limit"); flag != "" {
		query.Set("limit", flag)
	}
	if flag := mustString(cmd, "before"); flag != "" {
		query.Set("before", flag)
	}
	var raw json.RawMessage
	if err := client.GetJSON(ctx, base+"/pages/"+url.PathEscape(mustString(cmd, "page"))+"/revisions?"+query.Encode(), &raw); err != nil {
		return baselineRequestError(err, false)
	}
	if mustString(cmd, "output") == "json" {
		return cli.PrintJSON(cmd.OutOrStdout(), raw)
	}
	var out struct {
		Revisions []baselineCLIRevision `json:"revisions"`
	}
	if json.Unmarshal(raw, &out) != nil {
		return baselineFailure(1, "invalid baseline history response")
	}
	for _, revision := range out.Revisions {
		fmt.Fprintf(cmd.OutOrStdout(), "v%-4d %-8s %s\n", revision.Number, revision.Kind, revision.Summary)
		fmt.Fprintf(cmd.OutOrStdout(), "      by %s %s at %s\n", revision.CreatedByType, revision.CreatedByID, revision.CreatedAt)
	}
	return nil
}

func baselineDiff(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, base string) error {
	query := url.Values{"from": {mustString(cmd, "from")}}
	if flag := mustString(cmd, "to"); flag != "" {
		query.Set("to", flag)
	}
	var raw json.RawMessage
	if err := client.GetJSON(ctx, base+"/pages/"+url.PathEscape(mustString(cmd, "page"))+"/diff?"+query.Encode(), &raw); err != nil {
		return baselineRequestError(err, false)
	}
	if mustString(cmd, "output") == "json" {
		return cli.PrintJSON(cmd.OutOrStdout(), raw)
	}
	var out struct {
		Structure map[string]struct {
			From any `json:"from"`
			To   any `json:"to"`
		} `json:"structure"`
		Sections struct {
			Added    []map[string]any `json:"added"`
			Modified []map[string]any `json:"modified"`
			Removed  []map[string]any `json:"removed"`
		} `json:"sections"`
	}
	if json.Unmarshal(raw, &out) != nil {
		return baselineFailure(1, "invalid baseline diff response")
	}
	if len(out.Structure) == 0 && len(out.Sections.Added) == 0 && len(out.Sections.Modified) == 0 && len(out.Sections.Removed) == 0 {
		fmt.Fprintln(cmd.OutOrStdout(), "no differences")
		return nil
	}
	for _, field := range []string{"title", "slug", "parent", "position", "archived"} {
		if change, ok := out.Structure[field]; ok {
			fmt.Fprintf(cmd.OutOrStdout(), "%s: %v → %v\n", field, change.From, change.To)
		}
	}
	for _, section := range out.Sections.Added {
		fmt.Fprintf(cmd.OutOrStdout(), "+ %v\n", section["title"])
	}
	for _, section := range out.Sections.Modified {
		fmt.Fprintf(cmd.OutOrStdout(), "~ %v\n", section["title"])
		fmt.Fprintf(cmd.OutOrStdout(), "- %s\n", section["before"])
		fmt.Fprintf(cmd.OutOrStdout(), "+ %s\n", section["after"])
	}
	for _, section := range out.Sections.Removed {
		fmt.Fprintf(cmd.OutOrStdout(), "- %v\n", section["title"])
	}
	return nil
}

func baselineNavigate(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, base string) error {
	page := mustString(cmd, "page")
	if cmd.Name() == "map" {
		return baselineMapOutput(ctx, cmd, client, base, page)
	}
	depth, _ := cmd.Flags().GetInt("depth")
	q := url.Values{"page": {page}, "section": {mustString(cmd, "section")}, "depth": {fmt.Sprint(depth)}}
	var raw json.RawMessage
	if err := client.GetJSON(ctx, base+"/impact?"+q.Encode(), &raw); err != nil {
		return baselineRequestError(err, false)
	}
	if mustString(cmd, "output") == "json" {
		return cli.PrintJSON(cmd.OutOrStdout(), raw)
	}
	var out struct {
		Impact      []engineering.ImpactNode             `json:"impact"`
		OpenThreads int                                  `json:"open_threads"`
		Issues      []struct{ Identifier, Title string } `json:"related_issues"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return err
	}
	for _, n := range out.Impact {
		fmt.Fprintf(cmd.OutOrStdout(), "%s%s § %s ← %s § %s: %s\n", strings.Repeat("  ", n.Depth-1), n.Slug, n.Section, n.Via, n.ViaSection, n.Snippet)
	}
	fmt.Fprintf(cmd.OutOrStdout(), "Open threads: %d\n", out.OpenThreads)
	for _, issue := range out.Issues {
		fmt.Fprintf(cmd.OutOrStdout(), "%s %s\n", issue.Identifier, issue.Title)
	}
	return nil
}
func baselineMapOutput(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, base, page string) error {
	var raw json.RawMessage
	if err := client.GetJSON(ctx, base+"/map?"+url.Values{"page": {page}}.Encode(), &raw); err != nil {
		return baselineRequestError(err, false)
	}
	if mustString(cmd, "output") == "json" {
		return cli.PrintJSON(cmd.OutOrStdout(), raw)
	}
	var out struct {
		Pages []baselineNavigationPage `json:"pages"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return err
	}
	return printBaselineMap(cmd, out.Pages, page != "")
}

type baselineNavigationPage struct {
	baselineCLIPage
	Depth int
	Map   engineering.PageMap `json:"map"`
}

func printBaselineMap(cmd *cobra.Command, pages []baselineNavigationPage, detail bool) error {
	if !detail {
		children := map[string][]baselineNavigationPage{}
		for _, p := range pages {
			key := ""
			if p.ParentID != nil {
				key = *p.ParentID
			}
			children[key] = append(children[key], p)
		}
		ordered := make([]baselineNavigationPage, 0, len(pages))
		var walk func(string)
		walk = func(parent string) {
			for _, p := range children[parent] {
				ordered = append(ordered, p)
				walk(p.ID)
			}
		}
		walk("")
		pages = ordered
	}
	for _, p := range pages {
		fmt.Fprintf(cmd.OutOrStdout(), "%s%s v%d %s [%d B / ~%d tok | in:%d out:%d] %s\n", strings.Repeat("  ", max(0, p.Depth-1)), p.Slug, p.CurrentRevisionNumber, p.Title, p.Map.Bytes, p.Map.Tokens, p.Map.Inbound, p.Map.Outbound, p.Map.Summary)
		for _, s := range p.Map.Sections {
			if !detail {
				fmt.Fprintf(cmd.OutOrStdout(), "  %s\n", s.Title)
				continue
			}
			fmt.Fprintf(cmd.OutOrStdout(), "%s%s [%d B / ~%d tok | tables:%d code:%d c4:%d gates:%d in:%d] %s\n", strings.Repeat("  ", s.Level), s.Anchor, s.Bytes, s.Tokens, s.Tables, s.CodeBlocks, s.C4, s.Gates, s.Inbound, s.Summary)
			for _, link := range s.Links {
				fmt.Fprintf(cmd.OutOrStdout(), "  → [[%s]]\n", link.Raw)
			}
		}
	}
	return nil
}

type baselineReadContext struct {
	Breadcrumbs []string                                 `json:"breadcrumbs"`
	Outlinks    []struct{ Slug, Anchor, Summary string } `json:"outlinks"`
	Backlinks   []engineering.Backlink                   `json:"backlinks"`
	Sources     []struct {
		Identifier, Title string
		ChangeSummary     string `json:"change_summary"`
	} `json:"source_issues"`
	OpenThreads  int    `json:"open_threads"`
	FirstComment string `json:"first_comment"`
}

func printBaselineContext(cmd *cobra.Command, c baselineReadContext) {
	w := cmd.OutOrStdout()
	if len(c.Breadcrumbs) > 0 {
		fmt.Fprintln(w, "Path:", strings.Join(c.Breadcrumbs, " / "))
	}
	for _, link := range c.Outlinks {
		fmt.Fprintf(w, "→ [[%s%s]] %s\n", link.Slug, func() string {
			if link.Anchor != "" {
				return "#" + link.Anchor
			}
			return ""
		}(), link.Summary)
	}
	for _, link := range c.Backlinks {
		fmt.Fprintf(w, "← %s § %s: %s\n", link.Slug, link.SourceAnchor, link.Snippet)
	}
	for _, source := range c.Sources {
		fmt.Fprintf(w, "%s %s: %s\n", source.Identifier, source.Title, source.ChangeSummary)
	}
	if c.OpenThreads > 0 {
		fmt.Fprintf(w, "Open threads: %d — %s\n", c.OpenThreads, c.FirstComment)
	}
}
