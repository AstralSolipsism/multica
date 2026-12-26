package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

type issueBaselineCLIVersion struct {
	ID             string `json:"id"`
	RevisionNumber int32  `json:"revision_number"`
	VersionState   string `json:"version_state"`
}

type issueBaselineCLIClause struct {
	ID        string                    `json:"id"`
	ClauseKey string                    `json:"clause_key"`
	Title     string                    `json:"title"`
	Versions  []issueBaselineCLIVersion `json:"versions"`
}

type issueBaselineCLIItem struct {
	Origin                string `json:"origin"`
	ID                    string `json:"id"`
	IssueID               string `json:"issue_id"`
	IssueProjectID        string `json:"issue_project_id"`
	TargetProjectID       string `json:"target_project_id"`
	ClauseID              string `json:"clause_id"`
	ClauseKey             string `json:"clause_key"`
	Title                 string `json:"title"`
	PageSlug              string `json:"page_slug"`
	PageTitle             string `json:"page_title"`
	RelationKind          string `json:"relation_kind"`
	BasisClauseVersionID  string `json:"basis_clause_version_id"`
	TargetClauseVersionID string `json:"target_clause_version_id"`
	RevisionNumber        int32  `json:"revision_number"`
	QuoteExact            string `json:"quote_exact"`
}

func newIssueBaselineCmd() *cobra.Command {
	root := &cobra.Command{Use: "baseline", Short: "Bind issues to project baseline clauses"}
	for _, action := range []string{"list", "bind", "unbind"} {
		c := &cobra.Command{Use: action + " <issue-id>", Args: cobra.ExactArgs(1), RunE: runIssueBaseline}
		c.Flags().String("output", "text", "Output format: text or json")
		if action != "list" {
			c.Flags().String("project", "", "Target project ID (defaults to the issue project)")
			c.Flags().String("clause", "", "Target clause key or UUID")
			c.Flags().String("relation", "", "Relation: follows, changes or verifies")
			c.Flags().String("basis-version", "", "Basis version vN or UUID")
			c.Flags().String("target-version", "", "Target version vN or UUID")
			_ = c.MarkFlagRequired("clause")
			_ = c.MarkFlagRequired("relation")
		}
		root.AddCommand(c)
	}
	return root
}

func issueBaselineVersionID(value string, clause issueBaselineCLIClause) (string, error) {
	if value == "" {
		return "", nil
	}
	if !strings.HasPrefix(value, "v") {
		return value, nil
	}
	n, err := strconv.Atoi(strings.TrimPrefix(value, "v"))
	if err != nil || n < 1 {
		return "", fmt.Errorf("version %q must be vN or a UUID", value)
	}
	for _, version := range clause.Versions {
		if version.RevisionNumber == int32(n) {
			return version.ID, nil
		}
	}
	return "", fmt.Errorf("revision v%d was not found for clause %s", n, clause.ClauseKey)
}

func loadIssueBaselineCLIClause(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, issueID string) (string, issueBaselineCLIClause, error) {
	projectID := mustString(cmd, "project")
	if projectID == "" {
		var issue struct {
			ProjectID string `json:"project_id"`
		}
		if err := client.GetJSON(ctx, "/api/issues/"+url.PathEscape(issueID), &issue); err != nil {
			return "", issueBaselineCLIClause{}, err
		}
		if issue.ProjectID == "" {
			return "", issueBaselineCLIClause{}, fmt.Errorf("issue has no project; pass --project explicitly")
		}
		projectID = issue.ProjectID
	} else {
		project, err := resolveIDByPrefix(ctx, client, "project", projectID, fetchProjectCandidates)
		if err != nil {
			return "", issueBaselineCLIClause{}, err
		}
		projectID = project.ID
	}
	var clauses []issueBaselineCLIClause
	if err := client.GetJSON(ctx, "/api/projects/"+url.PathEscape(projectID)+"/baseline/clauses", &clauses); err != nil {
		return "", issueBaselineCLIClause{}, err
	}
	ref := mustString(cmd, "clause")
	var match *issueBaselineCLIClause
	for i := range clauses {
		if clauses[i].ID != ref && clauses[i].ClauseKey != ref {
			continue
		}
		if match != nil {
			return "", issueBaselineCLIClause{}, fmt.Errorf("clause %q is ambiguous; use its UUID", ref)
		}
		match = &clauses[i]
	}
	if match == nil {
		return "", issueBaselineCLIClause{}, fmt.Errorf("clause %q was not found in project %s", ref, projectID)
	}
	return projectID, *match, nil
}

