package main

import (
	"encoding/json"
	"net/url"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func init() { baselineSubcommands = append(baselineSubcommands, newIntentChecksCmd) }

func newIntentChecksCmd() *cobra.Command {
	root := &cobra.Command{Use: "intent-check", Short: "Request or inspect scoped intent verification"}
	root.PersistentFlags().String("output", "json", "Output format (json)")
	for _, action := range []string{"request", "list", "get"} {
		cmd := &cobra.Command{Use: action + " <project-id>", Args: cobra.ExactArgs(1), RunE: runIntentCheck}
		switch action {
		case "request":
			cmd.Short = "Submit a scoped verification request from a Wiki Agent turn"
			cmd.Long = `Submit a verification request. Check its phase with intent-check get.
A queued request does not prove the checks passed. If the response is lost,
look up the request with intent-check list before submitting again.`
			cmd.Flags().String("file", "", "JSON request")
			_ = cmd.MarkFlagRequired("file")
		case "get":
			cmd.Short = "Read a verification receipt, its phase and results"
			cmd.Flags().String("check", "", "Check UUID")
			_ = cmd.MarkFlagRequired("check")
		case "list":
			cmd.Short = "Find recorded verification requests by clause, issue or task"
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
	case "get":
		path += "/" + url.PathEscape(mustString(cmd, "check"))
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
