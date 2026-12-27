package main

import (
	"encoding/json"
	"fmt"
	"net/url"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func init() {
	cmd := &cobra.Command{
		Use: "context <issue-id>", Short: "Preview bound clauses and inspect delivered contract snapshots",
		Args: cobra.ExactArgs(1), RunE: runIssueContractContext,
	}
	cmd.Flags().String("output", "text", "Output format: text, table or json")
	issueBaselineCmd.AddCommand(cmd)
}

func runIssueContractContext(cmd *cobra.Command, args []string) error {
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
	var raw json.RawMessage
	if err = client.GetJSON(ctx, "/api/issues/"+url.PathEscape(issue.ID)+"/contract-context?preview=true", &raw); err != nil {
		return baselineRequestError(err, false)
	}
	out := cmd.OutOrStdout()
	if output == "json" {
		return cli.PrintJSON(out, raw)
	}
	var result struct {
		Preview struct {
			Text        string
			UsedRunes   int `json:"used_runes"`
			BudgetRunes int `json:"budget_runes"`
		} `json:"preview"`
		Receipts []struct {
			SnapshotSHA256   string           `json:"snapshot_sha256"`
			AssembledClauses []contractClause `json:"assembled_clauses"`
			OmittedClauses   []contractClause `json:"omitted_clauses"`
			UsedRunes        int              `json:"used_runes"`
			BudgetRunes      int              `json:"budget_runes"`
			IssueProjectID   string           `json:"issue_project_id"`
			TaskID           string           `json:"task_id"`
			TriggerPhase     string           `json:"trigger_phase"`
			WorkflowStep     string           `json:"workflow_step"`
		} `json:"receipts"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return err
	}
	if p := result.Preview; p.Text != "" {
		fmt.Fprintf(out, "Preview (%d/%d runes)\n%s\n", p.UsedRunes, p.BudgetRunes, p.Text)
	} else {
		fmt.Fprintln(out, "No visible bound clauses.")
	}
	fmt.Fprintf(out, "Delivery receipts (%d)\n", len(result.Receipts))
	for _, r := range result.Receipts {
		if r.IssueProjectID != "" {
			fmt.Fprint(out, "project=", r.IssueProjectID, " ")
		}
		fmt.Fprintf(out, "%s %s %s %s (%d/%d runes)\n", r.TaskID, r.TriggerPhase, r.WorkflowStep, r.SnapshotSHA256, r.UsedRunes, r.BudgetRunes)
		for _, c := range r.AssembledClauses {
			fmt.Fprintln(out, "  assembled", c.Label(), c.TargetClauseVersionID)
		}
		for _, c := range r.OmittedClauses {
			fmt.Fprintln(out, "  omitted", c.Label(), c.TargetClauseVersionID)
		}
	}
	return nil
}
