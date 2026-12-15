package engineering

import (
	"path"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
)

// Slug/page limits mirror the CHECK constraints added by migration 9067.
var slugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
var uuidPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

const (
	MaxWikiDepth      = 6
	MaxWikiPages      = 500
	MaxWikiSiblings   = 200
	maxWikiTitleRunes = 200
)

func ValidSlug(slug string) bool {
	return slugPattern.MatchString(slug) && !uuidPattern.MatchString(slug)
}

func ValidWikiTitle(title string) bool {
	n := utf8.RuneCountInString(title)
	return n >= 1 && n <= maxWikiTitleRunes && !strings.ContainsAny(title, "\r\n\x00")
}

// WikiPageContent is one unarchived page's identity plus its current body.
type WikiPageContent struct {
	Slug    string
	Title   string
	Content string
	Tags    []string
	Aliases []string
}

// WikiSectionAddr locates one heading inside the index.
type WikiSectionAddr struct {
	Page   int
	Anchor string
	Title  string
}

// WikiIndex is the per-request project symbol table: slugs, unarchived titles
// and every section anchor. Tree section listings, forward links, backlinks,
// search and Project Context all resolve through this one table so the
// directions can never disagree (contract §7.2).
type WikiIndex struct {
	Pages     []WikiPageContent
	bySlug    map[string]int
	byTitle   map[string][]int
	byAlias   map[string][]int
	sections  map[int][]Heading
	excerpts  []string
	leads     []bool // the excerpt precedes the first heading: the page has a lead of its own
	outlines  [][]MapSection
	sizes     []int
	byAnchor  map[string][]WikiSectionAddr
	links     [][]WikiLink
	backlinks map[string][]Backlink
}

func NewWikiIndex(pages []WikiPageContent) *WikiIndex {
	idx := &WikiIndex{
		Pages:    pages,
		excerpts: make([]string, len(pages)), leads: make([]bool, len(pages)),
		outlines: make([][]MapSection, len(pages)), sizes: make([]int, len(pages)),
		bySlug:    map[string]int{},
		byTitle:   map[string][]int{},
		byAlias:   map[string][]int{},
		sections:  map[int][]Heading{},
		byAnchor:  map[string][]WikiSectionAddr{},
		links:     make([][]WikiLink, len(pages)),
		backlinks: map[string][]Backlink{},
	}
	headingsByPage := make([][]documentHeading, len(pages))
	for i, p := range pages {
		idx.bySlug[p.Slug] = i
		idx.byTitle[strings.ToLower(p.Title)] = append(idx.byTitle[strings.ToLower(p.Title)], i)
		frontmatter := ParseFrontmatter(p.Content)
		idx.Pages[i].Tags, idx.Pages[i].Aliases = frontmatter.Tags, frontmatter.Aliases
		seenAliases := map[string]bool{}
		for _, alias := range frontmatter.Aliases {
			key := strings.ToLower(alias)
			if key != "" && !seenAliases[key] {
				seenAliases[key] = true
				idx.byAlias[key] = append(idx.byAlias[key], i)
			}
		}
		if validate(p.Content) != nil {
			continue
		}
		headings := scanHeadingLevels(p.Content, true)
		headingsByPage[i] = headings
		legacy := []Heading{}
		for _, h := range headings {
			if h.Level <= 3 {
				legacy = append(legacy, h.Heading)
			}
		}
		idx.sections[i] = legacy
		excerpt, at := wikiExcerpt(p.Content)
		idx.excerpts[i], idx.leads[i] = excerpt, len(headings) > 0 && at < headings[0].start
		idx.outlines[i] = sectionOutline(p.Content, headings)
		idx.sizes[i] = len(p.Content)
		// A heading registers its anchor key and its title; identical keys
		// collapse so one section never double-counts toward ambiguity.
		seen := map[string]bool{}
		for _, h := range idx.sections[i] {
			for _, key := range []string{strings.ToLower(h.Anchor), strings.ToLower(h.Title)} {
				if key == "" || seen[key] {
					continue
				}
				seen[key] = true
				idx.byAnchor[key] = append(idx.byAnchor[key], WikiSectionAddr{i, h.Anchor, h.Title})
			}
		}
	}
	// Precompute forward links and backlinks once so cached lookups never re-parse markdown.
	for i, p := range pages {
		if idx.outlines[i] == nil || !strings.Contains(p.Content, "[[") {
			idx.links[i] = []WikiLink{}
			continue
		}
		resolved := []WikiLink{}
		headings := headingsByPage[i]
		section := -1
		extractWikiReferences(p.Content, func(raw string, offset int, embed bool) {
			if _, attachment := AttachmentEmbedFilename(raw); embed && attachment {
				return
			}
			for section+1 < len(headings) && headings[section+1].start <= offset {
				section++
			}
			link := idx.ResolveWikiLink(i, raw)
			resolved = append(resolved, link)
			source := ""
			if section >= 0 {
				source = headings[section].Anchor
				idx.outlines[i][section].Links = append(idx.outlines[i][section].Links, link)
			}
			if link.Kind == "page" && link.State == "resolved" && link.TargetSlug != "" && link.TargetSlug != p.Slug {
				idx.backlinks[link.TargetSlug] = append(idx.backlinks[link.TargetSlug], Backlink{
					Slug:          p.Slug,
					Title:         p.Title,
					SectionAnchor: link.SectionAnchor,
					SourceAnchor:  source,
					Snippet:       wikiLinkSnippet(p.Content, link.Raw, offset),
				})
			}
		})
		idx.links[i] = resolved
	}
	for i, p := range pages {
		counts := map[string]int{}
		for _, edge := range idx.BacklinksFor(p.Slug) {
			counts[edge.SectionAnchor]++
		}
		for j := range idx.outlines[i] {
			idx.outlines[i][j].Inbound = counts[idx.outlines[i][j].Anchor]
		}
	}
	return idx
}

