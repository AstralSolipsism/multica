package engineering

import (
	"regexp"
	"strconv"
	"strings"
)

type Heading struct {
	Anchor string `json:"anchor"`
	Title  string `json:"title"`
	Level  int    `json:"level"`
}

type documentHeading struct {
	Heading
	start, bodyStart, ownEnd, end int
	line                          string
}

// The Diff, index and edits share anchors. Offsets refer to the original bytes
// so a local edit leaves unrelated whitespace and line endings untouched.
func scanHeadings(content string) []documentHeading { return scanHeadingLevels(content, false) }

var mapHeadingPattern = regexp.MustCompile(`^ {0,3}(#{1,4})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$`)

func scanHeadingLevels(content string, extended bool) []documentHeading {
	pattern := headingPattern
	if extended {
		pattern = mapHeadingPattern
	}
	parent3 := ""
	var legacy []documentHeading
	legacyAt := 0
	reserved := map[string]bool{}
	if extended {
		legacy = scanHeadings(content)
		for _, h := range legacy {
			reserved[h.Anchor] = true
		}
	}
	headings := []documentHeading{}
	seen := map[string]bool{}
	nextSuffix := map[string]int{}
	parent, fence := "", ""
	for start := 0; start < len(content); {
		end := len(content)
		if n := strings.IndexAny(content[start:], "\r\n"); n >= 0 {
			end = start + n
		}
		next := end
		if next < len(content) {
			next++
			if content[end] == '\r' && next < len(content) && content[next] == '\n' {
				next++
			}
		}
		line := content[start:end]
		trimmed := strings.TrimLeft(line, " ")
		inFence := fence != ""
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			marker := trimmed[:1]
			n := len(trimmed) - len(strings.TrimLeft(trimmed, marker))
			if fence == "" {
				fence = strings.Repeat(marker, n)
			} else if strings.HasPrefix(trimmed, fence) && strings.TrimSpace(strings.TrimLeft(trimmed, marker)) == "" {
				fence = ""
			}
			inFence = true
		}
		// Cheap prefilter for headingPattern's `^ {0,3}#`: most lines are body text.
		if !inFence && len(line)-len(trimmed) <= 3 && strings.HasPrefix(trimmed, "#") {
			if match := pattern.FindStringSubmatch(strings.TrimRight(line, " \t")); match != nil {
				if len(headings) == 0 && normalize(content[:start]) != "" {
					seen["_preamble"] = true
				}
				title := strings.Join(strings.Fields(match[2]), " ")
				key := title
				if explicit := explicitKeyPattern.FindStringSubmatch(strings.TrimSpace(match[2])); explicit != nil {
					key, title = explicit[1], explicit[2]
				} else if len(match[1]) == 4 && parent3 != "" {
					key = parent3 + " / " + key
				} else if len(match[1]) == 3 && parent != "" {
					key = parent + " / " + key
				}
				base := key
				if extended && len(match[1]) != 4 {
					key = legacy[legacyAt].Anchor
					legacyAt++
				} else {
					for n := max(2, nextSuffix[base]); seen[key] || reserved[key]; n++ {
						key = base + " (" + strconv.Itoa(n) + ")"
						nextSuffix[base] = n + 1
					}
				}
				seen[key] = true
				if len(match[1]) < 3 {
					parent = key
					parent3 = key
				} else if len(match[1]) == 3 {
					parent3 = key
				}
				headings = append(headings, documentHeading{Heading: Heading{strings.Clone(key), strings.Clone(title), len(match[1])}, start: start, bodyStart: next, ownEnd: len(content), end: len(content), line: line})
			}
		}
		start = next
	}
	var next [5]int
	for i := range next {
		next[i] = len(content)
	}
	for i := len(headings) - 1; i >= 0; i-- {
		if i+1 < len(headings) {
			headings[i].ownEnd = headings[i+1].start
		}
		level := headings[i].Level
		headings[i].end = next[level]
		for j := level; j < len(next); j++ {
			next[j] = headings[i].start
		}
	}
	return headings
}

func Index(content string) ([]Heading, error) {
	if err := validate(content); err != nil {
		return nil, err
	}
	out := []Heading{}
	for _, h := range scanHeadings(content) {
		out = append(out, h.Heading)
	}
	return out, nil
}

func exactMatchingHeadings(headings []documentHeading, query string) []int {
	exact := []int{}
	for i, h := range headings {
		if h.Anchor == query || h.Title == query {
			exact = append(exact, i)
		}
	}
	return exact
}

// Reads prefer exact matches across the entire scope, then case-insensitive substrings.
func matchingHeadings(headings []documentHeading, query string) []int {
	query = strings.TrimSpace(query)
	if exact := exactMatchingHeadings(headings, query); len(exact) > 0 {
		return exact
	}
	partial := []int{}
	query = strings.ToLower(query)
	for i, h := range headings {
		if strings.Contains(strings.ToLower(h.Anchor), query) || strings.Contains(strings.ToLower(h.Title), query) {
			partial = append(partial, i)
		}
	}
	return partial
}

