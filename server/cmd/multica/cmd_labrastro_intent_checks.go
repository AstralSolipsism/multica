package main

import (
	"encoding/json"
	"net/url"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func init() { baselineSubcommands = append(baselineSubcommands, newIntentChecksCmd) }

func newIntentChecksCmd() *cobra.Command {
	root := &cobra.Command{Use: "intent-check", Short: "Request, inspect or confirm scoped intent verification"}
	root.PersistentFlags().String("output", "json", "Output format (json)")
	for _, action := range []string{"request", "list", "get", "confirm"} {
		cmd := &cobra.Command{Use: action + " <project-id>", Args: cobra.ExactArgs(1), RunE: runIntentCheck}
		if action == "request" || action == "confirm" {
			cmd.Flags().String("file", "", "JSON request or confirmation")
			_ = cmd.MarkFlagRequired("file")
		}
		if action == "get" || action == "confirm" {
			cmd.Flags().String("check", "", "Check UUID")
			_ = cmd.MarkFlagRequired("check")
		}
		if action == "list" {
			for _, name := range []string{"clause", "issue", "task", "cursor"} {
				cmd.Flags().String(name, "", "Filter or cursor UUID")
			}
		}
		root.AddCommand(cmd)
	}
	return root
}

func runIntentCheck(cmd *cobra.Command, args []string) error {
	if mustString(cmd, "output") != "json" {
		return baselineFailure(2, "use --output json")
	}
	var body json.RawMessage
	if cmd.Flags().Changed("file") {
		content, err := readProjectTextFile(mustString(cmd, "file"), "file", 4<<20)
		if err != nil {
			return err
		}
		body = json.RawMessage(content)
		if !json.Valid(body) {
			return baselineFailure(2, "expected JSON input")
		}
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
	base := "/api/projects/" + project.ID
	path := base + "/baseline/intent-checks"
	switch cmd.Name() {
	case "request":
		path = base + "/wiki-agent/intent-checks"
	case "list":
		query := url.Values{}
		for flag, key := range map[string]string{"clause": "clause_id", "issue": "issue_id", "task": "task_id", "cursor": "cursor"} {
			if v := mustString(cmd, flag); v != "" {
				query.Set(key, v)
			}
		}
		if len(query) > 0 {
			path += "?" + query.Encode()
		}
	case "get", "confirm":
		path += "/" + url.PathEscape(mustString(cmd, "check"))
		if cmd.Name() == "confirm" {
			path += "/confirm"
		}
	}
	var out json.RawMessage
	if body != nil {
		err = client.PostJSON(ctx, path, body, &out)
	} else {
		err = client.GetJSON(ctx, path, &out)
	}
	if err != nil {
		return baselineRequestError(err, body != nil)
	}
	return cli.PrintJSON(cmd.OutOrStdout(), out)
}
