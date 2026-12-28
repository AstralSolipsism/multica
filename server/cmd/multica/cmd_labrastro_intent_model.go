package main

import (
	"encoding/json"
	"net/url"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func init() { baselineSubcommands = append(baselineSubcommands, newIntentModelCmd) }

func newIntentModelCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "intent-model <project-id>", Short: "Inspect a Wiki intent model without executing it", Args: cobra.ExactArgs(1), RunE: runIntentModel}
	f := cmd.Flags()
	f.String("page", "", "Wiki page slug or UUID")
	f.String("revision", "", "Base revision number")
	f.String("section", "", "Clause anchor")
	f.String("proposal", "", "Proposal UUID at the same revision")
	f.String("output", "json", "Output format (json)")
	for _, key := range []string{"page", "revision", "section"} {
		_ = cmd.MarkFlagRequired(key)
	}
	return cmd
}

func runIntentModel(cmd *cobra.Command, args []string) error {
	if mustString(cmd, "output") != "json" {
		return baselineFailure(2, "--output must be json")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return baselineFailure(1, "%s", err)
	}
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	project, err := resolveEngineeringProject(ctx, client, args[0])
	if err != nil {
		return err
	}
	q := url.Values{}
	for _, key := range []string{"page", "revision", "section"} {
		q.Set(key, mustString(cmd, key))
	}
	if proposal := mustString(cmd, "proposal"); proposal != "" {
		q.Set("proposal_id", proposal)
	}
	var raw json.RawMessage
	if err = client.GetJSON(ctx, "/api/projects/"+project+"/baseline/intent-model?"+q.Encode(), &raw); err != nil {
		return baselineRequestError(err, false)
	}
	return cli.PrintJSON(cmd.OutOrStdout(), raw)
}
