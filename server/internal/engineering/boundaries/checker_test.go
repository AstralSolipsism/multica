package boundaries

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/c4"
)

func TestClassifyAllowedForbiddenUnknown(t *testing.T) {
	model := &c4.C4CanvasModel{
		Elements: []c4.Element{
			{ID: "app.api", Metadata: map[string]any{"path": "api"}},
			{ID: "app.api.orders", Tags: []string{"contract"}, Metadata: map[string]any{"path": "api/orders", "test": "api/orders/orders_test.go::TestBoundary"}},
			{ID: "app.data", Metadata: map[string]any{"path": "data"}},
			{ID: "app.data.sql", Metadata: map[string]any{"path": "data/sql"}},
			{ID: "app.types", Metadata: map[string]any{"path": "pkg:shared"}},
		},
		Edges: []c4.Edge{{Source: "app.api", Target: "app.data"}, {Source: "app.api.orders", Target: "app.types"}},
	}
	files := []File{
		{Path: "go.mod", Content: "module example.org/store\n", ContextOnly: true},
		{Path: "api/orders/orders.go", AddedLines: []int{4, 5, 6}, Content: `package orders
import (
	"example.org/store/data"
	_ "example.org/store/data/sql"
	"shared/types"
	"example.org/store/api/orders-extra"
)
// import "example.org/store/data/sql"`},
		{Path: "api/orders/cart.ts", Imports: []Import{{Line: 7, Dynamic: true}, {Line: 10, Specifier: "../../data/sql/query"}}},
		{Path: "api/orders/script.sh"},
		{Path: "api/orders/orders_test.go", ContextOnly: true, Content: "package orders\n// func TestBoundary() {}"},
	}
	r, err := Check(model, "", "", files)
	if err != nil || r.Status != "violated" || r.Allowed != 2 || r.Forbidden != 2 || r.Unknown != 1 || r.Uncovered != 2 {
		t.Fatalf("%+v %v", r, err)
	}
	f := r.Findings[1]
	if f.Kind != "forbidden" || f.File != "api/orders/orders.go" || f.Line != 4 || f.Column != 4 || f.Source != "app.api.orders" || f.Target != "app.data.sql" || f.Rule == "" {
		t.Fatal(f)
	}
	files[4].Content = "package orders\nfunc TestBoundary(t *testing.T) {}"
	files[1].AddedLines = []int{5}
	r, err = Check(model, "", "", []File{files[0], files[1], files[4]})
	if err != nil || r.Status != "passed" || r.Allowed != 1 {
		t.Fatal(r, err)
	}
	if classify(Finding{Source: "app.api", Target: "app.types"}, model.Edges).Kind != "allowed" ||
		classify(Finding{Source: "app.types", Target: "app.api"}, model.Edges).Kind != "forbidden" {
		t.Fatal("child relations must project upwards in their declared direction")
	}
}

func TestUnifiedPatchPositions(t *testing.T) {
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{ID: "api", Metadata: map[string]any{"path": "api"}},
		{ID: "db", Metadata: map[string]any{"path": "db"}},
	}}
	const patch = `diff --git a/api/order.csproj b/api/order.csproj
--- a/api/order.csproj
+++ b/api/order.csproj
@@ -5,2 +5,2 @@
 <ItemGroup>
-  <ProjectReference Include="old.csproj"/>
+  <ProjectReference Include="..\db\db.csproj"/>
@@ -40,0 +41 @@
+<ProjectReference Include="$(Project)"/>
`
	r, err := Check(model, "", patch, nil)
	if err != nil || r.Status != "violated" || r.Forbidden != 1 || r.Unknown != 1 {
		t.Fatal(r, err)
	}
	var lines []int
	for _, f := range r.Findings {
		if f.Kind != "uncovered" {
			lines = append(lines, f.Line)
		}
	}
	if len(lines) != 2 || lines[0] != 6 || lines[1] != 41 {
		t.Fatal(r)
	}
	if _, err = Check(model, "", patch, []File{{Path: "api/order.csproj", Content: "different snapshot"}}); err != ErrInvalidPatch {
		t.Fatal(err)
	}
	if _, err = Check(model, "", "--- a/file\n+++ b/file\n@@ -0,0 +1,2 @@\n+partial\n", nil); err != ErrInvalidPatch {
		t.Fatal(err)
	}
}

