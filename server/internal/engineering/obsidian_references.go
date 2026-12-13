package engineering

import (
	"cmp"
	"regexp"
	"slices"
	"strings"

	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
)

var vaultImage = regexp.MustCompile(`!\[([^\]\r\n]*)\]\((?:<([^>\r\n]+)>|([^\s)]+))(?:[ \t]+(?:"[^"]*"|'[^']*'))?\)`)
var vaultFenceSource = regexp.MustCompile(`(?:^|[ \t])src=(?:"([^"]+)"|'([^']+)'|([^\s]+))`)

type vaultEdit struct {
	start, end int
	value      string
}

// RewriteVaultReferences shares Wiki's Markdown parser exclusions so literal
// references in fenced, indented and inline code remain byte-for-byte intact.
// Only the src attribute on an HTML fence is eligible for a separate rewrite.
func RewriteVaultReferences(content string, wiki func(raw string, embedded bool) string, image func(target, display string) string, html func(target string) string) string {
	_, _, _, base := splitWikiFrontmatter(content, len(content))
	source := []byte(content[base:])
	doc := wikiMarkdownParser.Parser().Parse(text.NewReader(source))
	var excluded, edits []vaultEdit
	ast.Walk(doc, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		var lines *text.Segments
		switch node := node.(type) {
		case *ast.CodeBlock:
			lines = node.Lines()
		case *ast.HTMLBlock:
			lines = node.Lines()
		case *ast.FencedCodeBlock:
			lines = node.Lines()
			if node.Info != nil {
				info := node.Info.Segment
				excluded = append(excluded, vaultEdit{start: info.Start, end: info.Stop})
				if html != nil && string(node.Language(source)) == "html" {
					if match := vaultFenceSource.FindSubmatchIndex(info.Value(source)); match != nil {
						for i := 2; i < len(match); i += 2 {
							if match[i] >= 0 {
								start, end := info.Start+match[i], info.Start+match[i+1]
								if target := html(string(source[start:end])); target != "" {
									edits = append(edits, vaultEdit{start, end, target})
								}
								break
							}
						}
					}
				}
			}
		case *ast.CodeSpan:
			for child := node.FirstChild(); child != nil; child = child.NextSibling() {
				if child, ok := child.(*ast.Text); ok {
					excluded = append(excluded, vaultEdit{start: child.Segment.Start, end: child.Segment.Stop})
				}
			}
		}
		if lines != nil && lines.Len() > 0 {
			excluded = append(excluded, vaultEdit{start: lines.At(0).Start, end: lines.At(lines.Len() - 1).Stop})
		}
		return ast.WalkContinue, nil
	})
	eligible := func(start, end int) bool {
		escapes := 0
		for i := start - 1; i >= 0 && source[i] == '\\'; i-- {
			escapes++
		}
		return escapes%2 == 0 && !slices.ContainsFunc(excluded, func(span vaultEdit) bool {
			return start < span.end && span.start < end
		})
	}
	if wiki != nil {
		extractWikiReferences(string(source), func(raw string, offset int, embedded bool) {
			prefix := "[["
			start, end := offset, offset+len(raw)+4
			if embedded && offset > 0 {
				start--
				prefix = "!" + prefix
			}
			if end > len(source) || !eligible(start, end) || string(source[start:end]) != prefix+raw+"]]" {
				return
			}
			if replacement := wiki(raw, embedded); replacement != "" {
				edits = append(edits, vaultEdit{start, end, prefix + replacement + "]]"})
			}
		})
	}
	if image != nil {
		for _, match := range vaultImage.FindAllSubmatchIndex(source, -1) {
			if !eligible(match[0], match[1]) {
				continue
			}
			start, end := match[4], match[5]
			if start < 0 {
				start, end = match[6], match[7]
			}
			if replacement := image(string(source[start:end]), string(source[match[2]:match[3]])); replacement != "" {
				edits = append(edits, vaultEdit{match[0], match[1], replacement})
			}
		}
	}
	slices.SortFunc(edits, func(a, b vaultEdit) int { return cmp.Compare(a.start, b.start) })
	var out strings.Builder
	out.WriteString(content[:base])
	cursor := 0
	for _, edit := range edits {
		if edit.start < cursor {
			continue
		}
		out.Write(source[cursor:edit.start])
		out.WriteString(edit.value)
		cursor = edit.end
	}
	out.Write(source[cursor:])
	return out.String()
}

func VaultLinkTarget(target, display string) string {
	if display != "" {
		return target + "|" + display
	}
	return target
}

func VaultEmbed(target, display string) string {
	return "![[" + VaultLinkTarget(target, display) + "]]"
}