func (idx *WikiIndex) PageIndex(slug string) int {
	if i, ok := idx.bySlug[slug]; ok {
		return i
	}
	return -1
}

func (idx *WikiIndex) SectionHeadings(page int) []Heading {
	if headings, ok := idx.sections[page]; ok {
		return headings
	}
	return []Heading{}
}

func (idx *WikiIndex) SectionsForSlug(slug string) []Heading {
	if i, ok := idx.bySlug[slug]; ok {
		return idx.SectionHeadings(i)
	}
	return []Heading{}
}

func (idx *WikiIndex) ExcerptForSlug(slug string) string {
	if i, ok := idx.bySlug[slug]; ok {
		return idx.excerpts[i]
	}
	return ""
}

// at is where the excerpt starts: before the first heading it is a page lead,
// inside a section it is that section's body.
func wikiExcerpt(content string) (excerpt string, at int) {
	frontmatterEnd := ParseFrontmatter(content).EndOffset
	input := []byte(content[frontmatterEnd:])
	doc := wikiMarkdownParser.Parser().Parse(text.NewReader(input))
	at = len(content)
	_ = ast.Walk(doc, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		paragraph, ok := node.(*ast.Paragraph)
		if !ok {
			return ast.WalkContinue, nil
		}
		at = frontmatterEnd + int(paragraph.Lines().At(0).Start)
		var source strings.Builder
		for i := 0; i < paragraph.Lines().Len(); i++ {
			segment := paragraph.Lines().At(i)
			source.Write(segment.Value(input))
		}
		runes := []rune(renderedCommentText(source.String()))
		excerpt = string(runes[:min(160, len(runes))])
		return ast.WalkStop, nil
	})
	return excerpt, at
}

