package clauses

import (
	"crypto/sha256"
	"fmt"
	"slices"
	"strings"
	"unicode"

	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
)

type Section struct {
	Key, Title, Hash, BodyHash string
	Anchor, Body               string
	Level, Position            int
	Explicit                   bool
}

// EditKind lets a hint request a fresh contract, never certify equivalence.
// A retired draft can still be visible on the page after activation. Only
// the matching ledger version can pass on its semantics, even for receipts.
func (s Section) EditKind(previous Section, basisHash, hint string, verifiedReceipt bool) string {
	if basisHash == "" || previous.Hash != basisHash {
		return "contract_change"
	}
	if verifiedReceipt {
		return "fact_sync"
	}
	if hint == "contract_change" || previous.Level != s.Level ||
		!sameMarkdown(previous.Title, s.Title) || !sameMarkdown(previous.Body, s.Body) {
		return "contract_change"
	}
	return "editorial"
}

func sameMarkdown(a, b string) bool {
	a, b = strings.ReplaceAll(a, "\r\n", "\n"), strings.ReplaceAll(b, "\r\n", "\n")
	return a == b || slices.Equal(markdownParts(a), markdownParts(b))
}

// Alternate literal source and plain prose. Walk only document and list
// containers so list markers, indentation, fences and links stay literal.
func markdownParts(body string) []string {
	src := []byte(body)
	doc := engineering.ParseWikiMarkdown(src)
	var parts []string
	start := 0
	ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering || n == doc || n.Kind() == ast.KindList || n.Kind() == ast.KindListItem {
			return ast.WalkContinue, nil
		}
		// Goldmark uses text blocks for tight lists and paragraphs for loose ones.
		if n.Kind() != ast.KindParagraph && n.Kind() != ast.KindTextBlock {
			return ast.WalkSkipChildren, nil
		}
		if prose, ok := plainProse(n, src); ok {
			lines := n.Lines()
			literal := body[start:lines.At(0).Start]
			if n.Parent() == doc {
				literal = strings.Trim(literal, "\n")
			}
			parts = append(parts, literal, prose)
			start = lines.At(lines.Len() - 1).Stop
		}
		return ast.WalkSkipChildren, nil
	})
	return append(parts, strings.TrimLeft(body[start:], "\n"))
}

func plainProse(block ast.Node, src []byte) (string, bool) {
	var prose strings.Builder
	plain := block.HasChildren()
	ast.Walk(block, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering || node == block || node.Kind() == ast.KindEmphasis {
			return ast.WalkContinue, nil
		}
		t, ok := node.(*ast.Text)
		if !ok || t.HardLineBreak() {
			plain = false
			return ast.WalkStop, nil
		}
		prose.Write(t.Segment.Value(src))
		if t.SoftLineBreak() {
			prose.WriteByte(' ')
		}
		return ast.WalkContinue, nil
	})
	return strings.Join(strings.Fields(prose.String()), " "), plain
}

// Renames identifies implicit headings that keep their position and body.
func Renames(previous, next []Section) map[string]string {
	slots := map[[2]int]Section{}
	for _, p := range previous {
		slots[[2]int{p.Level, p.Position}] = p
	}
	keys := map[string]bool{}
	for _, n := range next {
		keys[n.Key] = true
	}
	renames := map[string]string{}
	for _, n := range next {
		p := slots[[2]int{n.Level, n.Position}]
		if !n.Explicit && !p.Explicit && p.BodyHash == n.BodyHash && !keys[p.Key] {
			renames[n.Key] = p.Key
		}
	}
	return renames
}

func explicit(title string) (string, string, bool) {
	if !strings.HasPrefix(title, "[") {
		return "", title, false
	}
	key, name, ok := strings.Cut(title[1:], "]")
	prefix, suffix, dash := strings.Cut(key, "-")
	if !ok || !dash || prefix == "" || suffix == "" || len([]rune(suffix)) > 64 {
		return "", title, false
	}
	for _, r := range prefix {
		if !unicode.IsLetter(r) && !unicode.IsNumber(r) && r != '_' {
			return "", title, false
		}
	}
	return key, strings.TrimSpace(name), true
}

