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
		{ID: "tools", Metadata: map[string]any{"path": "pkg:example.com/shop/tools"}},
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
	if r := check(repo, File{Path: "tools/app.csproj", Content: "<Project>"}, out); r.Status != "passed_with_unknowns" || !slices.Equal(r.ExcludedPaths, []string{out.Path}) {
		t.Fatal(r)
	}
	if r := check("", out); r.Uncovered != 3 || r.Findings[0].Rule != "missing_repository" || r.Findings[0].RecoveryAction == "" {
		t.Fatal(r)
	}
	if r := check(repo, api, File{Path: "lib/new.go", Content: "package lib\n"}, manifest); r.Uncovered != 2 || r.Findings[0].Rule != "incomplete_analysis" || r.Findings[1].Rule != "missing_path" {
		t.Fatal(r)
	}
	tool := File{Path: "tools/run.go", Content: "package tools\nimport _ \"example.com/shop/src/api\"\n"}
	if r := check(repo, tool); r.Status != "passed_with_unknowns" || !slices.ContainsFunc(r.Findings, func(f Finding) bool {
		return f.Rule == "missing_module" && f.Line == 2 && f.Dependency == "example.com/shop/src/api" && f.RecoveryAction != ""
	}) {
		t.Fatal(r)
	}
	if r := check(repo, tool, manifest); r.Status != "violated" || r.Forbidden != 1 || r.Uncovered != 0 {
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
	peer := File{Path: "peer/go.mod", Content: "module peer\n"}
	src := File{Path: "src/go.mod", ContextOnly: true, Content: "module shop\n"}
	for _, order := range []string{"./src\n./peer", "./peer\n./src"} {
		work := File{Path: "go.work", ContextOnly: true, Content: "use (\n" + order + "\n)\n"}
		for _, inputs := range [][]File{{work, peer}, {work, peer, src}} {
			if r := check(repo, inputs...); r.Uncovered != 1 || r.Findings[0].Rule != "missing_path" || r.Findings[0].File != peer.Path {
				t.Fatal(order, r)
			}
		}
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

func TestRenameOutOfScopeKeepsDeletedContractTest(t *testing.T) {
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{Kind: "system", ID: "app", Metadata: map[string]any{"boundaryRoots": "src"}},
		{ID: "api", Tags: []string{"contract"}, Metadata: map[string]any{"path": "src/api", "test": "src/api/cart_test.go::TestCart"}},
	}}
	const patch = `diff --git a/src/api/cart_test.go b/archive/cart_test.go
similarity index 100%
rename from src/api/cart_test.go
rename to archive/cart_test.go
`
	// The patch's deletion takes precedence over evidence from the old path.
	old := File{Path: "src/api/cart_test.go", ContextOnly: true, Tests: []string{"TestCart"}}
	r, err := Check(model, "github.com/org/app", patch, []File{old})
	if err != nil || r.Status != "passed_with_unknowns" || len(r.ExcludedPaths) != 0 || r.Findings[0].Rule != "unverified_test" {
		t.Fatal(r, err)
	}
	r, err = Check(model, "github.com/org/app", patch, []File{old,
		{Path: "go.mod", ContextOnly: true, Content: "module example.org/app\n"},
		{Path: "archive/cart_test.go", Content: "package api\nfunc TestCart() {}\n"}})
	if err != nil || r.Status != "passed_with_unknowns" || !slices.Equal(r.ChangedPaths, []string{"src/api/cart_test.go", "archive/cart_test.go"}) ||
		!slices.Equal(r.ExcludedPaths, []string{"archive/cart_test.go"}) || r.Uncovered != 1 || r.Findings[0].Rule != "unverified_test" {
		t.Fatal(r, err)
	}
}

