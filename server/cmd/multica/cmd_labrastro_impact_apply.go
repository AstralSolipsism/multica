package main

import (
	"encoding/json"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func init() { baselineSubcommands = append(baselineSubcommands, newImpactApplyCmd) }

func newImpactApplyCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "impact-apply <project-id> --file <apply-plan.json>",
		Short: "Apply selected actions from a saved Wiki impact preview",
		Long:  "Copy source_revision_id, basis_revision_id and only the selected actions from impact-preview --output json into a JSON object. Set title on a create_gap_issue action to customize the issue title. Retrying the same keys returns the recorded results.",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			content, err := readProjectTextFile(mustString(cmd, "file"), "file", 4<<20)
			if err != nil {
				return err
			}
			var body map[string]json.RawMessage
			if json.Unmarshal([]byte(content), &body) != nil || body["actions"] == nil || body["source_revision_id"] == nil || body["basis_revision_id"] == nil {
				return baselineFailure(2, "expected a JSON object with source_revision_id, basis_revision_id and actions")
			}
			client, err := newAPIClient(cmd)
			if err != nil {
				return err
			}
			ctx, cancel := cli.APIContext(cmd.Context())
			defer cancel()
			project, err := resolveIDByPrefix(ctx, client, "project", args[0], fetchProjectCandidates)
			if err != nil {
				return err
			}
			var result json.RawMessage
			if err = client.PostJSON(ctx, "/api/projects/"+project.ID+"/baseline/impact-apply", body, &result); err != nil {
				return baselineRequestError(err, true)
			}
			return cli.PrintJSON(cmd.OutOrStdout(), result)
		},
	}
	cmd.Flags().String("file", "", "Confirmed impact plan (JSON)")
	_ = cmd.MarkFlagRequired("file")
	return cmd
}
