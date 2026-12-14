package engineering

import (
	"regexp"
	"strings"
	"unicode"

	"gopkg.in/yaml.v3"
)

type Frontmatter struct {
	EndOffset int
	Tags      []string
	Aliases   []string
}

var frontmatterOpen = regexp.MustCompile(`^---[ \t]*\r?\n`)
var frontmatterClose = regexp.MustCompile(`(?m)^---[ \t]*(?:\r?\n|$)`)

func emptyFrontmatter() Frontmatter {
	return Frontmatter{Tags: []string{}, Aliases: []string{}}
}

// ParseFrontmatter recognizes only a mapping at byte zero (after an optional
// BOM). EndOffset always refers to the original source, including the closer.
func ParseFrontmatter(content string) Frontmatter {
	out := emptyFrontmatter()
	mapping, endOffset := splitWikiFrontmatter(content, 65536)
	out.EndOffset = endOffset
	if endOffset == 0 {
		return out
	}
	seenKeys := make(map[string]bool, len(mapping.Content)/2)
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		key, value := mapping.Content[i].Value, mapping.Content[i+1]
		if seenKeys[key] {
			return emptyFrontmatter()
		}
		seenKeys[key] = true
		switch key {
		case "tags":
			out.Tags = frontmatterTags(value)
		case "aliases":
			out.Aliases = frontmatterStrings(value, false)
		}
	}
	return out
}

// splitWikiFrontmatter locates the original YAML span and parses its mapping.
func splitWikiFrontmatter(content string, limit int) (*yaml.Node, int) {
	start := 0
	if strings.HasPrefix(content, "\uFEFF") {
		start = len("\uFEFF")
	}
	open := frontmatterOpen.FindStringIndex(content[start:])
	if open == nil || open[0] != 0 {
		return nil, 0
	}
	bodyStart := start + open[1]
	searchEnd := min(len(content), limit)
	if bodyStart > searchEnd {
		return nil, 0
	}
	close := frontmatterClose.FindStringIndex(content[bodyStart:searchEnd])
	if close == nil {
		return nil, 0
	}
	bodyEnd := bodyStart + close[0]
	endOffset := bodyStart + close[1]

	var document yaml.Node
	if err := yaml.Unmarshal([]byte(content[bodyStart:bodyEnd]), &document); err != nil || len(document.Content) > 1 {
		return nil, 0
	}
	var mapping *yaml.Node
	if len(document.Content) == 1 {
		mapping = document.Content[0]
		if mapping.Kind != yaml.MappingNode {
			return nil, 0
		}
	}
	if mapping == nil {
		mapping = &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
	}
	return mapping, endOffset
}

func frontmatterStrings(value *yaml.Node, splitTags bool) []string {
	sequence := value.Kind == yaml.SequenceNode
	if value.Kind != yaml.ScalarNode && !sequence {
		return []string{}
	}
	items := []*yaml.Node{value}
	if sequence {
		items = value.Content
	}
	out := []string{}
	seen := map[string]bool{}
	for _, item := range items {
		if item.Kind != yaml.ScalarNode || item.Tag != "!!str" && item.Tag != "!!timestamp" {
			continue
		}
		parts := []string{item.Value}
		if splitTags && !sequence {
			parts = strings.FieldsFunc(item.Value, func(r rune) bool { return r == ',' || unicode.IsSpace(r) })
		}
		for _, part := range parts {
			part = strings.TrimSpace(part)
			if splitTags {
				part = strings.TrimSpace(strings.Trim(part, "#"))
			}
			if part == "" || seen[part] {
				continue
			}
			seen[part] = true
			out = append(out, part)
		}
	}
	return out
}

func frontmatterTags(value *yaml.Node) []string {
	return frontmatterStrings(value, true)
}
