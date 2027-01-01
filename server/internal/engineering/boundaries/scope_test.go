package boundaries

import (
	"slices"
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/c4"
)

func TestBoundaryScope(t *testing.T) {
	const repo = "github.com/org/app"
	rules := map[string]any{"boundaryRepositories": []string{"GitHub.com/Org/App", "git.example/team/sub/app"}, "boundaryRoots": []string{"./src", "lib"}}
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{Kind: "system", ID: "app", Metadata: rules},
		{ID: "api", Metadata: map[string]any{"path": "src/api", "test": "spec/order.go::TestOrder"}},
		{ID: "ui", Metadata: map[string]any{"path": []string{"assets/theme.css", "pkg:widgets"}}},
	}}
	check := func(id string, files ...File) Report {
		t.Helper()
		r, err := Check(model, id, "", files)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	api := File{Path: "src/api/cart.tsx"}
	out := File{Path: "src-tools/cart.tsx"}
	manifest := File{Path: "go.mod", Content: "module example.com/shop\n", ContextOnly: true}
	if r := check("github.com/other/app", api, manifest); r.Status != "not_applicable" || r.Reason != "repository_out_of_scope" || len(r.Findings) != 0 || !slices.Equal(r.ChangedPaths, []string{api.Path}) {
		t.Fatal(r)
	}
	if r := check("github.com/other/app", manifest); r.Status != "passed_with_unknowns" || r.Findings[0].Rule != "no_changed_files" {
		t.Fatal(r)
	}
	client := File{Path: "src-tools/client.ts", Imports: []Import{{Line: 1, Specifier: "./cart.tsx"}}}
	if r := check("git.example/team/sub/app", client, out); r.Status != "not_applicable" || r.Reason != "paths_out_of_scope" || len(r.Findings) != 0 {
		t.Fatal(r)
	}
	if r := check("", out); r.Uncovered != 3 || r.Findings[0].Rule != "missing_repository" || r.Findings[0].RecoveryAction == "" {
		t.Fatal(r)
	}
	if r := check(repo, api, File{Path: "lib/new.go", Content: "package lib\n"}, manifest); r.Uncovered != 2 || r.Findings[0].Rule != "incomplete_analysis" || r.Findings[1].Rule != "missing_path" {
		t.Fatal(r)
	}
	// Both directions across a root, including a target earlier in the patch.
	api.Imports = []Import{{Line: 1, Specifier: "../../assets/theme.css"}, {Line: 2, Resolved: "extra/util.ts"}}
	r := check(repo, out, File{Path: "extra/util.ts", Imports: []Import{}}, api,
		File{Path: "extra/client.ts", Imports: []Import{{Line: 1, Resolved: api.Path}}},
		File{Path: "assets/theme.css", Imports: []Import{}},
		File{Path: "widgets/package.json", Content: `{"name":"widgets"}`, ContextOnly: true},
		File{Path: "widgets/index.js", Imports: []Import{{Line: 1, Resolved: "assets/theme.css"}}})
	if r.Status != "violated" || r.Forbidden != 1 || r.Allowed != 1 || r.Unknown != 2 || r.Uncovered != 2 ||
		len(r.ChangedPaths) != 6 || !slices.Equal(r.ExcludedPaths, []string{out.Path}) {
		t.Fatal(r)
	}
	manifest.ContextOnly = false
	if r := check(repo, manifest, File{Path: "spec/order.go", Deleted: true}); r.Uncovered != 2 || len(r.ExcludedPaths) != 0 {
		t.Fatal(r)
	}
	if r := check(repo, File{Path: "go.work", ContextOnly: true, Content: "use (\n./src\n./peer\n)\n"},
		File{Path: "src/go.mod", ContextOnly: true, Content: "module shop\n"},
		File{Path: "peer/go.mod", Content: "module peer\n"}); r.Uncovered != 1 || r.Findings[0].Rule != "missing_path" {
		t.Fatal(r)
	}
	delete(rules, "boundaryRoots")
	if r := check(repo, out); r.Uncovered != 2 {
		t.Fatal(r)
	}
	delete(rules, "boundaryRepositories")
	if r := check("", out); r.Uncovered != 2 || r.Reason != "" {
		t.Fatal(r)
	}
	rules["boundaryRoots"] = []string{}
	if r := check(repo, out); r.Uncovered != 3 || r.Findings[0].Rule != "invalid_boundary_scope" {
		t.Fatal(r)
	}
}

func TestInvalidBoundaryScopeKeepsCoverage(t *testing.T) {
	for _, declaration := range []string{
		"boundaryRepositories ''",
		"boundaryRoots ['src', '']",
		"boundaryRoots '../src'",
		"boundaryRepositories 'org/app'",
		"boundaryRepositories 'github.com/org/app' } } other = system 'Second' { metadata { boundaryRoots 'src'",
	} {
		source := "specification { element system } model { app = system 'App' { metadata { " + declaration + " } } }"
		m, err := c4.Parse(t.Context(), c4.Revision{}, "```c4\n"+source+"\n```")
		if err != nil || len(m.Diagnostics) != 0 {
			t.Fatal(err, m.Diagnostics)
		}
		r, err := Check(&m, "github.com/other/app", "", []File{{Path: "other/x", Imports: []Import{}}})
		if err != nil || r.Status != "passed_with_unknowns" || r.Uncovered != 2 || r.Findings[0].Rule != "invalid_boundary_scope" || r.Findings[0].RecoveryAction == "" || r.Findings[1].Rule != "missing_path" {
			t.Fatal(declaration, r, err)
		}
	}
}
