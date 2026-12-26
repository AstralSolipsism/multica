package boundaries

import (
	"encoding/xml"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"path"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/mod/modfile"
)

// Imports is supplied by a native analyzer for languages without a built-in
// parser. A nil slice means no analysis, an empty array means no imports.
type File struct {
	Path        string   `json:"path"`
	Content     string   `json:"content,omitempty"`
	AddedLines  []int    `json:"added_lines"`
	Imports     []Import `json:"imports"`
	Tests       []string `json:"tests,omitempty"`
	ContextOnly bool     `json:"context_only,omitempty"`
	Deleted     bool     `json:"deleted,omitempty"`
	hunks       []hunk
}

type Import struct {
	Line      int    `json:"line"`
	Column    int    `json:"column,omitempty"`
	Specifier string `json:"specifier"`
	Resolved  string `json:"resolved,omitempty"`
	Dynamic   bool   `json:"dynamic,omitempty"`
}

func goImports(src string, start int) ([]Import, bool) {
	set := token.NewFileSet()
	offset := start - 1
	if start > 1 {
		src = "package fragment\n" + src
		offset--
	}
	f, err := parser.ParseFile(set, "", src, parser.ImportsOnly)
	if f == nil {
		return nil, false
	}
	var result []Import
	for _, imp := range f.Imports {
		spec, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			return result, false
		}
		pos := set.PositionFor(imp.Path.Pos(), false)
		result = append(result, Import{Line: offset + pos.Line, Column: pos.Column, Specifier: spec})
	}
	// Without the beginning of the file the hunk may be inside a grouped
	// import, a comment or a literal. Do not infer coverage from an empty AST.
	return result, err == nil && start == 1
}

func projectReferences(src string, start int) ([]Import, bool) {
	d := xml.NewDecoder(strings.NewReader(src))
	var result []Import
	for {
		line, column := d.InputPos()
		tok, err := d.Token()
		if err != nil {
			return result, err == io.EOF
		}
		element, ok := tok.(xml.StartElement)
		if !ok || element.Name.Local != "ProjectReference" {
			continue
		}
		for _, attr := range element.Attr {
			if attr.Name.Local == "Include" {
				result = append(result, Import{Line: start + line - 1, Column: column,
					Specifier: strings.ReplaceAll(attr.Value, "\\", "/"), Dynamic: strings.ContainsAny(attr.Value, "$%@*")})
			}
		}
	}
}

func (f File) imports() ([]Import, bool) {
	var parse func(string, int) ([]Import, bool)
	switch path.Ext(f.Path) {
	case ".go":
		parse = goImports
	case ".csproj":
		parse = projectReferences
	default:
		return f.Imports, f.Imports != nil
	}
	if f.Content != "" {
		return parse(f.Content, 1)
	}
	var result []Import
	complete := len(f.hunks) > 0
	for _, h := range f.hunks {
		imports, ok := parse(strings.Join(h.lines, "\n"), h.start)
		result = append(result, imports...)
		complete = complete && ok
	}
	return result, complete
}

func (f File) source() string {
	if f.Content == "" && len(f.hunks) == 1 && f.hunks[0].start == 1 {
		return strings.Join(f.hunks[0].lines, "\n")
	}
	return f.Content
}

func (f File) hasTest(name string) bool {
	if f.Deleted {
		return false
	}
	if name == "" {
		return f.Path != ""
	}
	tests := f.Tests
	if src := f.source(); path.Ext(f.Path) == ".go" && src != "" {
		tests = GoTestNames(f.Path, src)
	}
	return slices.Contains(tests, name)
}

// GoTestNames lets a worktree report unchanged test entry points without
// uploading the contents of the surrounding package.
func GoTestNames(filename, content string) []string {
	file, err := parser.ParseFile(token.NewFileSet(), filename, content, parser.SkipObjectResolution)
	if err != nil {
		return nil
	}
	var names []string
	for _, decl := range file.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && fn.Recv == nil && fn.Body != nil && fn.Name.IsExported() {
			names = append(names, fn.Name.Name)
		}
	}
	return names
}

type modules map[string]string

func (m modules) add(f File) {
	mod, err := modfile.Parse(f.Path, []byte(f.source()), nil)
	root := path.Dir(f.Path)
	m[root] = ""
	if err == nil && mod.Module != nil {
		m[root] = mod.Module.Mod.Path
	}
}

func (m modules) nearest(file string) (root, module string) {
	for dir := path.Dir(file); ; dir = path.Dir(dir) {
		if name, found := m[dir]; found || dir == "." {
			return dir, name
		}
	}
}
