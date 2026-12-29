package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"strings"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func init() {
	issueCmd.AddCommand(newIssueVerdictCmd())
}

func newIssueVerdictCmd() *cobra.Command {
	root := &cobra.Command{Use: "verdict", Short: "Record and inspect review and QA evidence for linked pull requests"}
	for _, action := range []string{"record", "list"} {
		c := &cobra.Command{Use: action + " <issue-id>", Args: cobra.ExactArgs(1), RunE: runIssueVerdict}
		f := c.Flags()
		f.String("output", "text", "Output format: text or json")
		f.String("head-sha", "", "Expected linked PR head")
		f.String("base-sha", "", "Expected linked PR base")
		if action == "record" {
			f.String("stage", "", "admission, primary_review, re_review or qa")
			f.String("verdict", "", "approved, changes_requested, exempted or blocked")
			f.String("pr", "", "Linked PR number or UUID (defaults to the only linked PR)")
			f.StringArray("reviewed-path", nil, "Repository-relative file reviewed (repeatable)")
			f.String("patch-file", "", "Read the reviewed paths from a unified diff")
			f.Bool("request-recheck", false, "Require a scoped QA recheck (qa blocked with a summary or evidence)")
			f.String("recheck-of", "", "Request verdict UUID covered by this QA approval")
			c.MarkFlagsMutuallyExclusive("request-recheck", "recheck-of")
			addWikiDecisionFlags(c)
			f.String("summary-file", "", "UTF-8 review summary")
			f.StringArray("evidence-ref", nil, "General issue comment or attachment UUID (repeatable)")
			f.StringArray("test-passed-ref", nil, "Attest passing tests for this patch and contract using an issue comment or attachment UUID (repeatable)")
			_ = c.MarkFlagRequired("stage")
			_ = c.MarkFlagRequired("verdict")
			c.MarkFlagsOneRequired("reviewed-path", "patch-file")
		} else {
			f.String("since", "", "Verdict UUID the supplied incremental diff starts from")
			f.String("patch-file", "", "Unified diff between the reviewed and current patches (only paths are sent)")
			c.MarkFlagsRequiredTogether("since", "patch-file", "head-sha", "base-sha")
		}
		root.AddCommand(c)
	}
	return root
}

func linkedVerdictPatch(patches []map[string]any, ref string) (map[string]any, error) {
	if ref == "" && len(patches) == 1 {
		ref = strVal(patches[0], "pull_request_id")
	}
	if ref == "" {
		return nil, fmt.Errorf("specify a linked pull request with --pr")
	}
	byID := map[string]map[string]any{}
	for _, p := range patches {
		id := strVal(p, "pull_request_id")
		p["id"] = id
		byID[id] = p
	}
	id, err := matchLinkedPullRequest(patches, ref)
	return byID[id], err
}

func runIssueVerdict(cmd *cobra.Command, args []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	paths, _ := cmd.Flags().GetStringArray("reviewed-path")
	if name := mustString(cmd, "patch-file"); name != "" {
		patch, err := readProjectTextFile(name, "patch-file", 4<<20)
		if err != nil {
			return err
		}
		// An empty diff can be a complete comparison after a rebase.
		if patch != "" || cmd.Name() == "record" {
			delta, err := reviewedPaths(ctx, patch)
			if err != nil {
				return err
			}
			paths = append(paths, delta...)
		}
	}
	issue, err := resolveIssueRef(ctx, client, args[0])
	if err != nil {
		return err
	}
	endpoint := "/api/issues/" + url.PathEscape(issue.ID) + "/verdicts"
	head, base := mustString(cmd, "head-sha"), mustString(cmd, "base-sha")
	if cmd.Name() == "list" && mustString(cmd, "patch-file") != "" {
		q := url.Values{"since": {mustString(cmd, "since")}, "head_sha": {head}, "base_sha": {base}, "changed_path": paths}
		endpoint += "?" + q.Encode()
	}
	var raw json.RawMessage
	if err := client.GetJSON(ctx, endpoint, &raw); err != nil {
		return err
	}
	if cmd.Name() == "record" {
		var current struct {
			Patches []map[string]any `json:"patches"`
			Digest  string           `json:"contract_snapshot_sha256"`
		}
		if err := json.Unmarshal(raw, &current); err != nil {
			return err
		}
		pr, err := linkedVerdictPatch(current.Patches, mustString(cmd, "pr"))
		if err != nil {
			return err
		}
		if strVal(pr, "base_sha") == "" {
			return fmt.Errorf("the linked PR base is unknown; refresh the pull request before recording a verdict")
		}
		if head != "" && head != strVal(pr, "head_sha") || base != "" && base != strVal(pr, "base_sha") {
			return fmt.Errorf("stale_patch: the linked patch has changed")
		}
		refs, _ := cmd.Flags().GetStringArray("evidence-ref")
		body := map[string]any{
			"pull_request_id": pr["pull_request_id"], "head_sha": pr["head_sha"], "base_sha": pr["base_sha"], "contract_snapshot_sha256": current.Digest,
			"stage_kind": mustString(cmd, "stage"), "verdict": mustString(cmd, "verdict"), "reviewed_paths": paths, "evidence_refs": refs,
		}
		if request, _ := cmd.Flags().GetBool("request-recheck"); request {
			body["request_recheck"] = true
			setWikiDecisionSource(cmd, body)
		} else if cmd.Flags().Changed("decision-input") || cmd.Flags().Changed("decision-reason") {
			return fmt.Errorf("--decision-input and --decision-reason require --request-recheck")
		}
		if id := mustString(cmd, "recheck-of"); id != "" {
			body["recheck_of"] = id
		}
		if passed, _ := cmd.Flags().GetStringArray("test-passed-ref"); len(passed) > 0 {
			body["test_passed_refs"] = passed
		}
		if file := mustString(cmd, "summary-file"); file != "" {
			summary, err := readProjectTextFile(file, "summary-file", 1<<20)
			if err != nil {
				return err
			}
			body["summary"] = summary
		}
		if err := client.PostJSON(ctx, endpoint, body, &raw); err != nil {
			return err
		}
	}
	if mustString(cmd, "output") == "json" {
		return cli.PrintJSON(cmd.OutOrStdout(), raw)
	}
	return printIssueVerdicts(cmd, raw)
}

