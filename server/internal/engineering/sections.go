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
	frontmatterEnd := ParseFrontmatter(content).EndOffset
	for start := frontmatterEnd; start < len(content); {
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
				if len(headings) == 0 && normalize(content[frontmatterEnd:start]) != "" {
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
	selected := sectionScopeAnchors(headings, out.Sections)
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
	return sectionScopeAnchors(scanHeadingLevels(content, true), sections)
}

// Both source headings and cached map sections embed Heading.
func (h Heading) scopeHeading() Heading { return h }

func sectionScopeAnchors[T interface{ scopeHeading() Heading }](headings []T, sections []SectionSlice) map[string]bool {
	selected := map[string]bool{}
	for _, s := range sections {
		selected[s.Anchor] = true
	}
	out := map[string]bool{}
	scopeLevel := 0
	for _, item := range headings {
		h := item.scopeHeading()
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
	h, err := sectionBounds(content, query)
	if err != nil {
		return "", err
	}
	return content[h.start:h.end], nil
}

// EditSectionBody gives the editor only the section's own text, leaving
// the heading, children and siblings intact.
func EditSectionBody(content, query string, edit func(body string) string) (string, error) {
	h, err := sectionBounds(content, query)
	if err != nil {
		return "", err
	}
	body := edit(content[h.bodyStart:h.ownEnd])
	merged := content[:h.bodyStart] + body + content[h.ownEnd:]
	return merged, validate(merged)
}

func sectionBounds(content, query string) (documentHeading, error) {
	query = strings.TrimSpace(query)
	if query == "" {
		return documentHeading{}, &Error{"invalid_request"}
	}
	if err := validate(content); err != nil {
		return documentHeading{}, err
	}
	headings := scanHeadings(content)
	matches := exactMatchingHeadings(headings, query)
	if len(matches) > 1 {
		return documentHeading{}, &Error{"baseline_section_ambiguous"}
	}
	if len(matches) == 0 {
		return documentHeading{}, &Error{"baseline_section_not_found"}
	}
	h := headings[matches[0]]
	return h, nil
}