func runIssueBaseline(cmd *cobra.Command, args []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	issue, err := resolveIssueRef(ctx, client, args[0])
	if err != nil {
		return err
	}
	path := "/api/issues/" + url.PathEscape(issue.ID) + "/baseline-bindings"
	if cmd.Name() == "list" {
		var raw json.RawMessage
		if err = client.GetJSON(ctx, path, &raw); err != nil {
			return baselineRequestError(err, false)
		}
		if mustString(cmd, "output") == "json" {
			return cli.PrintJSON(cmd.OutOrStdout(), raw)
		}
		var result struct {
			Items           []issueBaselineCLIItem `json:"items"`
			RestrictedCount int                    `json:"restricted_count"`
		}
		if err = json.Unmarshal(raw, &result); err != nil {
			return err
		}
		for _, item := range result.Items {
			if item.Origin == "revision_source" {
				fmt.Fprintf(cmd.OutOrStdout(), "revision_source %s v%d %s\n", item.PageSlug, item.RevisionNumber, item.QuoteExact)
				continue
			}
			fmt.Fprintf(cmd.OutOrStdout(), "%s %s %s %s %s\n", item.ID, item.RelationKind, item.ClauseKey, item.Title, item.TargetClauseVersionID)
		}
		if result.RestrictedCount > 0 {
			fmt.Fprintf(cmd.OutOrStdout(), "%d restricted reference(s)\n", result.RestrictedCount)
		}
		return nil
	}
	projectID, clause, err := loadIssueBaselineCLIClause(ctx, cmd, client, issue.ID)
	if err != nil {
		return baselineRequestError(err, cmd.Name() == "bind")
	}
	basis, err := issueBaselineVersionID(mustString(cmd, "basis-version"), clause)
	if err != nil {
		return err
	}
	target, err := issueBaselineVersionID(mustString(cmd, "target-version"), clause)
	if err != nil {
		return err
	}
	if cmd.Name() == "bind" {
		body := map[string]any{"project_id": projectID, "clause_id": clause.ID, "relation_kind": mustString(cmd, "relation")}
		if basis != "" {
			body["basis_clause_version_id"] = basis
		}
		if target != "" {
			body["target_clause_version_id"] = target
		}
		var raw json.RawMessage
		if err = client.PostJSON(ctx, path, body, &raw); err != nil {
			return baselineRequestError(err, true)
		}
		if mustString(cmd, "output") == "json" {
			return cli.PrintJSON(cmd.OutOrStdout(), raw)
		}
		var result struct {
			ID string `json:"id"`
		}
		if err = json.Unmarshal(raw, &result); err != nil {
			return err
		}
		fmt.Fprintf(cmd.OutOrStdout(), "Bound %s %s %s\n", result.ID, mustString(cmd, "relation"), clause.ClauseKey)
		return nil
	}
	var result struct {
		Items []issueBaselineCLIItem `json:"items"`
	}
	if err = client.GetJSON(ctx, path, &result); err != nil {
		return baselineRequestError(err, false)
	}
	var bindingID string
	for _, item := range result.Items {
		if item.Origin != "clause_binding" || item.TargetProjectID != projectID || item.ClauseID != clause.ID || item.RelationKind != mustString(cmd, "relation") {
			continue
		}
		if basis != "" && item.BasisClauseVersionID != basis || target != "" && item.TargetClauseVersionID != target {
			continue
		}
		bindingID = item.ID
		break
	}
	if bindingID == "" {
		return fmt.Errorf("matching baseline binding was not found or is restricted")
	}
	if err = client.DeleteJSON(ctx, path+"/"+url.PathEscape(bindingID)); err != nil {
		return baselineRequestError(err, true)
	}
	if mustString(cmd, "output") == "json" {
		return cli.PrintJSON(cmd.OutOrStdout(), map[string]any{"deleted": true, "id": bindingID})
	}
	fmt.Fprintf(cmd.OutOrStdout(), "Unbound %s %s %s\n", bindingID, mustString(cmd, "relation"), clause.ClauseKey)
	return nil
}

func init() {
	issueCmd.AddCommand(newIssueBaselineCmd())
}