func TestPatchAndSnapshotCheckOnlyMatchingAddedLines(t *testing.T) {
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{ID: "api", Metadata: map[string]any{"path": "api"}},
		{ID: "db", Metadata: map[string]any{"path": "db"}},
	}}
	const patch = `--- a/api/main.go
+++ b/api/main.go
@@ -2 +2,2 @@
 import "shop/old"
+import "shop/db"
`
	files := []File{
		{Path: "api/main.go", Content: "package api\nimport \"shop/old\"\nimport \"shop/db\"\n", AddedLines: []int{2}},
		{Path: "go.mod", Content: "module shop\n"},
	}
	r, err := Check(model, "", patch, files)
	if err != nil || len(r.Findings) != 1 || r.Forbidden != 1 || r.Findings[0].Line != 3 || r.Findings[0].Target != "db" {
		t.Fatal(r, err)
	}
	files[0].Content = "package api\nimport \"shop/old\"\nimport \"shop/other\"\n"
	if _, err := Check(model, "", patch, files); err != ErrInvalidPatch {
		t.Fatalf("mismatched snapshot accepted: %v", err)
	}
}

func TestCoverageRequiresModelAndEvidence(t *testing.T) {
	files := []File{{Path: "src/main.go", Content: "package main"}}
	if r, err := Check(nil, "", "", files); err != nil || r.Status != "no_model" {
		t.Fatal(r, err)
	}
	model := &c4.C4CanvasModel{Elements: []c4.Element{{ID: "src"}}}
	r, err := Check(model, "", "", []File{
		{Path: "src/main.ts", Imports: []Import{}}, {Path: "README.md", Imports: []Import{}}, {Path: "locales/en.json", Imports: []Import{}},
	})
	if err != nil || r.Status != "passed_with_unknowns" || r.Uncovered != 3 || r.Findings[0].Rule != "missing_path" {
		t.Fatal(r, err)
	}
	model.Elements[0].Metadata = map[string]any{"path": "src"}
	r, err = Check(model, "", "", files)
	if err != nil || r.Status != "passed_with_unknowns" || r.Uncovered != 1 || r.Findings[0].Rule != "missing_module" {
		t.Fatal(r, err)
	}
}

func TestDependencyOwnership(t *testing.T) {
	model := &c4.C4CanvasModel{
		Elements: []c4.Element{
			{ID: "api", Metadata: map[string]any{"path": "server/api"}},
			{ID: "core", Metadata: map[string]any{"path": "packages/core"}},
			{ID: "remote", Tags: []string{"external"}, Metadata: map[string]any{"path": "pkg:vendor.net/client"}},
		},
	}
	files := []File{
		{Path: "server/go.mod", ContextOnly: true, Content: `module shop
require vendor.net/log v1.0.0
replace vendor.net/log v1.0.0 => example.net/logger v1.2.0
replace vendor.net/log v1.1.0 => ../packages/core
replace example.net/core => ../packages/core
`},
		{Path: "server/api/orders.go", Content: `package api
import (
	"time"
	"net/http"
	"vendor.net/log/context"
	"example.net/core/query"
	"vendor.net/client/v2"
	"shop/unknown"
)`},
		{Path: "package.json", ContextOnly: true, Content: `{"dependencies":{"react":"19","@multica/core":"workspace:*","@multica/views":"workspace:*"}}`},
		{Path: "packages/core/package.json", ContextOnly: true, Content: `{"name":"@multica/core"}`},
		{Path: "server/api/view.ts", Imports: []Import{
			{Line: 1, Specifier: "react/jsx-runtime"},
			{Line: 2, Specifier: "./style.css"},
			{Line: 3, Specifier: "../icons/logo.svg"},
			{Line: 4, Specifier: "@multica/core/query"},
			{Line: 5, Specifier: "@multica/views/table"},
			{Line: 6, Specifier: "@/db", Resolved: "packages/core/db.ts"},
			{Line: 7, Specifier: "client", Resolved: "pkg:vendor.net/client"},
			{Line: 8, Specifier: "../unmapped/code"},
			{Line: 9, Dynamic: true},
			{Line: 10, Specifier: "vendor.net/client", Resolved: "node_modules/vendor.net/client/index.js"},
			{Line: 11, Specifier: "other", Resolved: "node_modules/other/index.js"},
			{Line: 12, Specifier: "icon", Resolved: "assets/icon.svg?url"},
			{Line: 13, Specifier: "node:path"},
			{Line: 14, Specifier: "react?raw"},
		}},
		{Path: "server/icons/logo.svg", Imports: []Import{}}, {Path: "server/api/style.css", Imports: []Import{}},
	}
	for _, allowed := range []string{"core", "remote"} {
		model.Edges = []c4.Edge{{Source: "api", Target: allowed}}
		r, err := Check(model, "", "", files)
		if err != nil || r.Status != "violated" || r.Allowed != 4 || r.Forbidden != 3 || r.Unknown != 6 || r.Uncovered != 1 {
			t.Fatal(r, err)
		}
		for _, f := range r.Findings {
			if f.Kind == "unknown" || f.Kind == "uncovered" {
				if f.File == "" || f.Kind == "unknown" && f.Line == 0 || f.MissingBasis == "" || f.RecoveryAction == "" {
					t.Fatal(f)
				}
			} else if (f.Kind == "allowed") != (f.Target == allowed || f.Target == "api") {
				t.Fatal(f)
			}
		}
	}
}

