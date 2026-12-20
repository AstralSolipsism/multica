package engineering

import (
	"strings"

	"github.com/yuin/goldmark/ast"
	east "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
)

var wikiReferenceKind = ast.NewNodeKind("WikiReference")

// Keep byte positions in the original source, even when the lookup key
// loses a backslash at a GFM table separator.
type wikiReference struct {
	ast.BaseInline
	inner text.Segment
	embed bool
}

func (*wikiReference) Kind() ast.NodeKind { return wikiReferenceKind }
func (n *wikiReference) Dump(source []byte, level int) {
	ast.DumpHelper(n, source, level, map[string]string{"Raw": string(n.inner.Value(source))}, nil)
}

func (n *wikiReference) inLink() bool {
	for parent := n.Parent(); parent != nil && parent.Type() == ast.TypeInline; parent = parent.Parent() {
		if parent.Kind() == ast.KindLink || parent.Kind() == ast.KindImage {
			return true
		}
	}
	return false
}

type wikiInlineParser struct{}

// Before the default link/image parser (200), after code spans (100).
var wikiInlines = parser.WithInlineParsers(util.Prioritized(wikiInlineParser{}, 150))

func (wikiInlineParser) Trigger() []byte { return []byte{'!', '['} }

func (wikiInlineParser) Parse(parent ast.Node, reader text.Reader, _ parser.Context) ast.Node {
	line, segment := reader.PeekLine()
	start := 0
	if line[0] == '!' {
		start++
	}
	length := wikiLinkLength(line[start:])
	if length <= 0 {
		if length < 0 && parent.Kind() == east.KindTableCell {
			// The cell stops before the delimiter (possibly with padding).
			// Leave the source to Markdown and keep the diagnostic on the cell.
			rest := reader.Source()[segment.Stop:]
			for len(rest) > 0 && (rest[0] == ' ' || rest[0] == '\t') {
				rest = rest[1:]
			}
			if len(rest) > 0 && rest[0] == '|' {
				parent.SetAttributeString("wiki-unclosed", segment.Start+start)
			}
		}
		return nil
	}
	reader.Advance(start + length)
	offset := segment.Start + start
	return &wikiReference{inner: text.NewSegment(offset+2, offset+length-2), embed: start == 1}
}

// A positive length consumes one [[...]], zero rejects the candidate, and
// -1 means that an otherwise valid opener reached the end of the inline scope.
func wikiLinkLength(line []byte) int {
	if len(line) < 2 || line[0] != '[' || line[1] != '[' {
		return 0
	}
	for i := 2; i < len(line); i++ {
		switch line[i] {
		case '[', '\r', '\n':
			return 0
		case ']':
			if i > 2 && i+1 < len(line) && line[i+1] == ']' {
				return i + 2
			}
			return 0
		}
	}
	return -1
}

func normalizeWikiLinkRaw(raw string) string {
	var out strings.Builder
	start := 0
	for i := 0; i+1 < len(raw); i++ {
		if raw[i] == '\\' && raw[i+1] == '|' {
			out.WriteString(raw[start:i])
			i++
			start = i
		}
	}
	if start == 0 {
		return raw
	}
	out.WriteString(raw[start:])
	return out.String()
}

func wikiTargetDisplay(raw string) (string, string) {
	for i := 0; i < len(raw); i++ {
		if raw[i] == '|' {
			return raw[:i], raw[i+1:]
		}
	}
	return raw, ""
}

func isMilestoneLink(target string) bool {
	number, found := strings.CutPrefix(target, "milestone:")
	if !found {
		number, found = strings.CutPrefix(target, "stage:")
	}
	if !found || number == "" || number[0] == '0' {
		return false
	}
	for i := 0; i < len(number); i++ {
		if number[i] < '0' || number[i] > '9' {
			return false
		}
	}
	return true
}