func MergeSection(before, query, replacement string, deleting bool) (string, error) {
	query = strings.TrimSpace(query)
	if query == "" || strings.ContainsAny(query, "\r\n\x00") || deleting && replacement != "" {
		return "", &Error{"invalid_request"}
	}
	if err := validate(before); err != nil {
		return "", err
	}
	if err := validate(replacement); err != nil {
		return "", err
	}
	headings := scanHeadings(before)
	matches := exactMatchingHeadings(headings, query)
	if len(matches) > 1 {
		return "", &Error{"baseline_section_ambiguous"}
	}
	if deleting && len(matches) == 0 {
		return "", &Error{"baseline_section_not_found"}
	}
	start, end, level, heading := len(before), len(before), 2, "## "+query
	if len(matches) == 1 {
		h := headings[matches[0]]
		start, end, level, heading = h.start, h.end, h.Level, h.line
	}
	if !deleting {
		replacement = strings.TrimSpace(replacement)
		first, _, _ := strings.Cut(replacement, "\n")
		if headingPattern.FindStringSubmatch(strings.TrimSuffix(first, "\r")) == nil {
			replacement = heading + "\n" + replacement
		}
		inserted := scanHeadings(replacement)
		if len(matches) == 0 && len(inserted) > 0 {
			level = inserted[0].Level
		}
		// A local edit may contain descendants, but cannot introduce siblings or
		// change its root depth and silently absorb an untouched neighboring section.
		for i, h := range inserted {
			if i == 0 && h.Level != level || i > 0 && h.Level <= level {
				return "", &Error{"invalid_request"}
			}
		}
		if start == len(before) && before != "" && !strings.HasSuffix(before, "\n") {
			replacement = "\n" + replacement
		}
		replacement += "\n\n"
	}
	merged := before[:start] + replacement + before[end:]
	if err := validate(merged); err != nil {
		return "", err
	}
	return merged, nil
}

type PageContent struct {
	Slug    string
	Content string
}

type SectionSlice struct {
	Page string `json:"page"`
	Heading
	ContentMarkdown string `json:"content_markdown"`
}

type ReferencedSection struct {
	Page string `json:"page"`
	Heading
	Definition string `json:"definition"`
	Why        string `json:"why"`
}

type Slice struct {
	Sections           []SectionSlice      `json:"sections"`
	ReferencedSections []ReferencedSection `json:"referenced_sections"`
}

var whyPattern = regexp.MustCompile(`(?i)^(?:#{1,6}[ \t]+)?(?:[-*][ \t]+)?(?:\*\*)?(?:为什么这样规定|为什么|原因|理由|why|rationale)(?:\*\*)?(?:[ \t]*[：:][ \t]*(?:\*\*)?[ \t]*|[ \t]+|$)(.*)$`)

func paragraph(body string) string {
	return strings.SplitN(strings.TrimSpace(normalize(body)), "\n\n", 2)[0]
}

func sectionWhy(body string) string {
	lines := strings.Split(normalize(body), "\n")
	for i, line := range lines {
		if m := whyPattern.FindStringSubmatch(strings.TrimSpace(line)); m != nil {
			return paragraph(m[1] + "\n" + strings.Join(lines[i+1:], "\n"))
		}
	}
	return ""
}

func ReadSections(pages []PageContent, page, query string) (Slice, error) {
	wikiPages := make([]WikiPageContent, 0, len(pages))
	for _, p := range pages {
		wikiPages = append(wikiPages, WikiPageContent{Slug: p.Slug, Content: p.Content})
	}
	return ReadWikiSections(wikiPages, page, []string{query})
}