func TestResourceOwnership(t *testing.T) {
	const css = "views/projects/components/wiki/engineering-baseline-callout.css"
	for _, mapping := range []string{"views/projects", "pkg:@multica/views/projects", css, "pkg:@multica/" + css} {
		model := &c4.C4CanvasModel{Elements: []c4.Element{
			{ID: "wiki", Tags: []string{"contract"}, Metadata: map[string]any{"path": mapping}},
			{ID: "issues", Metadata: map[string]any{"path": []string{"views/issues", "pkg:@multica/views"}}},
		}}
		r, err := Check(model, "", "", []File{
			{Path: "views/package.json", Content: `{"name":"@multica/views"}`, ContextOnly: true},
			{Path: css, Imports: []Import{{Line: 1, Specifier: "../../../issues/theme.css"}}},
			{Path: "views/issues/copy.ts", Imports: []Import{
				{Line: 7, Specifier: "../projects/components/wiki/engineering-baseline-callout.css?inline"},
				{Line: 8, Specifier: "@multica/views/callout", Resolved: "./" + css + "?url"},
			}},
		})
		if err != nil || r.Status != "violated" || r.Uncovered != 1 || r.Forbidden != 3 {
			t.Fatal(mapping, r, err)
		}
		if len(r.ChangedPaths) != 2 || r.ChangedPaths[0] != css || r.Findings[0].Rule != "missing_test_declaration" || r.Findings[0].Source != "wiki" ||
			r.Findings[1].Target != "issues" || r.Findings[2].Target != "wiki" || r.Findings[3].Target != "wiki" {
			t.Fatal(mapping, r)
		}
	}
}

