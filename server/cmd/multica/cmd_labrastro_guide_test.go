package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
)

// Check executable examples in the two engineering references, including inline
// reads. Options mentioned elsewhere, even on a sibling command, don't count.
func TestEngineeringGuide(t *testing.T) {
	scenarios := map[string][]string{
		"multica issue baseline bind":      nil,
		"multica issue boundary-check run": {"base-sha"},
		"multica issue verdict record":     {"head-sha", "base-sha", "contract-snapshot-sha256"},
		"multica issue verdict list":       {"since"},
		"multica issue release-check":      {"preview"},
		"multica project wiki-agent get":   {"decision-input"},
		"multica project wiki-agent set":   {"decision-input", "binding-epoch"},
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
				example, _, _ := strings.Cut(strings.TrimSpace(line), " #")
				words := strings.Fields(example)
				if len(words) < 2 || words[0] != "multica" {
					continue
				}
				cmd, args, err := rootCmd.Find(words[1:])
				if err != nil || !cmd.Runnable() {
					t.Errorf("%s: no executable command for %q", page, example)
					continue
				}
				if err := checkGuideExample(cmd, args, scenarios); err != nil {
					t.Errorf("%s: %s: %v", page, example, err)
				}
			}
			return ast.WalkSkipChildren, nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	for path, flags := range scenarios {
		t.Errorf("missing example of %s with %v", path, flags)
	}
}

func checkGuideExample(cmd *cobra.Command, args []string, scenarios map[string][]string) error {
	// Each example owns its Changed bits. ParseAll leaves the real flag
	// values untouched, including when a numeric argument is a placeholder.
	var example cobra.Command
	flags := example.Flags()
	add := func(f *pflag.Flag) {
		flag := *f
		flag.Changed = false
		flags.AddFlag(&flag)
	}
	cmd.LocalFlags().VisitAll(add)
	cmd.InheritedFlags().VisitAll(add)
	for i, arg := range args {
		args[i] = strings.Trim(arg, "[]")
	}
	if err := flags.ParseAll(args, func(f *pflag.Flag, _ string) error {
		f.Changed = true
		return nil
	}); err != nil {
		return err
	}
	if err := example.ValidateRequiredFlags(); err != nil {
		return err
	}
	if err := example.ValidateFlagGroups(); err != nil {
		return err
	}
	path := cmd.CommandPath()
	for _, name := range scenarios[path] {
		if !flags.Changed(name) {
			return nil
		}
	}
	delete(scenarios, path)
	return nil
}
