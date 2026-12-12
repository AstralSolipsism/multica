package engineering

import (
	"regexp"
	"strings"
	"unicode"

	"gopkg.in/yaml.v3"
)

type FrontmatterProperty struct {
	Key    string
	Values []string
}

type Frontmatter struct {
	EndOffset  int
	Tags       []string
	Aliases    []string
	Properties []FrontmatterProperty
}

var frontmatterOpen = regexp.MustCompile(`^---[ \t]*\r?\n`)
var frontmatterClose = regexp.MustCompile(`(?m)^---[ \t]*(?:\r?\n|$)`)

func emptyFrontmatter() Frontmatter {
	return Frontmatter{Tags: []string{}, Aliases: []string{}, Properties: []FrontmatterProperty{}}
}

// ParseFrontmatter recognizes only a mapping at byte zero (after an optional
// BOM). EndOffset always refers to the original source, including the closer.
func ParseFrontmatter(content string) Frontmatter {
	out := emptyFrontmatter()
	start := 0
	if strings.HasPrefix(content, "\uFEFF") {
		start = len("\uFEFF")
	}
	open := frontmatterOpen.FindStringIndex(content[start:])
	if open == nil || open[0] != 0 {
		return out
	}
	bodyStart := start + open[1]
	searchEnd := min(len(content), 65536)
	if bodyStart > searchEnd {
		return out
	}
	close := frontmatterClose.FindStringIndex(content[bodyStart:searchEnd])
	if close == nil {
		return out
	}
	bodyEnd := bodyStart + close[0]
	endOffset := bodyStart + close[1]

	var document yaml.Node
	if err := yaml.Unmarshal([]byte(content[bodyStart:bodyEnd]), &document); err != nil || len(document.Content) > 1 {
		return emptyFrontmatter()
	}
	var mapping *yaml.Node
	if len(document.Content) == 1 {
		mapping = document.Content[0]
		if mapping.Kind != yaml.MappingNode {
			return emptyFrontmatter()
		}
	}
	out.EndOffset = endOffset
	if mapping == nil {
		return out
	}
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		key, value := mapping.Content[i].Value, mapping.Content[i+1]
		switch key {
		case "tags":
			out.Tags = frontmatterTags(value)
		case "aliases":
			out.Aliases = frontmatterStrings(value, false)
		default:
			if strings.HasPrefix(key, "labrastro_") {
				continue
			}
			values, ok := frontmatterPropertyValues(value)
			if ok {
				out.Properties = append(out.Properties, FrontmatterProperty{Key: key, Values: values})
			}
		}
	}
	return out
}

func frontmatterScalarValues(value *yaml.Node, splitTags bool) ([]string, bool) {
	if value.Kind == yaml.ScalarNode {
		if value.Tag == "!!null" {
			return nil, false
		}
		if splitTags {
			return strings.FieldsFunc(value.Value, func(r rune) bool { return r == ',' || unicode.IsSpace(r) }), true
		}
		return []string{value.Value}, true
	}
	if value.Kind != yaml.SequenceNode {
		return nil, false
	}
	values := []string{}
	for _, item := range value.Content {
		if item.Kind != yaml.ScalarNode || item.Tag == "!!null" {
			return nil, false
		}
		values = append(values, item.Value)
	}
	return values, true
}

func frontmatterPropertyValues(value *yaml.Node) ([]string, bool) {
	values, ok := frontmatterScalarValues(value, false)
	return values, ok && len(values) > 0
}

func frontmatterStrings(value *yaml.Node, splitTags bool) []string {
	values, ok := frontmatterScalarValues(value, splitTags)
	if !ok {
		return []string{}
	}
	out := []string{}
	seen := map[string]bool{}
	for _, value := range values {
		value = strings.TrimSpace(value)
		if splitTags {
			value = strings.TrimSpace(strings.Trim(value, "#"))
		}
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		out = append(out, value)
	}
	return out
}

func frontmatterTags(value *yaml.Node) []string {
	return frontmatterStrings(value, true)
}