func TestLocaleResources(t *testing.T) {
	const locale = "views/locales/en/engineering.json"
	const patch = "--- /dev/null\n+++ b/" + locale + "\n@@ -0,0 +1 @@\n+{}\n"
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{ID: "issues", Metadata: map[string]any{"path": "views/issues"}},
		{ID: "shared", Metadata: map[string]any{"path": "views/locales/fr"}},
		{ID: "resources", Metadata: map[string]any{"path": []string{"pkg:@multica/views/locales/en/engineering.json", "pkg:@multica/views/locales/en/issues.json"}}},
	}, Edges: []c4.Edge{{Source: "issues", Target: "resources"}}}
	source := File{Path: "views/issues/copy.ts", Imports: []Import{{Line: 5, Specifier: "../locales/en/issues.json"}}}
	manifest := File{Path: "views/package.json", Content: `{"name":"@multica/views"}`, ContextOnly: true}
	r, err := Check(model, "", patch, []File{manifest})
	if err != nil || r.Status != "passed_with_unknowns" || r.Uncovered != 1 || r.Findings[0].Rule != "incomplete_analysis" {
		t.Fatal(r, err)
	}
	r, err = Check(model, "", patch, []File{manifest, {Path: locale, Imports: []Import{}}})
	if err != nil || r.Status != "passed" || len(r.ChangedPaths) != 1 || r.ChangedPaths[0] != locale {
		t.Fatal(r, err)
	}
	r, err = Check(model, "", "", []File{source, manifest})
	if err != nil || r.Status != "passed" || r.Allowed != 1 || r.Findings[0].Target != "resources" {
		t.Fatal(r, err)
	}
	source.Imports = []Import{
		{Line: 1, Specifier: "../locales/fr/issues.json"},
		{Line: 2, Specifier: "../../../locales/en/issues.json"},
	}
	r, err = Check(model, "", "", []File{source})
	if err != nil || r.Forbidden != 1 || r.Unknown != 1 || r.Findings[0].Target != "shared" {
		t.Fatal(r, err)
	}
	r, err = Check(model, "", "", []File{{Path: "views/locales/fr/package.json", Content: "{"}})
	if err != nil || r.Status != "passed_with_unknowns" || r.Uncovered != 1 || r.Findings[0].Rule != "incomplete_analysis" {
		t.Fatal(r, err)
	}
	for _, name := range []string{
		"locales/en/issues.json", "locales/pt-BR.json", "locales/brand/zh-Hans.json", "other.css",
		"package.json", "data/issues.json", "data/en.json", "data/en/issues.json", "data/brand/en.json",
		"locales/en.ts", "locales/package.json",
		"locales/tsconfig.json", "locales/tsconfig.build.json", "locales/npm-shrinkwrap.json",
		"locales/en/package-lock.json", "locales/en/tsconfig.json", "locales/en/tsconfig.build.json",
		"locales/en/npm-shrinkwrap.json", "locales/en/.json", "locales/tools/issues.json",
	} {
		source.Imports = []Import{{Line: 5, Specifier: "../" + name}}
		r, err = Check(model, "", "", []File{{Path: "views/" + name, Content: "{}", Imports: []Import{}}, source})
		if err != nil || r.Status != "passed_with_unknowns" || r.Uncovered != 1 || r.Unknown != 1 ||
			r.Findings[0].Rule != "missing_path" || r.Findings[1].Rule != "unresolved_dependency" {
			t.Errorf("%s: %+v %v", name, r, err)
		}
	}
}

func TestDirectoryImports(t *testing.T) {
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{ID: "api", Metadata: map[string]any{"path": "src/api"}},
		{ID: "core", Metadata: map[string]any{"path": "src"}},
	}}
	r, err := Check(model, "", "", []File{{Path: "src/api/index.ts", Imports: []Import{
		{Line: 1, Specifier: "."}, {Line: 2, Specifier: ".."},
	}}})
	if err != nil || r.Allowed != 1 || r.Forbidden != 1 || r.Findings[0].Target != "api" || r.Findings[1].Target != "core" {
		t.Fatal(r, err)
	}
}

func TestModuleRootImports(t *testing.T) {
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{ID: "root", Metadata: map[string]any{"path": "pkg:monorepo"}},
		{ID: "views", Metadata: map[string]any{"path": "pkg:@multica/views"}},
		{ID: "web", Metadata: map[string]any{"path": []string{"web", "pkg:@multica/views/views"}}},
	}}
	r, err := Check(model, "", "", []File{
		{Path: "package.json", Content: `{"name":"monorepo"}`, ContextOnly: true},
		{Path: "views/package.json", Content: `{"name":"@multica/views"}`, ContextOnly: true},
		{Path: "broken/package.json", Content: "{", ContextOnly: true},
		{Path: "views/index.ts", Imports: []Import{{Line: 1, Specifier: "."}}},
		{Path: "web/app.ts", Imports: []Import{
			{Line: 1, Specifier: ".."},
			{Line: 2, Specifier: "@/views", Resolved: `.\views`},
			{Line: 3, Specifier: "@/broken", Resolved: "broken"},
		}},
	})
	if err != nil || r.Allowed != 1 || r.Forbidden != 2 || r.Unknown != 1 || r.Uncovered != 0 ||
		r.Findings[0].Source != "views" || r.Findings[0].Target != "views" || r.Findings[1].Target != "root" ||
		r.Findings[2].Target != "views" || r.Findings[3].Target != "" {
		t.Fatal(r, err)
	}
}