var markdown = goldmark.New()

// Only root ATX headings own clauses. Stop before the next heading so a
// child edit cannot silently change its parent's contract.
func Sections(page, content string) []Section {
	content = content[engineering.ParseFrontmatter(content).EndOffset:]
	src := []byte(content)
	root := markdown.Parser().Parse(text.NewReader(src))
	var out []Section
	var start int
	finish := func(end int) {
		if len(out) == 0 {
			return
		}
		s := &out[len(out)-1]
		s.Body = strings.TrimSpace(content[start:end])
		s.BodyHash = fmt.Sprintf("%x", sha256.Sum256([]byte(s.Body)))
		s.Hash = fmt.Sprintf("%x", sha256.Sum256([]byte(s.Title+"\n"+s.BodyHash)))
	}
	seen := map[string]int{}
	var positions [4]int
	parent := ""
	for n := root.FirstChild(); n != nil; n = n.NextSibling() {
		h, ok := n.(*ast.Heading)
		if !ok || h.Level > 3 || h.Lines().Len() == 0 {
			continue
		}
		line := h.Lines().At(0)
		offset := strings.LastIndexByte(content[:line.Start], '\n') + 1
		if !strings.HasPrefix(strings.TrimSpace(content[offset:line.Start]), "#") {
			continue
		}
		finish(offset)
		start = line.Stop
		if end := strings.IndexByte(content[start:], '\n'); end >= 0 {
			start += end + 1
		} else {
			start = len(content)
		}
		title := strings.TrimSpace(string(line.Value(src)))
		key, title, hasKey := explicit(title)
		if !hasKey {
			key = strings.Join(strings.Fields(title), " ")
			if h.Level == 3 && parent != "" {
				key = parent + " / " + key
			}
		}
		if h.Level < 3 {
			parent = key
		}
		if !hasKey {
			key = page + "#" + key
		}
		seen[key]++
		if seen[key] > 1 {
			key = fmt.Sprintf("%s (%d)", key, seen[key])
		}
		positions[h.Level]++
		out = append(out, Section{Key: key, Anchor: strings.TrimPrefix(key, page+"#"), Title: title, Level: h.Level, Position: positions[h.Level], Explicit: hasKey})
	}
	finish(len(content))
	return out
}

// Replace only the selected clause's own body. Neither a nested section nor
// a heading in the proposed body can silently change a second contract.
func ChangeBody(page, content, section, body string) (string, error) {
	merged, err := engineering.EditSectionBody(content, section, func(string) string {
		return "\n" + strings.TrimSpace(body) + "\n\n"
	})
	if err != nil {
		return "", err
	}
	before, after := Sections(page, content), Sections(page, merged)
	invalid := &engineering.Error{Code: "wiki_agent_single_clause_required"}
	if len(before) != len(after) {
		return "", invalid
	}
	found := false
	for i, c := range before {
		found = found || c.Anchor == section
		if c.Key != after[i].Key || (c.Anchor != section && c.Hash != after[i].Hash) {
			return "", invalid
		}
	}
	if !found {
		return "", invalid
	}
	return merged, nil
}

// A fact is a server-rendered receipt, never free-form text supplied by a model.
func DeliveryReceipt(content, section, issue, pr string, number int32) (string, error) {
	receipt := fmt.Sprintf("> Delivery · Issue %s · merged PR #%d (%s)", issue, number, pr)
	return engineering.EditSectionBody(content, section, func(body string) string {
		for line := range strings.SplitSeq(body, "\n") {
			if strings.TrimSpace(line) == receipt {
				return body
			}
		}
		return "\n" + receipt + "\n\n" + body
	})
}