// StripBodies drops raw markdown strings after links/backlinks/sections have
// been precomputed, bounding memory retained by the project LRU cache.
func (idx *WikiIndex) StripBodies() {
	if len(idx.Pages) == 0 {
		return
	}
	stripped := make([]WikiPageContent, len(idx.Pages))
	for i, p := range idx.Pages {
		stripped[i] = WikiPageContent{Slug: p.Slug, Title: p.Title, Tags: p.Tags, Aliases: p.Aliases}
	}
	idx.Pages = stripped
}

// WikiLink is one parsed `[[…]]` occurrence with its resolution state.
type WikiLink struct {
	Raw           string   `json:"raw"`
	Display       string   `json:"display"`
	Target        string   `json:"target"`
	Section       string   `json:"section"`
	Kind          string   `json:"kind"`  // page | milestone
	State         string   `json:"state"` // resolved | ambiguous | missing
	TargetSlug    string   `json:"target_slug,omitempty"`
	SectionAnchor string   `json:"section_anchor,omitempty"`
	Candidates    []string `json:"candidates,omitempty"`
}

var wikiLinkTextPattern = regexp.MustCompile(`\[\[([^\[\]\r\n]+)\]\]`)
var milestoneLinkPattern = regexp.MustCompile(`^(?:milestone|stage):([1-9][0-9]*)$`)

var attachmentEmbedTypes = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
	".webp": "image/webp", ".svg": "image/svg+xml", ".avif": "image/avif", ".bmp": "image/bmp",
	".ico": "image/x-icon", ".html": "text/html", ".htm": "text/html",
}

func VaultAttachmentType(name string) string {
	return attachmentEmbedTypes[strings.ToLower(path.Ext(name))]
}

// AttachmentEmbedFilename classifies only bare image/HTML embeds. Page and
// section embeds continue through normal wiki resolution.
func AttachmentEmbedFilename(raw string) (string, bool) {
	target, section, _ := ParseWikiLinkRaw(raw)
	if section != "" {
		return "", false
	}
	target = strings.TrimPrefix(target, "assets/")
	if target == "" || strings.ContainsAny(target, `/\\`) || VaultAttachmentType(target) == "" {
		return "", false
	}
	return target, true
}

// ParseWikiLinkRaw splits the inside of one `[[…]]` into target/section/display.
func ParseWikiLinkRaw(raw string) (target, section, display string) {
	target, display = raw, raw
	if before, after, found := strings.Cut(raw, "|"); found {
		target, display = before, before
		if strings.TrimSpace(after) != "" {
			display = after
		}
	}
	section = ""
	if before, after, found := strings.Cut(target, "#"); found {
		target, section = before, after
	}
	return strings.TrimSpace(target), strings.TrimSpace(section), strings.TrimSpace(display)
}

