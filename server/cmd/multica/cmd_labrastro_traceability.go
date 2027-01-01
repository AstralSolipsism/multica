package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

type contractClause struct {
	TargetProjectID       string `json:"target_project_id"`
	PageSlug              string `json:"page_slug"`
	SectionAnchor         string `json:"section_anchor"`
	RevisionNumber        int32  `json:"revision_number"`
	RelationKind          string `json:"relation_kind"`
	VersionState          string `json:"version_state"`
	TargetClauseVersionID string `json:"target_clause_version_id"`
	BasisAnchor           string `json:"basis_anchor"`
	ChangeHint            string `json:"change_hint"`
}

func clauseReadCommand(project, slug, anchor string, revision int32) string {
	command := "multica project baseline get " + project + " --page " + slug
	if anchor != "" {
		command += " --section '" + strings.ReplaceAll(anchor, "'", "'\\''") + "'"
	}
	return fmt.Sprintf("%s --revision %d", command, revision)
}

func (c contractClause) Label() string {
	label := fmt.Sprintf("%s %s#%s@v%d (%s)", c.RelationKind, c.PageSlug, c.SectionAnchor, c.RevisionNumber, c.VersionState)
	if c.BasisAnchor != "" {
		label += " · 原版 " + c.BasisAnchor
	}
	if c.ChangeHint != "" {
		label += " · " + c.ChangeHint
	}
	return label + " · `" + clauseReadCommand(c.TargetProjectID, c.PageSlug, c.SectionAnchor, c.RevisionNumber) + "`"
}

func init() { baselineSubcommands = append(baselineSubcommands, newTraceabilityCmd) }

func newTraceabilityCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "traceability <project-id>", Short: "Trace Wiki clauses to issues, PRs and verification evidence", Args: cobra.ExactArgs(1), RunE: runTraceability}
	cmd.Flags().String("clause", "", "Clause key or UUID")
	cmd.Flags().String("component", "", "C4 component FQN")
	cmd.Flags().String("issue", "", "Issue UUID or identifier")
	cmd.Flags().String("state", "", "unregistered, unverified, verified or needs_confirmation")
	cmd.Flags().String("output", "table", "Output format: table or json")
	return cmd
}

