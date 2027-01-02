package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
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
	IssueIdentifier       string                   `json:"issue_identifier"`
	IssueTitle            string                   `json:"issue_title"`
	SectionAnchor         string                   `json:"section_anchor"`
	Origin                string                   `json:"origin"`
	ID                    string                   `json:"id"`
	IssueID               string                   `json:"issue_id"`
	IssueProjectID        string                   `json:"issue_project_id"`
	TargetProjectID       string                   `json:"target_project_id"`
	ClauseID              string                   `json:"clause_id"`
	ClauseKey             string                   `json:"clause_key"`
	Title                 string                   `json:"title"`
	PageSlug              string                   `json:"page_slug"`
	PageTitle             string                   `json:"page_title"`
	RelationKind          string                   `json:"relation_kind"`
	Historical            bool                     `json:"historical"`
	BasisClauseVersionID  string                   `json:"basis_clause_version_id"`
	TargetClauseVersionID string                   `json:"target_clause_version_id"`
	RevisionNumber        int32                    `json:"revision_number"`
	QuoteExact            string                   `json:"quote_exact"`
	Basis                 *issueBaselineCLIVersion `json:"basis"`
	Target                *issueBaselineCLIVersion `json:"target"`
}

func newIssueBaselineCmd() *cobra.Command {
	root := &cobra.Command{Use: "baseline", Short: "Bind issues to project baseline clauses"}
	for _, sub := range []struct{ name, short string }{
		{"list", "Read clause bindings, target versions and Wiki revision sources"},
		{"bind", "Link an issue to a clause it follows, changes or verifies"},
		{"unbind", "Remove one matching clause binding from an issue"},
	} {
		action := sub.name
		c := &cobra.Command{Short: sub.short, Use: action + " <issue-id>", Args: cobra.ExactArgs(1), RunE: runIssueBaseline}
		c.Flags().String("output", "text", "Output format: text, table or json")
		if action == "bind" {
			c.Flags().String("decision-input", "", "Wiki Agent only: current project decider input authorizing this binding")
			c.Long = `Bind an issue to a clause. For changes, identify the original basis and
the intended target. Use project baseline clause list to check versions first.
After a write or lost response, check issue baseline list before retrying.`
			c.Example = "  multica issue baseline bind ISSUE --clause BR-4 --relation changes --basis-version v2 --target-version v3"
		}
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

func loadIssueBaselineCLIProject(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, issueID string) (string, error) {
	projectID := mustString(cmd, "project")
	if projectID == "" {
		var issue struct {
			ProjectID string `json:"project_id"`
		}
		if err := client.GetJSON(ctx, "/api/issues/"+url.PathEscape(issueID), &issue); err != nil {
			return "", err
		}
		if issue.ProjectID == "" {
			return "", fmt.Errorf("issue has no project; pass --project explicitly")
		}
		projectID = issue.ProjectID
	} else {
		project, err := resolveIDByPrefix(ctx, client, "project", projectID, fetchProjectCandidates)
		if err != nil {
			return "", err
		}
		projectID = project.ID
	}
	return projectID, nil
}

func loadIssueBaselineCLIClause(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, issueID string) (string, issueBaselineCLIClause, error) {
	projectID, err := loadIssueBaselineCLIProject(ctx, cmd, client, issueID)
	if err != nil {
		return "", issueBaselineCLIClause{}, err
	}
	var clauses []issueBaselineCLIClause
	if err := client.GetJSON(ctx, "/api/projects/"+url.PathEscape(projectID)+"/baseline/clauses?include_history=true", &clauses); err != nil {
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

func issueBaselineCLIItemVersionMatches(value, id string, version *issueBaselineCLIVersion) (bool, error) {
	if value == "" {
		return true, nil
	}
	if !strings.HasPrefix(value, "v") {
		return value == id, nil
	}
	n, err := strconv.Atoi(strings.TrimPrefix(value, "v"))
	if err != nil || n < 1 {
		return false, fmt.Errorf("version %q must be vN or a UUID", value)
	}
	return version != nil && version.RevisionNumber == int32(n), nil
}

func issueBaselineBindError(err error, writing bool) error {
	switch cli.ServerErrorCode(err) {
	case "engineering_disabled":
		return baselineFailure(1, "cannot change clause bindings (HTTP 409, engineering_disabled). Enable Engineering in both the issue project and the clause project.")
	case "baseline_binding_historical":
		return baselineFailure(1, "this clause and relation are preserved from a previous project (HTTP 409, baseline_binding_historical). Bind them on a new issue in the current project.")
	}
	return baselineRequestError(err, writing)
}

func runIssueBaseline(cmd *cobra.Command, args []string) error {
	output, err := engineeringOutputFormat(cmd)
	if err != nil {
		return err
	}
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
		if output == "json" {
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
			out := cmd.OutOrStdout()
			fmt.Fprintf(out, "%s %s %s %s %s", item.ID, item.RelationKind, item.ClauseKey, item.Title, item.TargetClauseVersionID)
			item.printVersions(out)
			fmt.Fprintln(out)
		}
		if result.RestrictedCount > 0 {
			fmt.Fprintf(cmd.OutOrStdout(), "%d restricted reference(s)\n", result.RestrictedCount)
		}
		return nil
	}
	if cmd.Name() == "bind" {
		projectID, clause, err := loadIssueBaselineCLIClause(ctx, cmd, client, issue.ID)
		if err != nil {
			return issueBaselineBindError(err, false)
		}
		basis, err := issueBaselineVersionID(mustString(cmd, "basis-version"), clause)
		if err != nil {
			return err
		}
		target, err := issueBaselineVersionID(mustString(cmd, "target-version"), clause)
		if err != nil {
			return err
		}
		body := map[string]any{"project_id": projectID, "clause_id": clause.ID, "relation_kind": mustString(cmd, "relation")}
		setWikiDecisionSource(cmd, body)
		if basis != "" {
			body["basis_clause_version_id"] = basis
		}
		if target != "" {
			body["target_clause_version_id"] = target
		}
		var raw json.RawMessage
		if err = client.PostJSON(ctx, path, body, &raw); err != nil {
			return issueBaselineBindError(err, true)
		}
		if output == "json" {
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
	projectID, err := loadIssueBaselineCLIProject(ctx, cmd, client, issue.ID)
	if err != nil {
		return baselineRequestError(err, false)
	}
	var result struct {
		Items []issueBaselineCLIItem `json:"items"`
	}
	if err = client.GetJSON(ctx, path, &result); err != nil {
		return baselineRequestError(err, false)
	}
	var match *issueBaselineCLIItem
	clauseRef := mustString(cmd, "clause")
	for i := range result.Items {
		item := &result.Items[i]
		if item.Origin != "clause_binding" || item.TargetProjectID != projectID || item.RelationKind != mustString(cmd, "relation") || item.ClauseID != clauseRef && item.ClauseKey != clauseRef {
			continue
		}
		basisMatches, matchErr := issueBaselineCLIItemVersionMatches(mustString(cmd, "basis-version"), item.BasisClauseVersionID, item.Basis)
		if matchErr != nil {
			return matchErr
		}
		targetMatches, matchErr := issueBaselineCLIItemVersionMatches(mustString(cmd, "target-version"), item.TargetClauseVersionID, item.Target)
		if matchErr != nil {
			return matchErr
		}
		if !basisMatches || !targetMatches {
			continue
		}
		if match != nil {
			return fmt.Errorf("clause %q is ambiguous; use its UUID", clauseRef)
		}
		match = item
	}
	if match == nil {
		return fmt.Errorf("matching baseline binding was not found or is restricted")
	}
	if err = client.DeleteJSON(ctx, path+"/"+url.PathEscape(match.ID)); err != nil {
		return issueBaselineBindError(err, true)
	}
	if output == "json" {
		return cli.PrintJSON(cmd.OutOrStdout(), map[string]any{"deleted": true, "id": match.ID})
	}
	fmt.Fprintf(cmd.OutOrStdout(), "Unbound %s %s %s\n", match.ID, mustString(cmd, "relation"), match.ClauseKey)
	return nil
}

var issueBaselineCmd = newIssueBaselineCmd()

func init() {
	issueCmd.AddCommand(issueBaselineCmd)
}

func (item issueBaselineCLIItem) printVersions(out io.Writer) {
	if item.Historical {
		fmt.Fprint(out, " [historical]")
		if item.IssueProjectID != "" {
			fmt.Fprint(out, " project=", item.IssueProjectID)
		}
	}
	if item.Basis != nil {
		fmt.Fprintf(out, " basis=v%d", item.Basis.RevisionNumber)
	}
	if item.Target != nil {
		fmt.Fprintf(out, " target=v%d", item.Target.RevisionNumber)
	}
}
