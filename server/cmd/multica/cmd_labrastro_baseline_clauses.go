package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"slices"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func init() { baselineSubcommands = append(baselineSubcommands, newClauseCmd) }

const approvalScopeHelp = "JSON scope: bound_issues (issue_ids for eligibility, optional nonempty required_issue_ids subset for mandatory changes), milestone (milestone), or new_issues"

func newClauseCmd() *cobra.Command {
	root := &cobra.Command{Use: "clause", Short: "Inspect and approve Wiki clause versions"}
	for _, sub := range []struct{ name, short string }{
		{"list", "Find clauses by page, kind or version state"},
		{"get", "Read one clause and its versions"},
		{"approve-pending", "Approve a version for a limited scope pending activation"},
		{"activate", "Make an approved pending version effective"},
	} {
		action := sub.name
		c := &cobra.Command{Short: sub.short, Use: action + " <project-id>", Args: cobra.ExactArgs(1), PreRunE: validateTextOutput, RunE: runClause}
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
		if action == "activate" {
			addWikiDecisionFlags(c)
		}
		if action == "approve-pending" {
			c.Long = `Approve a version for the specified scope while the current version stays effective.
Read the clause first. To replace pending requirements, pass the pending version
you reviewed with --replaces-pending-version. On conflict, read the clause again.`
			c.Flags().String("scope", "", approvalScopeHelp)
			_ = c.MarkFlagRequired("scope")
			c.Flags().String("replaces-pending-version", "", "Current pending version UUID when deliberately replacing its requirements")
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
			if replaces := mustString(cmd, "replaces-pending-version"); replaces != "" {
				body["replaces_pending_version_id"] = replaces
			}
			body["applies_to_scope"] = scope
			body["activation_rule"] = mustString(cmd, "activation-rule")
			path += "/pending-versions"
		} else {
			setWikiDecisionSource(cmd, body)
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
			approvalText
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
			v.print(cmd.OutOrStdout())
		}
	}
	return nil
}

type approvalText struct {
	Scope struct {
		Issues   []string `json:"issue_ids"`
		Required []string `json:"required_issue_ids"`
	} `json:"applies_to_scope"`
	Labels     []string `json:"issue_identifiers"`
	Restricted int      `json:"restricted_count"`
	Progress   *struct {
		Bound    map[string]bool `json:"bound_issue_done"`
		Ready    *bool           `json:"can_activate"`
		Recovery string          `json:"recovery_action"`
	} `json:"activation_progress"`
}

func (a approvalText) print(out io.Writer) {
	for i, id := range a.Scope.Issues {
		label := id
		if i < len(a.Labels) {
			label = a.Labels[i]
		}
		role := "eligible only"
		if slices.Contains(a.Scope.Required, id) {
			role = "required"
		}
		fmt.Fprint(out, "    ", label, " · ", role)
		if p := a.Progress; p != nil && p.Ready != nil {
			done, bound := p.Bound[id]
			switch {
			case !bound:
				fmt.Fprint(out, " · no change bound to this version")
			case done:
				fmt.Fprint(out, " · change done")
			default:
				fmt.Fprint(out, " · change pending")
			}
		}
		fmt.Fprintln(out)
	}
	if a.Restricted > 0 {
		fmt.Fprintln(out, "    restricted", a.Restricted, "· ask someone with access to check")
	}
	if p := a.Progress; p != nil && p.Ready != nil {
		fmt.Fprintln(out, "    can_activate", *p.Ready, p.Recovery)
	}
}