func TestGoReplacementModuleRoot(t *testing.T) {
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{ID: "api", Metadata: map[string]any{"path": "pkg:shop"}},
		{ID: "db", Metadata: map[string]any{"path": "pkg:example.org/data"}},
	}}
	r, err := Check(model, "", "", []File{
		{Path: "api/go.mod", Content: "module shop\nreplace example.net/alias => ../storage\n", ContextOnly: true},
		{Path: "storage/go.mod", Content: "module example.org/data\n", ContextOnly: true},
		{Path: "api/main.go", Content: "package api\nimport \"example.net/alias\""},
	})
	if err != nil || r.Forbidden != 1 || r.Findings[0].Source != "api" || r.Findings[0].Target != "db" {
		t.Fatal(r, err)
	}
}

func TestAncestorPackageDependencies(t *testing.T) {
	model := &c4.C4CanvasModel{Elements: []c4.Element{{ID: "server", Metadata: map[string]any{"path": "server"}}}}
	for _, tc := range []struct {
		child              string
		unknown, uncovered int32
	}{
		{`{"name":"server"}`, 0, 0},
		{`{"dependencies":{"vitest":"workspace:*"}}`, 1, 0},
		{`{`, 0, 1},
		{`null`, 0, 1},
	} {
		r, err := Check(model, "", "", []File{
			{Path: "package.json", Content: `{"devDependencies":{"vitest":"4"}}`, ContextOnly: true},
			{Path: "server/package.json", Content: tc.child, ContextOnly: true},
			{Path: "server/tests/app.test.ts", Imports: []Import{{Line: 1, Specifier: "vitest"}}},
		})
		if err != nil || r.Unknown != tc.unknown || r.Uncovered != tc.uncovered || r.Forbidden != 0 {
			t.Errorf("child %s: %+v %v", tc.child, r, err)
		}
	}
}

func TestMissingResolutionBasis(t *testing.T) {
	model := &c4.C4CanvasModel{Elements: []c4.Element{{ID: "api", Metadata: map[string]any{"path": "api"}}}}
	for _, file := range []File{
		{Path: "api/orders.go", Content: "package api\nimport \"shop/db\""},
		{Path: "api/view.ts", Imports: []Import{{Line: 2, Specifier: "@multica/core"}}},
	} {
		r, err := Check(model, "", "", []File{file})
		if err != nil || r.Status != "passed_with_unknowns" || r.Uncovered != 1 || r.Unknown != 0 {
			t.Fatal(r, err)
		}
		f := r.Findings[0]
		if f.File != file.Path || f.Line != 2 || f.Dependency == "" || f.MissingBasis == "" || f.RecoveryAction == "" {
			t.Fatal(f)
		}
	}
}

func TestGoWorkspaceSibling(t *testing.T) {
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{ID: "api", Metadata: map[string]any{"path": []string{"api", "go.work"}}},
		{ID: "db", Metadata: map[string]any{"path": "storage"}},
	}}
	files := []File{
		{Path: "api/main.go", Content: "package api\nimport \"example.org/data/query\""},
		{Path: "api/go.mod", Content: "module shop\n", ContextOnly: true},
		{Path: "go.work", ContextOnly: true},
	}
	const apiPatch = `--- a/api/main.go
+++ b/api/main.go
@@ -1 +1,2 @@
 package api
+import "example.org/data/query"
`
	const edit = apiPatch + "--- a/go.work\n+++ b/go.work\n"
	const create = apiPatch + "--- /dev/null\n+++ b/go.work\n@@ -0,0 +1,2 @@\n+use ./api\n+use ./storage\n"
	const workspace = "use ./api\nuse ./storage\n"
	for _, tc := range []struct{ patch, content, missing string }{
		{edit + "@@ -3 +3,2 @@\n use ./api\n+use ./storage\n", "", "go.work"},
		{edit + "@@ -1 +1 @@\n-go 1.23\n+go 1.24\n", "", "go.work"},
		{"", "", "go.work"},
		{"", " \n", "go.work"},
		{"", "use (\n", "go.work"},
		{create, "", "storage/go.mod"},
		{"", workspace, "storage/go.mod"},
	} {
		files[2].Content = tc.content
		r, err := Check(model, "", tc.patch, files)
		if err != nil || r.Status != "passed_with_unknowns" || r.Uncovered == 0 {
			t.Errorf("workspace %+v: %+v %v", tc, r, err)
			continue
		}
		f := r.Findings[0]
		if f.File != "api/main.go" || f.Line != 2 || f.MissingBasis != "valid workspace manifest "+tc.missing || f.RecoveryAction == "" {
			t.Fatal(f)
		}
	}
	check := func(input []File, status, target string) {
		t.Helper()
		r, err := Check(model, "", "", input)
		if err != nil || r.Status != status || len(r.Findings) != 1 || r.Findings[0].Target != target {
			t.Fatal(r, err)
		}
	}
	files[2].Content = workspace
	files = append(files, File{Path: "storage/go.mod", Content: "module example.org/data\n", ContextOnly: true})
	check(files, "violated", "db")

	files[1].Content += "require example.org/data v1.0.0\nreplace example.org/data v1.0.0 => ./stub\n"
	check(files[:2], "passed", "api")
	check(files, "violated", "db")
	files = append(files, File{Path: "api/stub/go.mod", Content: "module example.org/data\n", ContextOnly: true})
	check(files, "violated", "db")
	files[3], files[4] = files[4], files[3]
	check(files, "violated", "db")
	files[2].Content += "replace example.org/data v1.0.0 => ./api/stub\n"
	model.Edges = []c4.Edge{{Source: "api", Target: "db"}}
	check(files, "passed", "db")
}

