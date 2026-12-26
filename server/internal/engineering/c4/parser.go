// Package c4 derives views and model changes from immutable Wiki revisions.
package c4

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/yuin/goldmark/ast"
)

type Diagnostic struct {
	PageSlug string `json:"page_slug"`
	Line     int    `json:"line"`
	Column   int    `json:"column"`
	Code     string `json:"code"`
	Message  string `json:"message"`
}

type Element struct {
	ID          string          `json:"id"`
	Parent      string          `json:"parent,omitempty"`
	Kind        string          `json:"kind"`
	Title       string          `json:"title"`
	Tags        []string        `json:"tags"`
	Metadata    map[string]any  `json:"metadata"`
	Summary     json.RawMessage `json:"summary,omitempty"`
	Description json.RawMessage `json:"description,omitempty"`
	Technology  string          `json:"technology,omitempty"`
	Links       json.RawMessage `json:"links,omitempty"`
}

type Edge struct {
	Source     string         `json:"source"`
	Target     string         `json:"target"`
	Label      string         `json:"label"`
	Relations  []string       `json:"relations,omitempty"`
	Tags       []string       `json:"tags,omitempty"`
	Metadata   map[string]any `json:"metadata,omitempty"`
	Technology string         `json:"technology,omitempty"`
}

func contains(parent, child string) bool {
	return parent == child || strings.HasPrefix(child, parent+".")
}

// SameBranch reports whether either FQN contains the other, including equality.
func SameBranch(a, b string) bool {
	return contains(a, b) || contains(b, a)
}

// ProjectsTo matches a concrete relationship to its directed view edge.
// Overlapping subtrees cannot identify an aggregate unambiguously.
func (e Edge) ProjectsTo(source, target string) bool {
	if e.Source == source && e.Target == target {
		return true
	}
	return contains(source, e.Source) && contains(target, e.Target) && !SameBranch(source, target)
}

type Node struct {
	ID         string `json:"id"`
	Element    string `json:"element"`
	Title      string `json:"title"`
	Parent     string `json:"parent,omitempty"`
	NavigateTo string `json:"navigate_to,omitempty"`
}

type View struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Scope string `json:"scope,omitempty"`
	Nodes []Node `json:"nodes"`
	Edges []Edge `json:"edges"`
}

type Revision struct {
	PageID     string `json:"page_id,omitempty"`
	PageSlug   string `json:"page_slug"`
	RevisionID string `json:"revision_id,omitempty"`
	Number     int32  `json:"revision_number"`
	Latest     int32  `json:"latest_revision_number"`
	Stale      bool   `json:"is_stale_render"`
	SHA        string `json:"source_sha256"`
}

type C4CanvasModel struct {
	Revision
	Elements    []Element    `json:"elements"`
	Edges       []Edge       `json:"edges"`
	Views       []View       `json:"views"`
	Diagnostics []Diagnostic `json:"diagnostics"`
	Source      string       `json:"-"`
}

type origin struct{ line, column int }

// Multiple fences share one page model. Record each segment's location instead
// of assuming that all code starts in column one or in a single section.
func extract(markdown string) (string, []origin) {
	markdown = strings.ReplaceAll(markdown, "\r\n", "\n")
	data := []byte(markdown)
	var source strings.Builder
	var origins []origin
	line, previous := 1, 0
	engineering.WalkWikiCode(markdown, func(language string, block *ast.FencedCodeBlock, base int) {
		if language != "likec4" && language != "c4" {
			return
		}
		for i := 0; i < block.Lines().Len(); i++ {
			segment := block.Lines().At(i)
			start := base + segment.Start
			line += strings.Count(markdown[previous:start], "\n")
			previous = start
			prefix := markdown[strings.LastIndexByte(markdown[:start], '\n')+1 : start]
			value := strings.TrimSuffix(string(segment.Value(data[base:])), "\n")
			if i == 0 {
				value = strings.TrimPrefix(value, "\ufeff")
			}
			origins = append(origins, origin{line, 1 + utf8.RuneCountInString(prefix)})
			source.WriteString(value)
			source.WriteByte('\n')
		}
	})
	if len(origins) == 0 {
		return "", nil
	}
	return strings.TrimRight(source.String(), "\n") + "\n", origins
}

func sourceSHA(source string) string {
	if source == "" {
		return ""
	}
	return fmt.Sprintf("%x", sha256.Sum256([]byte(source)))
}

// SameSource compares normalized fences without occupying the compiler.
func (r Revision) SameSource(markdown string) bool {
	source, _ := extract(markdown)
	return r.SHA == sourceSHA(source)
}

func Parse(ctx context.Context, revision Revision, markdown string) (C4CanvasModel, error) {
	source, origins := extract(markdown)
	revision.Stale = revision.Number > 0 && revision.Number < revision.Latest
	revision.SHA = sourceSHA(source)
	m := C4CanvasModel{Revision: revision, Source: source, Elements: []Element{}, Edges: []Edge{}, Views: []View{}, Diagnostics: []Diagnostic{}}
	if source == "" {
		return m, nil
	}
	if err := worker.compile(ctx, source, &m); err != nil {
		return m, err
	}
	for i := range m.Diagnostics {
		d := &m.Diagnostics[i]
		pos := origins[min(d.Line, len(origins)-1)]
		d.Line = pos.line
		d.Column += pos.column
		d.PageSlug = m.PageSlug
	}
	return m, nil
}