type reviewEvidence struct {
	Kind, ID    string
	Revision    int64
	Unavailable bool
	TestPassed  bool `json:"test_passed"`
}

type reviewVerdict struct {
	ID, Verdict, Validity string
	Stage                 string           `json:"stage_kind"`
	SourceMismatch        bool             `json:"source_mismatch"`
	Evidence              []reviewEvidence `json:"evidence_refs"`
}

func printIssueVerdicts(cmd *cobra.Command, raw json.RawMessage) error {
	type item struct {
		reviewVerdict
		Base          string `json:"base_sha"`
		Head          string `json:"head_sha"`
		Summary       string
		Latest        bool
		Historical    bool
		ActorType     string   `json:"actor_type"`
		ActorID       string   `json:"actor_id"`
		CreatedAt     string   `json:"created_at"`
		ReviewedPaths []string `json:"reviewed_paths"`
		QA            *struct {
			RequestRecheck bool   `json:"request_recheck"`
			RecheckOf      string `json:"recheck_of"`
			DecisionMember string `json:"decision_member_id"`
			DecisionInput  string `json:"decision_input_id"`
			DecisionReason string `json:"decision_reason"`
		} `json:"qa_record"`
		ScopeIncomplete         bool             `json:"scope_incomplete"`
		IncrementalRecheckPaths []string         `json:"incremental_recheck_paths"`
		AffectedClauses         []contractClause `json:"affected_clauses"`
		Components              []string         `json:"affected_components"`
	}
	var list struct {
		Items      []item
		Restricted int `json:"restricted_cross_project_count"`
	}
	if cmd.Name() == "record" {
		var v item
		if err := json.Unmarshal(raw, &v); err != nil {
			return err
		}
		list.Items = []item{v}
	} else if err := json.Unmarshal(raw, &list); err != nil {
		return err
	}
	out := cmd.OutOrStdout()
	if list.Restricted > 0 {
		fmt.Fprintf(out, "Restricted records: %d\n", list.Restricted)
	}
	if len(list.Items) == 0 && list.Restricted == 0 {
		fmt.Fprintln(out, "No review verdicts recorded.")
	}
	for _, v := range list.Items {
		if v.Historical {
			v.Validity = "unknown"
		}
		fmt.Fprintf(out, "%s  %s  %s  %s  base=%s head=%s", v.ID, v.Stage, v.Verdict, v.Validity, v.Base, v.Head)
		if !v.Latest {
			fmt.Fprint(out, "  historical")
		}
		fmt.Fprintln(out)
		if v.QA != nil {
			fmt.Fprintf(out, "  %s %s at %s\n", v.ActorType, v.ActorID, v.CreatedAt)
			if v.QA.RequestRecheck {
				fmt.Fprintln(out, "  requested QA recheck for", strings.Join(v.ReviewedPaths, ", "))
				if v.QA.DecisionInput != "" {
					fmt.Fprintf(out, "  member input %s by %s\n", v.QA.DecisionInput, v.QA.DecisionMember)
				} else if v.QA.DecisionReason != "" {
					fmt.Fprintln(out, "  agent decision ·", v.QA.DecisionReason)
				}
			} else if v.QA.RecheckOf != "" {
				fmt.Fprintf(out, "  recheck of %s for %s\n", v.QA.RecheckOf, strings.Join(v.ReviewedPaths, ", "))
			}
		}
		if v.Summary != "" {
			fmt.Fprintln(out, v.Summary)
		}
		printReviewEvidence(out, "  ", v.SourceMismatch, v.Evidence)
		if v.ScopeIncomplete {
			fmt.Fprintln(out, "  Partial scope. Supply the patch delta with --since and --patch-file.")
		}
		for _, file := range v.IncrementalRecheckPaths {
			fmt.Fprintln(out, "  recheck", file)
		}
		if len(v.Components) > 0 {
			fmt.Fprintln(out, "  components", strings.Join(v.Components, ", "))
		}
		for _, c := range v.AffectedClauses {
			fmt.Fprintln(out, "  clause", c.Label())
		}
	}
	return nil
}

func printReviewEvidence(out io.Writer, indent string, sourceMismatch bool, evidence []reviewEvidence) {
	if sourceMismatch {
		fmt.Fprintln(out, indent+"review_source_mismatch")
	}
	for _, e := range evidence {
		fmt.Fprintf(out, "%s%s %s revision=%d unavailable=%t", indent, e.Kind, e.ID, e.Revision, e.Unavailable)
		if e.TestPassed {
			fmt.Fprint(out, " test_passed")
		}
		fmt.Fprintln(out)
	}
}