func runTraceability(cmd *cobra.Command, args []string) error {
	format := mustString(cmd, "output")
	if format != "table" && format != "json" {
		return baselineFailure(2, "--output must be table or json")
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
	q := url.Values{}
	for _, key := range []string{"clause", "component", "state"} {
		if v := mustString(cmd, key); v != "" {
			q.Set(key, v)
		}
	}
	if ref := mustString(cmd, "issue"); ref != "" {
		issue, err := resolveIssueRef(ctx, client, ref)
		if err != nil {
			return err
		}
		q.Set("issue", issue.ID)
	}
	var raw json.RawMessage
	if err = client.GetJSON(ctx, "/api/projects/"+project.ID+"/baseline/traceability?"+q.Encode(), &raw); err != nil {
		return baselineRequestError(err, false)
	}
	out := cmd.OutOrStdout()
	if format == "json" {
		return cli.PrintJSON(out, raw)
	}
	var result struct {
		Restricted int `json:"restricted_cross_project_count"`
		Items      []struct {
			Current    string `json:"current_applicability"`
			Components []struct {
				FQN, Status  string
				Paths, Tests []string
			}
			History []struct {
				Revision int32     `json:"revision_number"`
				IssueID  string    `json:"issue_id"`
				PR       string    `json:"pull_request_id"`
				Stage    string    `json:"stage_kind"`
				At       time.Time `json:"created_at"`
			} `json:"historical_verifications"`
			Key      string                 `json:"clause_key"`
			Sources  []issueBaselineCLIItem `json:"revision_sources"`
			Bindings []struct {
				issueBaselineCLIItem
				Current string `json:"current_applicability"`
				Cells   struct{ Implementation, Tests, Review, QA string }
				Patches []struct {
					Evidence []any `json:"test_evidence"`
					Number   int32
					State    string
					Head     string         `json:"head_sha"`
					Base     string         `json:"base_sha"`
					Boundary string         `json:"boundary_status"`
					CheckID  string         `json:"check_id"`
					Scope    map[string]any `json:"boundary_scope"`
					URL      string         `json:"html_url"`
				}
				Verdicts []struct {
					reviewVerdict
					PR        string `json:"pull_request_id"`
					Clause    contractClause
					ActorType string    `json:"actor_type"`
					ActorID   string    `json:"actor_id"`
					CreatedAt time.Time `json:"created_at"`
				}
				Receipts []struct {
					Step    string `json:"workflow_step"`
					Clause  contractClause
					Omitted bool
				}
				Notes []struct {
					Column, Reason string
					CommentID      string `json:"comment_id"`
				}
			}
		}
	}
	if err = json.Unmarshal(raw, &result); err != nil {
		return err
	}
	for _, row := range result.Items {
		fmt.Fprintln(out, row.Key, row.Current)
		for _, c := range row.Components {
			fmt.Fprintln(out, "  C4", c.FQN, c.Status, strings.Join(c.Paths, ", "), strings.Join(c.Tests, ", "))
		}
		for _, b := range row.Bindings {
			fmt.Fprint(out, "  clause_binding ", b.IssueIdentifier, " ", b.IssueTitle, " ", b.RelationKind)
			b.printVersions(out)
			fmt.Fprintln(out, " ", b.Current)
			fmt.Fprintf(out, "    implementation=%s tests=%s review=%s qa=%s\n", b.Cells.Implementation, b.Cells.Tests, b.Cells.Review, b.Cells.QA)
			if b.Target != nil {
				fmt.Fprintln(out, "   ", clauseReadCommand(project.ID, b.PageSlug, b.SectionAnchor, b.Target.RevisionNumber))
			}
			for _, receipt := range b.Receipts {
				fmt.Fprintln(out, "    receipt", receipt.Step, "omitted="+fmt.Sprint(receipt.Omitted), receipt.Clause.Label())
			}
			for _, p := range b.Patches {
				fmt.Fprintf(out, "    PR #%d %s %s..%s %s %s\n", p.Number, p.State, p.Base, p.Head, p.Boundary, p.URL)
				printBoundaryScope(out, p.CheckID, p.Scope)
				printTestEvidence(out, p.Evidence)
			}
			for _, v := range b.Verdicts {
				fmt.Fprintf(out, "    %s %s %s %s PR=%s v%d %s actor=%s/%s\n", v.Stage, v.Verdict, v.Validity, v.ID, v.PR, v.Clause.RevisionNumber, v.CreatedAt.UTC().Format(time.RFC3339), v.ActorType, v.ActorID)
				if b.Target == nil || v.Clause.RevisionNumber != b.Target.RevisionNumber || v.Clause.PageSlug != b.PageSlug {
					fmt.Fprintln(out, "     ", clauseReadCommand(project.ID, v.Clause.PageSlug, v.Clause.SectionAnchor, v.Clause.RevisionNumber))
				}
				printReviewEvidence(out, "      ", v.SourceMismatch, v.Evidence)
			}
			for _, n := range b.Notes {
				fmt.Fprintln(out, "    N/A", n.Column, n.CommentID, n.Reason)
			}
		}
		for _, h := range row.History {
			fmt.Fprintf(out, "  historical_verification v%d issue=%s PR=%s %s %s\n", h.Revision, h.IssueID, h.PR, h.Stage, h.At.UTC().Format(time.RFC3339))
		}
		for _, v := range row.Sources {
			fmt.Fprintln(out, "  revision_source", v.IssueIdentifier, v.PageSlug, fmt.Sprintf("v%d", v.RevisionNumber))
		}
	}
	if result.Restricted > 0 {
		fmt.Fprintf(out, "%d restricted reference(s)\n", result.Restricted)
	}
	return nil
}