// ResolveWikiLink resolves one link for the page it appears on.
func (idx *WikiIndex) ResolveWikiLink(fromPage int, raw string) WikiLink {
	target, section, display := ParseWikiLinkRaw(raw)
	link := WikiLink{Raw: raw, Display: display, Target: target, Section: section, Kind: "page"}
	if section == "" && milestoneLinkPattern.MatchString(target) {
		link.Kind = "milestone"
		link.State = "resolved"
		return link
	}
	if target == "" {
		// `[[#section]]` stays on the current page.
		if fromPage < 0 || fromPage >= len(idx.Pages) {
			link.State = "missing"
			return link
		}
		return idx.resolveSection(link, fromPage)
	}
	if i, ok := idx.bySlug[target]; ok {
		if section == "" {
			link.State, link.TargetSlug = "resolved", idx.Pages[i].Slug
			return link
		}
		return idx.resolveSection(link, i)
	}
	if matches := idx.byTitle[strings.ToLower(target)]; len(matches) > 0 {
		if len(matches) > 1 {
			link.State = "ambiguous"
			for _, i := range matches {
				link.Candidates = append(link.Candidates, idx.Pages[i].Slug)
			}
			return link
		}
		i := matches[0]
		if section == "" {
			link.State, link.TargetSlug = "resolved", idx.Pages[i].Slug
			return link
		}
		return idx.resolveSection(link, i)
	}
	if matches := idx.byAlias[strings.ToLower(target)]; len(matches) > 0 {
		if len(matches) > 1 {
			link.State = "ambiguous"
			for _, i := range matches {
				link.Candidates = append(link.Candidates, idx.Pages[i].Slug)
			}
			return link
		}
		i := matches[0]
		if section == "" {
			link.State, link.TargetSlug = "resolved", idx.Pages[i].Slug
			return link
		}
		return idx.resolveSection(link, i)
	}
	if section == "" {
		// Legacy `[[唯一小节名]]`: a project-wide unique section still resolves.
		if addrs := idx.byAnchor[strings.ToLower(target)]; len(addrs) == 1 {
			addr := addrs[0]
			link.State, link.TargetSlug, link.SectionAnchor = "resolved", idx.Pages[addr.Page].Slug, addr.Anchor
			return link
		} else if len(addrs) > 1 {
			seen := map[string]bool{}
			for _, addr := range addrs {
				if slug := idx.Pages[addr.Page].Slug; !seen[slug] {
					seen[slug] = true
					link.Candidates = append(link.Candidates, slug)
				}
			}
			if len(link.Candidates) > 1 {
				link.State = "ambiguous"
				return link
			}
		}
	}
	link.State = "missing"
	return link
}

// resolveSection matches H1–H3 link anchors only; H4 stays a map/`get --section`
// navigation level, as in the frontend's wikilink-resolution.ts.
func (idx *WikiIndex) resolveSection(link WikiLink, page int) WikiLink {
	for _, section := range idx.sections[page] {
		if strings.EqualFold(section.Anchor, link.Section) {
			link.State, link.TargetSlug, link.SectionAnchor = "resolved", idx.Pages[page].Slug, section.Anchor
			return link
		}
	}
	for _, section := range idx.sections[page] {
		if strings.EqualFold(section.Title, link.Section) {
			link.State, link.TargetSlug, link.SectionAnchor = "resolved", idx.Pages[page].Slug, section.Anchor
			return link
		}
	}
	link.TargetSlug, link.State = idx.Pages[page].Slug, "missing"
	return link
}

var wikiMarkdownParser = goldmark.New(goldmark.WithParserOptions(parser.WithAutoHeadingID()))

// ExtractWikiLinks walks the goldmark AST and returns every `[[…]]` occurrence
// in document order. Inline code and fenced code blocks never produce links.
// Unmatched brackets arrive as separate sibling Text nodes, so adjacent text is
// joined and every structural node boundary flushes the buffer.
func ExtractWikiLinks(content string) []string {
	var out []string
	extractWikiReferences(content, func(raw string, _ int, embed bool) {
		if _, attachment := AttachmentEmbedFilename(raw); !embed || !attachment {
			out = append(out, raw)
		}
	})
	return out
}

func ExtractAttachmentEmbedFilenames(content string) []string {
	out := []string{}
	seen := map[string]bool{}
	extractWikiReferences(content, func(raw string, _ int, embed bool) {
		if filename, ok := AttachmentEmbedFilename(raw); embed && ok && !seen[filename] {
			seen[filename] = true
			out = append(out, filename)
		}
	})
	return out
}

// Offsets let read-only diagnostics use the same AST exclusions as backlinks.
func extractWikiReferences(content string, visit func(raw string, offset int, embed bool)) {
	base := ParseFrontmatter(content).EndOffset
	if !strings.Contains(content[base:], "[[") {
		return
	}
	source := []byte(content[base:])
	doc := wikiMarkdownParser.Parser().Parse(text.NewReader(source))
	scanWikiReferences(doc, source, base, visit)
}

