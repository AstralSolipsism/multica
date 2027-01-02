package main

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/spf13/pflag"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
)

// Check executable examples in the two engineering references, including inline
// reads. Options mentioned elsewhere, even on a sibling command, don't count.
func TestEngineeringGuide(t *testing.T) {
	required := map[string][]string{
		"multica issue baseline bind":      {"--clause"},
		"multica issue boundary-check run": {"--base-sha"},
		"multica issue verdict record":     {"--head-sha", "--base-sha", "--contract-snapshot-sha256"},
		"multica issue verdict list":       {"--since", "--patch-file"},
		"multica issue release-check":      {"--preview"},
		"multica project wiki-agent get":   {"--decision-input"},
		"multica project wiki-agent set":   {"--decision-input", "--binding-epoch"},
	}
	for _, page := range []string{"project-baseline.md", "pull-requests.md"} {
		source, err := os.ReadFile(filepath.Join(testLaunchDir, "../../internal/service/builtin_skills/multica-platform/references", page))
		if err != nil {
			t.Fatal(err)
		}
		doc := goldmark.DefaultParser().Parse(text.NewReader(source))
		err = ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
			if !entering {
				return ast.WalkContinue, nil
			}
			var code []byte
			switch n := n.(type) {
			case *ast.FencedCodeBlock:
				code = n.Lines().Value(source)
			case *ast.CodeSpan:
				code = n.Text(source)
			default:
				return ast.WalkContinue, nil
			}
			for line := range strings.Lines(string(code)) {
				example, _, _ := strings.Cut(line, " #")
				words := strings.Fields(example)
				if len(words) < 2 || words[0] != "multica" {
					continue
				}
				cmd, args, err := rootCmd.Find(words[1:])
				if err != nil || !cmd.Runnable() {
					t.Errorf("%s: no executable command for %q", page, example)
					continue
				}
				// Parse the example using the command's own flag set, without
				// setting real flag values to placeholders or running RunE.
				path := cmd.CommandPath()
				flags := pflag.NewFlagSet(path, pflag.ContinueOnError)
				flags.AddFlagSet(cmd.LocalFlags())
				flags.AddFlagSet(cmd.InheritedFlags())
				for i, arg := range args {
					args[i] = strings.Trim(arg, "[]")
				}
				missing := slices.Clone(required[path])
				err = flags.ParseAll(args, func(f *pflag.Flag, _ string) error {
					missing = slices.DeleteFunc(missing, func(want string) bool { return want == "--"+f.Name })
					return nil
				})
				if err != nil {
					t.Errorf("%s: %s: %v", page, path, err)
				}
				if len(missing) == 0 {
					delete(required, path)
				}
			}
			return ast.WalkSkipChildren, nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	for path, flags := range required {
		t.Errorf("missing example of %s with %v", path, flags)
	}
}
