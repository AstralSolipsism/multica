package clauses

import (
	"crypto/sha256"
	"fmt"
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

func (s Section) HashWithTitle(title string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(title+"\n"+s.BodyHash)))
}

// EditKind is shared by unsaved previews and the clause ledger. A title-only
// rename keeps the previous semantic version unless the editor says otherwise.
func (s Section) EditKind(previousHash, previousTitle, hint string) string {
	if previousHash == "" {
		return "contract_change"
	}
	if hint != "" {
		return hint
	}
	if previousHash == s.HashWithTitle(previousTitle) {
		return "editorial"
	}
	return "contract_change"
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
		s.Hash = s.HashWithTitle(s.Title)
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
