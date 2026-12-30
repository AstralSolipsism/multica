// Record the cases of a Go package. Input is the concatenation
// of go env, go list and uncached go test JSON streams, never test log text.
package main

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func main() {
	in := json.NewDecoder(os.Stdin)
	var env map[string]string
	var pkg struct {
		ImportPath, Dir           string
		TestGoFiles, XTestGoFiles []string
	}
	must(in.Decode(&env))
	must(in.Decode(&pkg))
	root, err := os.Getwd()
	must(err)
	dir, err := filepath.Rel(root, pkg.Dir)
	must(err)
	if !filepath.IsLocal(dir) {
		log.Fatal("package outside checkout")
	}
	env["toolchain"] = env["GOVERSION"]
	env["target"] = env["GOOS"] + "/" + env["GOARCH"]
	files := map[string]string{}
	for _, file := range append(pkg.TestGoFiles, pkg.XTestGoFiles...) {
		if filepath.Base(file) != file {
			log.Fatal("invalid file")
		}
		src, err := parser.ParseFile(token.NewFileSet(), filepath.Join(dir, file), nil, parser.SkipObjectResolution)
		must(err)
		for _, decl := range src.Decls {
			if f, ok := decl.(*ast.FuncDecl); ok && f.Recv == nil && strings.HasPrefix(f.Name.Name, "Test") {
				if _, exists := files[f.Name.Name]; exists {
					log.Fatal("ambiguous declaration")
				}
				files[f.Name.Name] = filepath.ToSlash(filepath.Join(dir, file))
			}
		}
	}
	starts := map[string]time.Time{}
	cases := []any{}
	for {
		var e struct {
			Package, Test, Action string
			Time                  time.Time
		}
		err := in.Decode(&e)
		if err == io.EOF {
			break
		}
		must(err)
		if e.Package != pkg.ImportPath || e.Test == "" {
			continue
		}
		switch e.Action {
		case "run":
			if _, seen := starts[e.Test]; seen {
				log.Fatal("duplicate case")
			}
			starts[e.Test] = e.Time
		case "pass", "fail", "skip":
			top, _, _ := strings.Cut(e.Test, "/")
			if files[top] == "" {
				continue
			}
			if starts[e.Test].IsZero() {
				log.Fatal("unmapped case")
			}
			cases = append(cases, map[string]any{"test": files[top] + "::" + e.Test, "case_id": e.Package + "::" + e.Test, "started_at": starts[e.Test], "finished_at": e.Time, "result": e.Action})
		}
	}
	must(json.NewEncoder(os.Stdout).Encode(map[string]any{
		"run_id": os.Args[1], "attempt": os.Args[2], "pr": os.Args[3], "commit_sha": os.Args[4], "base_sha": os.Args[5], "head_sha": os.Args[6],
		"environment": env, "cases": cases}))
}
func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
