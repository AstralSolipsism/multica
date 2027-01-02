package main

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

// scripts/check-cli-compat.sh runs this same probe in both source trees.
// Compare callable paths and flag semantics, never rendered help or counts.
func TestCLIContract(t *testing.T) {
	var lines []string
	var visit func(*cobra.Command)
	visit = func(cmd *cobra.Command) {
		path := cmd.CommandPath()
		if strings.TrimSpace(cmd.Short) == "" {
			t.Errorf("%s: missing Short description", path)
		}
		var required []string
		for _, alias := range cmd.Aliases {
			lines = append(lines, path+" alias="+alias)
		}
		cmd.LocalFlags().VisitAll(func(f *pflag.Flag) {
			// Cobra adds help lazily.
			if f.Name == "help" {
				return
			}
			if f.Annotations[cobra.BashCompOneRequiredFlag] != nil {
				required = append(required, f.Name)
			}
			lines = append(lines, fmt.Sprintf("%s --%s -%s %s default=%q bare=%q persistent=%t",
				path, f.Name, f.Shorthand, f.Value.Type(), f.DefValue, f.NoOptDefVal,
				cmd.PersistentFlags().Lookup(f.Name) != nil))
		})
		// A new mandatory flag breaks existing callers too.
		slices.Sort(required)
		lines = append(lines, fmt.Sprintf("%s runnable=%t required=%v", path, cmd.Runnable(), required))
		for _, child := range cmd.Commands() {
			if child.IsAvailableCommand() {
				visit(child)
			}
		}
	}
	visit(rootCmd)
	if out := os.Getenv("LABRASTRO_CLI_CONTRACT"); out != "" {
		slices.Sort(lines)
		if err := os.WriteFile(out, []byte(strings.Join(lines, "\n")+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
}
