package main

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
	"net/url"
)

var baselineCmd = newLabrastroProjectBaselineCmd()

func init() { baselineCmd.AddCommand(newClauseCmd()) }

func newClauseCmd() *cobra.Command {
	root := &cobra.Command{Use: "clause", Short: "Inspect and approve Wiki clause versions"}
	for _, action := range []string{"list", "get", "approve-pending", "activate"} {
		c := &cobra.Command{Use: action + " <project-id>", Args: cobra.ExactArgs(1), RunE: runClause}
		c.Flags().String("output", "text", "text or json")
		if action == "list" {
			for _, key := range []string{"page", "kind", "state"} {
				c.Flags().String(key, "", "Filter by "+key)
			}
			c.Flags().Bool("include-history", false, "Include retired clauses and older versions")
		} else {
			c.Use += " <clause-id>"
			c.Args = cobra.ExactArgs(2)
		}
		if action == "approve-pending" || action == "activate" {
			c.Flags().String("version", "", "Clause version UUID")
			_ = c.MarkFlagRequired("version")
		}
		if action == "approve-pending" {
			c.Flags().String("scope", "", "JSON object with kind bound_issues (issue_ids), milestone (milestone), or new_issues")
			c.Flags().String("activation-rule", "manual_decider", "manual_decider or on_bound_issues_done")
		}
		root.AddCommand(c)
	}
	return root
}
func runClause(cmd *cobra.Command, args []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	project, err := resolveIDByPrefix(ctx, client, "project", args[0], func(ctx context.Context, client *cli.APIClient) ([]idCandidate, error) {
		return fetchProjectCandidates(ctx, client)
	})
	if err != nil {
		return err
	}
	path := "/api/projects/" + project.ID + "/baseline/clauses"
	if len(args) == 2 {
		path += "/" + url.PathEscape(args[1])
	}
	var raw json.RawMessage
	switch cmd.Name() {
	case "list", "get":
		q := url.Values{}
		if cmd.Name() == "list" {
			for _, key := range []string{"page", "kind", "state"} {
				if v := mustString(cmd, key); v != "" {
					q.Set(key, v)
				}
			}
			if history, _ := cmd.Flags().GetBool("include-history"); history {
				q.Set("include_history", "true")
			}
		}
		err = client.GetJSON(ctx, path+"?"+q.Encode(), &raw)
	default:
		body := map[string]any{"clause_version_id": mustString(cmd, "version")}
		if cmd.Name() == "approve-pending" {
			scope := json.RawMessage(mustString(cmd, "scope"))
			if !json.Valid(scope) {
				return baselineFailure(2, "--scope requires a JSON object")
			}
			body["applies_to_scope"] = scope
			body["activation_rule"] = mustString(cmd, "activation-rule")
			path += "/pending-versions"
		} else {
			path += "/activate"
		}
		err = client.PostJSON(ctx, path, body, &raw)
	}
	if err != nil {
		return baselineRequestError(err, cmd.Name() != "list" && cmd.Name() != "get")
	}
	if mustString(cmd, "output") == "json" {
		return cli.PrintJSON(cmd.OutOrStdout(), raw)
	}
	if cmd.Name() != "list" {
		raw = append(append([]byte{'['}, raw...), ']')
	}
	var items []struct {
		ID       string
		Key      string `json:"clause_key"`
		Versions []struct {
			ID     string
			Number int    `json:"revision_number"`
			State  string `json:"version_state"`
		}
	}
	if err = json.Unmarshal(raw, &items); err != nil {
		return err
	}
	for _, item := range items {
		fmt.Fprintln(cmd.OutOrStdout(), item.Key, item.ID)
		for _, v := range item.Versions {
			fmt.Fprintf(cmd.OutOrStdout(), "  v%d %s %s\n", v.Number, v.State, v.ID)
		}
	}
	return nil
}
