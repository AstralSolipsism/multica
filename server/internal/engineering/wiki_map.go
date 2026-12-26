package engineering

import (
	"crypto/sha256"
	"fmt"
	"strings"
	"unicode/utf8"
)

type MapSection struct {
	Heading
	Bytes      int    `json:"bytes"`
	Tokens     int    `json:"tokens"`
	SHA        string `json:"-"`
	Summary    string `json:"summary"`
	Tables     int    `json:"tables"`
	CodeBlocks int    `json:"code_blocks"`
	Gates      int    `json:"gates"`
	C4         int    `json:"c4"`
	skeleton   string
	definition string
	why        string
	Links      []WikiLink `json:"links"`
	Inbound    int        `json:"inbound"`
}

func truncateWikiRunes(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	for i := range s {
		if n == 0 {
			return strings.Clone(s[:i])
		}
		n--
	}
	return s
}

func wikiMicroSummary(s string) string {
	if end := strings.IndexAny(s, "。！？!?"); end >= 0 {
		_, n := utf8.DecodeRuneInString(s[end:])
		s = s[:end+n]
	}
	if end := strings.Index(s, ". "); end >= 0 {
		s = s[:end+1]
	}
	return strings.Clone(truncateWikiRunes(s, 140))
}

func SectionOutline(content string) []MapSection {
	return sectionOutline(content, scanHeadingLevels(content, true))
}
func sectionOutline(content string, headings []documentHeading) []MapSection {
	out := make([]MapSection, 0, len(headings))
	for _, h := range headings {
		body := content[h.bodyStart:h.ownEnd]
		own := content[h.start:h.ownEnd]
		section := MapSection{Heading: h.Heading, Bytes: h.end - h.start, Tokens: (h.end - h.start + 3) / 4, SHA: fmt.Sprintf("%x", sha256.Sum256([]byte(own))), Links: []WikiLink{}}
		var intro, first, tableHeader, gate, fence, previous string
		for _, line := range strings.Split(body, "\n") {
			line = strings.TrimSpace(line)
			if len(line) >= 3 && (strings.HasPrefix(line, "```") || strings.HasPrefix(line, "~~~")) {
				if fence == "" {
					n := len(line) - len(strings.TrimLeft(line, line[:1]))
					fence = line[:n]
					section.CodeBlocks++
					info := strings.Fields(line[n:])
					if len(info) > 0 && (info[0] == "c4" || info[0] == "likec4" || strings.Contains(line[n:], ".c4")) {
						section.C4++
					}
				} else if strings.HasPrefix(line, fence) && strings.TrimSpace(strings.TrimLeft(line, fence[:1])) == "" {
					fence = ""
				}
				continue
			}
			if fence != "" {
				continue
			}
			if strings.HasPrefix(line, "> ") {
				if intro == "" && first == "" && previous == "" {
					intro = strings.TrimSpace(line[2:])
				}
				continue
			}
			if strings.Contains(line, "|") && strings.Contains(line, "---") && strings.Trim(line, "| :\t-") == "" && strings.Contains(previous, "|") {
				section.Tables++
				if tableHeader == "" {
					tableHeader = "表头[" + strings.Trim(previous, "| ") + "]"
				}
			}
			isGate := false
			for _, field := range gateFields {
				if strings.Contains(line, "**"+field) {
					section.Gates++
					isGate = true
					if gate == "" {
						gate = line
					}
					break
				}
			}
			if first == "" && line != "" && !strings.Contains(line, "|") && !isGate && !strings.HasPrefix(line, "#") && !strings.HasPrefix(line, "本节介绍") && !strings.HasPrefix(line, "本节说明") && !strings.HasPrefix(strings.ToLower(line), "this section describes") {
				first = line
			}
			previous = line
		}
		section.skeleton = strings.Clone(truncateWikiRunes(strings.TrimSpace(tableHeader+" "+gate), 350))
		summary := intro
		if summary == "" {
			summary = first
		}
		if summary == "" {
			summary = section.skeleton
		}
		if summary == "" {
			summary = h.Title
		}
		section.Summary = wikiMicroSummary(summary)
		section.definition = strings.Clone(truncateWikiRunes(paragraph(body), 240))
		section.why = strings.Clone(truncateWikiRunes(sectionWhy(content[h.bodyStart:h.end]), 240))
		out = append(out, section)
	}
	return out
}

