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
	// Cobra's group annotation keys are private. Get them from the same
	// registration methods the commands use, excluding completion metadata.
	var probe cobra.Command
	probe.Flags().Bool("a", false, "")
	probe.Flags().Bool("b", false, "")
	probe.MarkFlagsRequiredTogether("a", "b")
	probe.MarkFlagsOneRequired("a", "b")
	probe.MarkFlagsMutuallyExclusive("a", "b")
	groupKeys := probe.Flags().Lookup("a").Annotations

	var lines []string
	var visit func(*cobra.Command)
	visit = func(cmd *cobra.Command) {
		path := cmd.CommandPath()
		if strings.TrimSpace(cmd.Short) == "" {
			t.Errorf("%s: missing Short description", path)
		}
		var constraints []string
		for _, alias := range cmd.Aliases {
			lines = append(lines, path+" alias="+alias)
		}
		cmd.LocalFlags().VisitAll(func(f *pflag.Flag) {
			// Cobra adds help lazily.
			if f.Name == "help" {
				return
			}
			if f.Annotations[cobra.BashCompOneRequiredFlag] != nil {
				constraints = append(constraints, "required:"+f.Name)
			}
			for key := range groupKeys {
				for _, group := range f.Annotations[key] {
					names := strings.Fields(group)
					slices.Sort(names)
					constraints = append(constraints, key+":"+strings.Join(names, ","))
				}
			}
			lines = append(lines, fmt.Sprintf("%s --%s -%s %s default=%q bare=%q persistent=%t",
				path, f.Name, f.Shorthand, f.Value.Type(), f.DefValue, f.NoOptDefVal,
				cmd.PersistentFlags().Lookup(f.Name) != nil))
		})
		// Cobra annotates each group member. Compare constraints once per
		// command so adding a restriction changes an existing manifest line.
		slices.Sort(constraints)
		lines = append(lines, fmt.Sprintf("%s runnable=%t constraints=%v", path, cmd.Runnable(), slices.Compact(constraints)))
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
