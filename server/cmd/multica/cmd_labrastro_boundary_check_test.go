package main

import (
	"os"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/boundaries"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
)

func TestBoundaryWorktreePinsPRAndScopesImports(t *testing.T) {
	t.Chdir(initTempGitRepo(t, "https://example.test/orders.git"))
	git := func(args ...string) string {
		t.Helper()
		out, err := boundaryGit(t.Context(), ".", args...)
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(out)
	}
	write := func(name, src string) {
		t.Helper()
		if err := os.WriteFile(name, []byte(src), 0600); err != nil {
			t.Fatal(err)
		}
	}
	commit := func() string {
		git("add", ".")
		git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "Snapshot")
		return git("rev-parse", "HEAD")
	}
	write("go.mod", "module shop\n")
	write("api_test.go", "package api\nfunc TestBoundary(t *testing.T) {}\n")
	const original = "package api\nimport \"shop/old\"\n"
	write("api.go", original)
	base := commit()
	write("api.go", original+"import \"shop/new\"\n")
	head := commit()
	write("api.go", original+"import \"shop/other\"\n")
	model := &c4.C4CanvasModel{Elements: []c4.Element{
		{ID: "api", Tags: []string{"contract"}, Metadata: map[string]any{"path": "api.go", "test": "api_test.go::TestBoundary"}},
		{ID: "new", Metadata: map[string]any{"path": "new"}},
	}}
	for _, pr := range []bool{true, false} {
		files, actual, err := boundaryWorktree(t.Context(), ".", head, base, pr)
		if err != nil || actual != base {
			t.Fatal(actual, err)
		}
		report, err := boundaries.Check(model, "", files)
		if err != nil || len(report.Findings) != 1 || report.Findings[0].Line != 3 ||
			pr && report.Forbidden != 1 || !pr && report.Unknown != 1 {
			t.Fatal(pr, report, err)
		}
	}
}