func TestIncompleteImportsOutsideRoot(t *testing.T) {
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{Kind: "system", ID: "app", Metadata: map[string]any{"boundaryRoots": "src"}},
		{ID: "api", Metadata: map[string]any{"path": "src/api"}},
		{ID: "tools", Metadata: map[string]any{"path": "pkg:example.org/app/tools"}},
	}}
	mod := File{Path: "go.mod", ContextOnly: true, Content: "module example.org/app\n"}
	src := File{Path: "tools/run.go", Content: "package tools\n\nimport (\n\t_ \"fmt\"\n\t_ \"example.org/app/src/api\"\n)\n"}
	const group = "--- a/tools/run.go\n+++ b/tools/run.go\n@@ -4,2 +4,3 @@ import (\n \t_ \"fmt\"\n+\t_ \"example.org/app/src/api\"\n )\n"
	move := func(from, to string) string {
		return "diff --git a/" + from + " b/" + to + "\nsimilarity index 100%\nrename from " + from + "\nrename to " + to + "\n"
	}
	for _, patch := range []string{group, move("src/api/tools/run.go", src.Path)} {
		for _, files := range [][]File{nil, {mod}} {
			r, err := Check(model, "github.com/org/app", patch, files)
			if err != nil || r.Status != "passed_with_unknowns" || !slices.ContainsFunc(r.Findings, func(f Finding) bool {
				return f.File == src.Path && f.Rule == "incomplete_analysis" && f.RecoveryAction != ""
			}) {
				t.Fatal(r, err)
			}
		}
		r, err := Check(model, "github.com/org/app", patch, []File{mod, src})
		if err != nil || r.Status != "violated" || r.Forbidden != 1 || r.Uncovered != 0 {
			t.Fatal(r, err)
		}
	}
	// Without a built-in parser, only the move from a controlled source needs evidence.
	patch := move("src/api/view.ts", "archive/view.ts") + move("docs/a.mdx", "docs/b.mdx")
	r, err := Check(model, "github.com/org/app", patch, nil)
	if err != nil || r.Status != "passed_with_unknowns" || !slices.Equal(r.ExcludedPaths, []string{"docs/a.mdx", "docs/b.mdx"}) {
		t.Fatal(r, err)
	}
}

func TestEditedRenameChecksDestinationImports(t *testing.T) {
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{Kind: "system", ID: "app", Metadata: map[string]any{"boundaryRoots": "src"}},
		{ID: "api", Metadata: map[string]any{"path": "src/api"}},
		{ID: "billing", Metadata: map[string]any{"path": "src/billing"}},
	}}
	check := func(from, to, context, content string) Report {
		t.Helper()
		patch := "diff --git a/" + from + " b/" + to + "\nrename from " + from + "\nrename to " + to +
			"\n--- a/" + from + "\n+++ b/" + to + "\n@@ -1,2 +1,2 @@\n-package old\n+package moved\n " + context + "\n"
		files := []File{{Path: "go.mod", ContextOnly: true, Content: "module example.org/app\n"}}
		if content != "" {
			files = append(files, File{Path: to, Content: content})
		}
		r, err := Check(model, "github.com/org/app", patch, files)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	const dep = `import _ "example.org/app/src/api"`
	const dst = "src/billing/run.go"
	if r := check("tools/run.go", dst, dep, ""); r.Forbidden != 1 || r.Uncovered != 1 || r.Findings[1].Line != 2 {
		t.Error(r)
	}
	if r := check("src/api/run.go", "archive/run.go", dep, ""); r.Unknown != 1 || len(r.ExcludedPaths) != 0 {
		t.Error(r)
	}
	if r := check("src/api/run.go", "archive/run.go", "", ""); r.Status != "passed_with_unknowns" || len(r.ExcludedPaths) != 0 {
		t.Error(r)
	}
	if r := check("tools/run.go", dst, "", ""); r.Status != "passed_with_unknowns" || r.Findings[0].Rule != "incomplete_analysis" {
		t.Error(r)
	}
	if r := check("tools/run.go", dst, "", "package moved\n\n"+dep+"\n"); r.Forbidden != 1 || r.Uncovered != 0 || r.Findings[0].Line != 3 {
		t.Error(r)
	}
}

func TestPatchRejectsEmptyRenamePath(t *testing.T) {
	for _, patch := range []string{"rename from \nrename to new", "rename from old\nrename to \"\"", "rename from old\n+++ b/new"} {
		if _, err := PatchFiles(patch); err != ErrInvalidPatch {
			t.Error(patch, err)
		}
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