type PageMap struct {
	Slug     string       `json:"slug"`
	Bytes    int          `json:"bytes"`
	Tokens   int          `json:"tokens"`
	Summary  string       `json:"summary"`
	Inbound  int          `json:"inbound"`
	Outbound int          `json:"outbound"`
	Sections []MapSection `json:"sections"`
	lead     bool
}

func (idx *WikiIndex) Map(slug string) PageMap {
	i := idx.PageIndex(slug)
	if i < 0 {
		return PageMap{Slug: slug}
	}
	p := PageMap{Slug: slug, Bytes: idx.sizes[i], Tokens: (idx.sizes[i] + 3) / 4, Summary: wikiMicroSummary(idx.excerpts[i]), lead: idx.leads[i], Inbound: len(idx.BacklinksFor(slug)), Sections: idx.outlines[i]}
	for _, link := range idx.LinksFor(i) {
		if link.Kind == "page" && link.State == "resolved" {
			p.Outbound++
		}
	}
	if p.Summary == "" && len(p.Sections) > 0 {
		p.Summary = p.Sections[0].Summary
	}
	return p
}

// AdoptsFirstSummary reports whether the first section speaks for the whole
// page: it is the H1 title section, or the page opens with no lead paragraph.
func (m PageMap) AdoptsFirstSummary() bool {
	return len(m.Sections) > 0 && (m.Sections[0].Level == 1 || !m.lead)
}

type ImpactNode struct {
	Slug       string `json:"slug"`
	Section    string `json:"section,omitempty"`
	Via        string `json:"via"`
	ViaSection string `json:"via_section,omitempty"`
	Depth      int    `json:"depth"`
	Snippet    string `json:"snippet"`
}

func (idx *WikiIndex) ImpactAnchors(slug, section string) map[string]bool {
	i := idx.PageIndex(slug)
	if section == "" || i < 0 {
		return nil
	}
	return sectionScopeAnchors(idx.outlines[i], []SectionSlice{{Anchor: section}})
}

func (idx *WikiIndex) Impact(slug, section string, depth int) []ImpactNode {
	nodes, _ := idx.ImpactPage(slug, section, depth)
	return nodes
}

// ImpactPage reports whether another distinct caller exists beyond the limit.
func (idx *WikiIndex) ImpactPage(slug, section string, depth int) ([]ImpactNode, bool) {
	out := []ImpactNode{}
	anchors := idx.ImpactAnchors(slug, section)
	queue := []ImpactNode{{Slug: slug, Section: section}}
	seen := map[string]bool{slug + "\x00" + section: true}
	for len(queue) > 0 {
		node := queue[0]
		queue = queue[1:]
		if node.Depth >= depth {
			continue
		}
		for _, link := range idx.BacklinksFor(node.Slug) {
			viaSection := node.Section
			if node.Depth == 0 && section != "" {
				if !anchors[link.SectionAnchor] {
					continue
				}
				viaSection = link.SectionAnchor
			} else if node.Section != "" && link.SectionAnchor != "" && link.SectionAnchor != node.Section {
				continue
			}
			key := link.Slug + "\x00" + link.SourceAnchor
			if link.Slug == slug || seen[key] {
				continue
			}
			if len(out) == 100 {
				return out, true
			}
			seen[key] = true
			next := ImpactNode{Slug: link.Slug, Section: link.SourceAnchor, Via: node.Slug, ViaSection: viaSection, Depth: node.Depth + 1, Snippet: link.Snippet}
			out = append(out, next)
			queue = append(queue, next)
		}
	}
	return out, false
}

// SummarySamples returns one bounded sample per content-addressed section.
func SummarySamples(content string) map[string]string {
	headings := scanHeadingLevels(content, true)
	sections := sectionOutline(content, headings)
	out := make(map[string]string, len(headings))
	for i, h := range headings {
		body := content[h.bodyStart:h.ownEnd]
		runes := []rune(body)
		skeleton := sections[i].skeleton
		prefix := truncateWikiRunes(strings.TrimSpace(h.Title+"\n"+skeleton), 498)
		sample := prefix + "\n" + string(runes[:min(1000, len(runes))])
		if len(runes) > 1000 {
			sample += "\n" + string(runes[max(1000, len(runes)-500):])
		}
		out[sections[i].SHA] = sample
	}
	return out
}