func scanWikiReferences(doc ast.Node, source []byte, base int, visit func(string, int, bool)) {
	var buf strings.Builder
	var offsets []int
	flush := func() {
		if buf.Len() == 0 {
			return
		}
		value := buf.String()
		for _, m := range wikiLinkTextPattern.FindAllStringSubmatchIndex(value, -1) {
			visit(value[m[2]:m[3]], base+offsets[m[0]], m[0] > 0 && value[m[0]-1] == '!')
		}
		buf.Reset()
		offsets = offsets[:0]
	}
	ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		switch n.Kind() {
		case ast.KindText, ast.KindString:
			value := n.Text(source)
			start := 0
			if node, ok := n.(*ast.Text); ok {
				start = node.Segment.Start
			}
			buf.Write(value)
			for i := range value {
				offsets = append(offsets, start+i)
			}
		case ast.KindCodeBlock, ast.KindFencedCodeBlock, ast.KindCodeSpan:
			flush()
			return ast.WalkSkipChildren, nil
		default:
			flush()
		}
		return ast.WalkContinue, nil
	})
	flush()
}

// LinksFor returns every resolved link on one page.
func (idx *WikiIndex) LinksFor(page int) []WikiLink {
	if page < 0 || page >= len(idx.links) {
		return []WikiLink{}
	}
	return idx.links[page]
}

// Backlink is one inbound reference to a page.
type Backlink struct {
	Slug          string `json:"slug"`
	Title         string `json:"title"`
	SectionAnchor string `json:"section_anchor,omitempty"`
	Snippet       string `json:"snippet"`
	SourceAnchor  string `json:"source_anchor,omitempty"`
}

func wikiLinkSnippet(content, raw string, offset int) string {
	start, end := offset, min(len(content), offset+len(raw)+4)
	for i := 0; i < 60 && start > 0; i++ {
		_, size := utf8.DecodeLastRuneInString(content[:start])
		start -= size
	}
	for i := 0; i < 60 && end < len(content); i++ {
		_, size := utf8.DecodeRuneInString(content[end:])
		end += size
	}
	snippet := []rune(strings.Join(strings.Fields(content[start:end]), " "))
	return string(snippet[:min(len(snippet), 160)])
}

// BacklinksFor returns every other page's resolved links pointing at slug.
// Ambiguous and missing links count toward nobody, matching LinksFor.
func (idx *WikiIndex) BacklinksFor(slug string) []Backlink {
	if _, ok := idx.bySlug[slug]; !ok {
		return []Backlink{}
	}
	if out := idx.backlinks[slug]; len(out) > 0 {
		return out
	}
	return []Backlink{}
}

func isASCIIIdentChar(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '_' || b == '-'
}

func isASCIIAlphaNum(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9')
}