func TestGoReplacementEvidence(t *testing.T) {
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{ID: "api", Metadata: map[string]any{"path": "api"}},
		{ID: "db", Metadata: map[string]any{"path": "storage"}},
	}}
	const imports = "--- a/api/main.go\n+++ b/api/main.go\n@@ -1 +1,2 @@\n package api\n+import \"example.org/data/query\"\n"
	const edit = imports + "--- a/api/go.mod\n+++ b/api/go.mod\n@@ -1,2 +1,2 @@\n module shop\n-go 1.23\n+go 1.24\n"
	const create = imports + "--- /dev/null\n+++ b/api/go.mod\n@@ -0,0 +1,2 @@\n+module shop\n+replace example.org/data => ../storage\n"
	const header = "module shop\ngo 1.24\n"
	const require = header + "require example.org/data v1.9.0\n"
	const local = "replace example.org/data v1.9.0 => ../storage\n"
	const stub = "replace example.org/data v1.10.0 => ./stub\n"
	const siblingStub = "replace example.org/data v1.9.0 => ../api/stub\n"
	const work = "use ./api\nuse ./tools\n"
	for _, tc := range []struct {
		name, patch, api, workspace, tools, status string
	}{
		{"partial manifest", edit, "", "", "", "passed_with_unknowns"},
		{"complete manifest", edit, require + local, "", "", "violated"},
		{"new manifest", create, "", "", "", "violated"},
		{"exact version", imports, require + local + stub, "", "", "violated"},
		{"reverse order", imports, require + stub + local, "", "", "violated"},
		{"exact before wildcard", imports, require + local + "replace example.org/data => ./stub\n", "", "", "violated"},
		{"missing version", imports, header + local + stub, "", "", "passed_with_unknowns"},
		{"sibling", imports, require, work, local, "violated"},
		{"conflicting members", imports, require + local, work, siblingStub, "passed_with_unknowns"},
		{"workspace override", imports, require, work + "replace example.org/data => ./storage\n", siblingStub, "violated"},
		{"highest requirement", imports, require + local + stub, work, "require example.org/data v1.10.0\n", "passed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var files []File
			if tc.api != "" {
				files = append(files, File{Path: "api/go.mod", Content: tc.api})
			}
			if tc.workspace != "" {
				files = append(files, File{Path: "go.work", Content: tc.workspace}, File{Path: "tools/go.mod", Content: "module tools\n" + tc.tools})
			}
			r, err := Check(model, "", tc.patch, files)
			if err != nil || r.Status != tc.status || len(r.Findings) == 0 {
				t.Fatal(r, err)
			}
			f := r.Findings[0]
			target := map[string]string{"violated": "db", "passed": "api"}[tc.status]
			if f.File != "api/main.go" || f.Line != 2 || f.Dependency != "example.org/data/query" || f.Target != target {
				t.Fatal(f)
			}
			if tc.status == "passed_with_unknowns" && (f.Kind != "uncovered" || f.MissingBasis == "" || f.RecoveryAction == "") {
				t.Fatal(f)
			}
		})
	}
}