func ReadWikiSections(pages []WikiPageContent, page string, queries []string) (Slice, error) {
	out := Slice{Sections: []SectionSlice{}, ReferencedSections: []ReferencedSection{}}
	if page != "" {
		idx := NewWikiIndex(pages)
		for _, p := range pages {
			if p.Slug == page {
				return idx.ReadPageSections(page, p.Content, queries)
			}
		}
		return out, &Error{"baseline_section_not_found"}
	}
	type located struct {
		page, content string
		documentHeading
	}
	all, scope := []located{}, []documentHeading{}
	scopeIDs := []int{}
	for _, c := range pages {
		if err := validate(c.Content); err != nil {
			return out, err
		}
		for _, h := range scanHeadingLevels(c.Content, true) {
			all = append(all, located{c.Slug, c.Content, h})
			if page == "" || page == c.Slug {
				scope = append(scope, h)
				scopeIDs = append(scopeIDs, len(all)-1)
			}
		}
	}
	matches := []int{}
	seenMatches := map[int]bool{}
	for _, query := range queries {
		if strings.TrimSpace(query) == "" {
			return out, &Error{"invalid_request"}
		}
		found := matchingHeadings(scope, query)
		if len(found) == 0 {
			return out, &Error{"baseline_section_not_found"}
		}
		for _, i := range found {
			if !seenMatches[i] {
				seenMatches[i] = true
				matches = append(matches, i)
			}
		}
	}
	selected := map[int]bool{}
	idx := NewWikiIndex(pages)
	refs := map[string]bool{}
	for _, match := range matches {
		i := scopeIDs[match]
		s := all[i]
		out.Sections = append(out.Sections, SectionSlice{s.page, s.Heading, s.content[s.start:s.end]})
		for _, raw := range ExtractWikiLinks(s.content[s.bodyStart:s.end]) {
			link := idx.ResolveWikiLink(idx.PageIndex(s.page), raw)
			if link.Kind == "page" && link.State == "resolved" {
				refs[link.TargetSlug+"\x00"+link.SectionAnchor] = true
			}
		}
		for j, other := range all {
			if other.page == s.page && other.start >= s.start && other.start < s.end {
				selected[j] = true
			}
		}
	}
	for i, s := range all {
		if selected[i] {
			continue
		}
		if refs[s.page+"\x00"+s.Anchor] {
			out.ReferencedSections = append(out.ReferencedSections, ReferencedSection{s.page, s.Heading, strings.Clone(truncateWikiRunes(paragraph(s.content[s.bodyStart:s.ownEnd]), 240)), strings.Clone(truncateWikiRunes(sectionWhy(s.content[s.bodyStart:s.end]), 240))})
		}
	}
	return out, nil
}

// ReadPageSections scans only the selected page; target definitions and link resolution
// use the immutable project index, including after StripBodies.
func (idx *WikiIndex) ReadPageSections(page, content string, queries []string) (Slice, error) {
	out := Slice{Sections: []SectionSlice{}, ReferencedSections: []ReferencedSection{}}
	if err := validate(content); err != nil {
		return out, err
	}
	headings := scanHeadingLevels(content, true)
	seen := map[int]bool{}
	for _, query := range queries {
		if strings.TrimSpace(query) == "" {
			return out, &Error{"invalid_request"}
		}
		matches := matchingHeadings(headings, query)
		if len(matches) == 0 {
			return out, &Error{"baseline_section_not_found"}
		}
		for _, i := range matches {
			if !seen[i] {
				seen[i] = true
				h := headings[i]
				out.Sections = append(out.Sections, SectionSlice{page, h.Heading, content[h.start:h.end]})
			}
		}
	}
	selected := SectionScopeAnchors(content, out.Sections)
	refs := map[string]bool{}
	for _, section := range out.Sections {
		for _, raw := range ExtractWikiLinks(section.ContentMarkdown) {
			link := idx.ResolveWikiLink(idx.PageIndex(page), raw)
			if link.Kind != "page" || link.State != "resolved" || link.SectionAnchor == "" || link.TargetSlug == page && selected[link.SectionAnchor] {
				continue
			}
			refs[link.TargetSlug+"\x00"+link.SectionAnchor] = true
		}
	}
	for _, p := range idx.Pages {
		for _, target := range idx.Map(p.Slug).Sections {
			if refs[p.Slug+"\x00"+target.Anchor] && len(out.ReferencedSections) < 20 {
				out.ReferencedSections = append(out.ReferencedSections, ReferencedSection{p.Slug, target.Heading, target.definition, target.why})
			}
		}
	}
	return out, nil
}

func SectionScopeAnchors(content string, sections []SectionSlice) map[string]bool {
	if len(sections) == 0 {
		return map[string]bool{}
	}
	selected := map[string]bool{}
	for _, s := range sections {
		selected[s.Anchor] = true
	}
	out := map[string]bool{}
	scopeLevel := 0
	for _, h := range scanHeadingLevels(content, true) {
		if scopeLevel != 0 && h.Level <= scopeLevel {
			scopeLevel = 0
		}
		if selected[h.Anchor] && scopeLevel == 0 {
			scopeLevel = h.Level
		}
		if scopeLevel != 0 {
			out[h.Anchor] = true
		}
	}
	return out
}

// SectionSubtree returns a section's markdown including descendants; section
// writes compare it byte-for-byte when deciding orthogonal auto-rebase.
func SectionSubtree(content, query string) (string, error) {
	query = strings.TrimSpace(query)
	if query == "" {
		return "", &Error{"invalid_request"}
	}
	if err := validate(content); err != nil {
		return "", err
	}
	matches := exactMatchingHeadings(scanHeadings(content), query)
	if len(matches) > 1 {
		return "", &Error{"baseline_section_ambiguous"}
	}
	if len(matches) == 0 {
		return "", &Error{"baseline_section_not_found"}
	}
	h := scanHeadings(content)[matches[0]]
	return content[h.start:h.end], nil
}