// ExtractIssueNumbers walks the goldmark AST and collects up to limit unique
// positive issue numbers matching bare `prefix-N` tokens in prose, skipping
// code blocks, inline code, links, images, [[wiki links]], paths and dotted
// filenames (mirroring the frontend identifier matcher).
func ExtractIssueNumbers(content, prefix string, limit int) []int32 {
	if prefix == "" || limit <= 0 {
		return nil
	}
	needle := prefix + "-"
	if !strings.Contains(content, needle) {
		return nil
	}
	source := []byte(content)
	doc := wikiMarkdownParser.Parser().Parse(text.NewReader(source))
	seen := make(map[int32]bool)
	out := make([]int32, 0)
	var buf strings.Builder
	scanText := func(s string) {
		if len(out) >= limit || !strings.Contains(s, needle) {
			return
		}
		// Skip [[...]] wiki link ranges so [[OL-10]] is not treated as a bare issue mention.
		wikiRanges := wikiLinkTextPattern.FindAllStringIndex(s, -1)
		inWikiLink := func(pos int) bool {
			for _, r := range wikiRanges {
				if pos >= r[0] && pos < r[1] {
					return true
				}
			}
			return false
		}
		for searchFrom := 0; searchFrom < len(s) && len(out) < limit; {
			rel := strings.Index(s[searchFrom:], needle)
			if rel < 0 {
				break
			}
			start := searchFrom + rel
			searchFrom = start + len(needle)
			if inWikiLink(start) {
				continue
			}
			if start > 0 {
				prev := s[start-1]
				if isASCIIIdentChar(prev) || prev == '.' || prev == '/' {
					continue
				}
			}
			digitStart := start + len(needle)
			digitEnd := digitStart
			for digitEnd < len(s) && s[digitEnd] >= '0' && s[digitEnd] <= '9' {
				digitEnd++
			}
			if digitEnd == digitStart || s[digitStart] == '0' {
				continue
			}
			searchFrom = digitEnd
			if digitEnd < len(s) {
				next := s[digitEnd]
				if isASCIIIdentChar(next) || next == '/' {
					continue
				}
				if next == '.' && digitEnd+1 < len(s) && isASCIIAlphaNum(s[digitEnd+1]) {
					continue
				}
			}
			n, err := strconv.ParseInt(s[digitStart:digitEnd], 10, 32)
			if err != nil || n <= 0 {
				continue
			}
			num := int32(n)
			if !seen[num] {
				seen[num] = true
				out = append(out, num)
			}
		}
	}
	flush := func() {
		if buf.Len() == 0 {
			return
		}
		scanText(buf.String())
		buf.Reset()
	}
	ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if len(out) >= limit {
			return ast.WalkStop, nil
		}
		if !entering {
			return ast.WalkContinue, nil
		}
		switch n.Kind() {
		case ast.KindText:
			t := n.(*ast.Text)
			buf.Write(t.Segment.Value(source))
			if t.SoftLineBreak() || t.HardLineBreak() {
				buf.WriteByte('\n')
			}
		case ast.KindString:
			buf.Write(n.(*ast.String).Value)
		case ast.KindCodeBlock, ast.KindFencedCodeBlock, ast.KindCodeSpan, ast.KindLink, ast.KindAutoLink, ast.KindImage:
			flush()
			return ast.WalkSkipChildren, nil
		default:
			flush()
		}
		return ast.WalkContinue, nil
	})
	flush()
	return out
}

// SearchHit is one full-text search result (contract §7.3).
type SearchHit struct {
	PageID        string `json:"page_id"`
	Slug          string `json:"slug"`
	Title         string `json:"title"`
	SectionAnchor string `json:"section_anchor,omitempty"`
	SectionTitle  string `json:"section_title,omitempty"`
	Snippet       string `json:"snippet"`
	Match         string `json:"match"` // title | section | body
}

// SearchSnippet prioritizes title and heading matches over body text.
func SearchSnippet(pageID, slug, title, content, query string) SearchHit {
	needle := strings.ToLower(query)
	offset := strings.Index(strings.ToLower(content), needle)
	match := "body"
	if strings.Contains(strings.ToLower(title), needle) {
		match = "title"
	}
	current := Heading{}
	for _, h := range scanHeadings(content) {
		if match == "body" && strings.Contains(strings.ToLower(h.Title), needle) {
			match, current, offset = "section", h.Heading, h.start
			break
		}
		if h.start <= offset {
			current = h.Heading
		}
	}
	// ±60 rune window around the hit, not bytes: CJK bodies must keep the
	// same snippet depth as Latin ones.
	runes := []rune(content)
	hitRunes := 0
	if offset > 0 {
		hitRunes = utf8.RuneCountInString(content[:offset])
	}
	start := max(0, hitRunes-60)
	end := min(len(runes), hitRunes+utf8.RuneCountInString(query)+60)
	snippet := strings.Join(strings.Fields(string(runes[start:end])), " ")
	if utf8.RuneCountInString(snippet) > 160 {
		snippet = string([]rune(snippet)[:160])
	}
	return SearchHit{PageID: pageID, Slug: slug, Title: title, SectionAnchor: current.Anchor, SectionTitle: current.Title, Snippet: snippet, Match: match}
}
