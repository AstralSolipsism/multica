package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/util"
	"github.com/spf13/cobra"
)

func init() {
	issueCmd.AddCommand(newIssueVerdictCmd())
}

func newIssueVerdictCmd() *cobra.Command {
	root := &cobra.Command{Use: "verdict", Short: "Record and inspect review and QA evidence for linked pull requests"}
	for _, action := range []string{"record", "list"} {
		c := &cobra.Command{Use: action + " <issue-id>", Args: cobra.ExactArgs(1), PreRunE: validateTextOutput, RunE: runIssueVerdict}
		f := c.Flags()
		f.String("output", "text", "Output format: text or json")
		f.String("head-sha", "", "Expected linked PR head")
		f.String("base-sha", "", "Expected linked PR base")
		if action == "record" {
			c.Short = "Record a review or QA verdict for the reviewed patch and contract"
			c.Long = `Append your review or QA decision for a linked PR. Before reviewing, run
issue verdict list --output json. Pin the reviewed head, base and contract digest
(pass --contract-snapshot-sha256="" for an empty digest). If they change, review
the affected scope again. On a lost response, check list before any retry.`
			c.Example = "  multica issue verdict record ISSUE --pr 12 --stage primary_review --verdict approved --head-sha HEAD --base-sha BASE --contract-snapshot-sha256 DIGEST --patch-file reviewed.diff --output json"
			f.String("contract-snapshot-sha256", "", "Expected contract_snapshot_sha256 from verdict list (empty for no bindings)")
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
			c.Short = "Read verdict history, current validity and incremental recheck paths"
			c.Long = `Read current PR comparisons, contract digest and verdict history as JSON
with --output json. Check latest, validity, signer and evidence. For an incremental
review, supply the previous verdict ID and the delta to the current comparison.`
			c.Example = "  multica issue verdict list ISSUE --since VERDICT_ID --patch-file delta.diff --head-sha HEAD --base-sha BASE --output json"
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

func verdictUUID(raw string) ([16]byte, bool) {
	id, err := util.ParseUUID(raw)
	// Scan accepts compact IDs and skips separator positions. Require the wire format.
	return id.Bytes, err == nil && strings.EqualFold(raw, id.String())
}

func verdictBody(cmd *cobra.Command, paths []string) (map[string]any, error) {
	if pr := strings.TrimSpace(mustString(cmd, "pr")); pr != "" {
		// Linked PR numbers are positive int32s matched by their decimal text.
		number := strings.TrimPrefix(pr, "#")
		_, err := strconv.ParseUint(number, 10, 31)
		if _, ok := verdictUUID(pr); !ok && (err != nil || strings.HasPrefix(number, "0")) {
			return nil, fmt.Errorf("--pr requires a linked PR number or UUID")
		}
	}
	if digest := mustString(cmd, "contract-snapshot-sha256"); digest != "" {
		if _, err := hex.DecodeString(digest); len(digest) != 64 || err != nil {
			return nil, fmt.Errorf("--contract-snapshot-sha256 requires a SHA-256 digest or an empty value")
		}
	}
	if utf8.RuneCountInString(strings.TrimSpace(mustString(cmd, "decision-reason"))) > 500 {
		return nil, fmt.Errorf("--decision-reason must be at most 500 characters")
	}
	paths, err := util.NormalizeSparsePaths(paths)
	if err != nil || len(paths) == 0 {
		return nil, fmt.Errorf("invalid_reviewed_paths: supply repository-relative paths")
	}
	var summary string
	if file := mustString(cmd, "summary-file"); file != "" {
		summary, err = readProjectTextFile(file, "summary-file", 1<<20)
		if err != nil {
			return nil, err
		}
	}
	refs, _ := cmd.Flags().GetStringArray("evidence-ref")
	passed, _ := cmd.Flags().GetStringArray("test-passed-ref")
	request, _ := cmd.Flags().GetBool("request-recheck")
	answer := mustString(cmd, "recheck-of")
	d := engineering.ReviewDecision{
		Stage: mustString(cmd, "stage"), Verdict: mustString(cmd, "verdict"), RequestRecheck: request, AnswerRecheck: answer != "",
		HasReason: strings.TrimSpace(summary) != "" || len(refs) > 0, TestPassed: len(passed) > 0,
	}
	if code := d.InvalidCode(); code != "" {
		return nil, fmt.Errorf("%s: check --stage, --verdict, evidence and QA recheck options", code)
	}
	seen := make(map[[16]byte]bool)
	for _, ref := range slices.Concat(refs, passed) {
		id, ok := verdictUUID(ref)
		if !ok || seen[id] {
			return nil, fmt.Errorf("invalid_review_evidence: use each comment or attachment UUID once")
		}
		seen[id] = true
	}
	body := map[string]any{"stage_kind": d.Stage, "verdict": d.Verdict, "reviewed_paths": paths, "evidence_refs": refs}
	if len(passed) > 0 {
		body["test_passed_refs"] = passed
	}
	if summary != "" {
		body["summary"] = summary
	}
	if request {
		body["request_recheck"] = true
		setWikiDecisionSource(cmd, body)
	} else if cmd.Flags().Changed("decision-input") || cmd.Flags().Changed("decision-reason") {
		return nil, fmt.Errorf("--decision-input and --decision-reason require --request-recheck")
	}
	if answer != "" {
		body["recheck_of"] = answer
	}
	return body, nil
}

func runIssueVerdict(cmd *cobra.Command, args []string) error {
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	for _, flag := range []string{"head-sha", "base-sha", "pr", "summary-file", "patch-file", "decision-reason"} {
		if cmd.Flags().Changed(flag) && strings.TrimSpace(mustString(cmd, flag)) == "" {
			return fmt.Errorf("--%s must not be empty", flag)
		}
	}
	for _, flag := range []string{"decision-input", "recheck-of", "since"} {
		if cmd.Flags().Changed(flag) {
			if _, ok := verdictUUID(mustString(cmd, flag)); !ok {
				return fmt.Errorf("--%s requires a UUID", flag)
			}
		}
	}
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
	var body map[string]any
	var err error
	if cmd.Name() == "record" {
		body, err = verdictBody(cmd, paths)
		if err != nil {
			return err
		}
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	issue, err := resolveIssueRef(ctx, client, args[0])
	if err != nil {
		return err
	}
	endpoint := "/api/issues/" + url.PathEscape(issue.ID) + "/verdicts"
	head, base := mustString(cmd, "head-sha"), mustString(cmd, "base-sha")
	if since := mustString(cmd, "since"); since != "" {
		q := url.Values{"since": {since}, "head_sha": {head}, "base_sha": {base}, "changed_path": paths}
		endpoint += "?" + q.Encode()
	}
	var raw json.RawMessage
	if err := client.GetJSON(ctx, endpoint, &raw); err != nil {
		return err
	}
	var list struct {
		Patches    []map[string]any `json:"patches"`
		Digest     *string          `json:"contract_snapshot_sha256"`
		Items      []verdictItem
		Restricted int `json:"restricted_cross_project_count"`
	}
	if err := json.Unmarshal(raw, &list); err != nil || list.Digest == nil || list.Items == nil {
		return fmt.Errorf("invalid_verdict_list: could not verify the current contract and review history")
	}
	if body == nil {
		if mustString(cmd, "output") == "json" {
			return cli.PrintJSON(cmd.OutOrStdout(), raw)
		}
		return printIssueVerdicts(cmd.OutOrStdout(), list.Items, list.Restricted)
	}
	pr, err := linkedVerdictPatch(list.Patches, mustString(cmd, "pr"))
	if err != nil {
		return err
	}
	if strVal(pr, "base_sha") == "" || strVal(pr, "head_sha") == "" {
		return fmt.Errorf("review_patch_required: refresh the linked PR before recording a verdict")
	}
	if head != "" && head != pr["head_sha"] || base != "" && base != pr["base_sha"] {
		return fmt.Errorf("stale_patch: the linked patch has changed")
	}
	if cmd.Flags().Changed("contract-snapshot-sha256") && mustString(cmd, "contract-snapshot-sha256") != *list.Digest {
		return fmt.Errorf("stale_contract: the reviewed contract has changed")
	}
	body["pull_request_id"], body["head_sha"], body["base_sha"] = pr["pull_request_id"], pr["head_sha"], pr["base_sha"]
	body["contract_snapshot_sha256"] = *list.Digest
	return submitVerdict(ctx, cmd, client, endpoint, issue.ID, body)
}

func submitVerdict(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, endpoint, issueID string, body map[string]any) error {
	lookup := "issue verdict list " + issueID + " --output json"
	raw, _, err := client.PostJSONRaw(ctx, endpoint, body)
	var failure *cli.HTTPError
	if errors.As(err, &failure) && failure.StatusCode < 500 {
		code := cli.ServerErrorCode(err)
		if code != "" {
			code = " " + code
		}
		return cli.WithUserMessage(fmt.Sprintf("verdict_rejected (HTTP %d)%s: %s", failure.StatusCode, code, cli.UserMessage(err)), err)
	}
	var receipt verdictItem
	if err == nil {
		err = json.Unmarshal(raw, &receipt)
		if err == nil && (receipt.ID == "" || receipt.PR != body["pull_request_id"] || receipt.Head != body["head_sha"] ||
			receipt.Base != body["base_sha"] || receipt.Digest == nil || *receipt.Digest != body["contract_snapshot_sha256"] ||
			receipt.Stage != body["stage_kind"] || receipt.Verdict != body["verdict"] || receipt.Validity != "valid" || !receipt.Latest ||
			!slices.Equal(receipt.ReviewedPaths, body["reviewed_paths"].([]string))) {
			err = fmt.Errorf("missing or mismatched verdict receipt")
		}
	}
	if err != nil {
		return cli.WithUserMessage(fmt.Sprintf("verdict_outcome_unknown: do not repeat the write. Run %s and compare the signer, decision, paths and evidence for pull_request_id=%s stage_kind=%s head_sha=%s base_sha=%s contract_snapshot_sha256=%q",
			lookup, body["pull_request_id"], body["stage_kind"], body["head_sha"], body["base_sha"], body["contract_snapshot_sha256"]), err)
	}
	if mustString(cmd, "output") == "json" {
		err = cli.PrintJSON(cmd.OutOrStdout(), json.RawMessage(raw))
	} else {
		err = printIssueVerdicts(cmd.OutOrStdout(), []verdictItem{receipt}, 0)
	}
	return cli.WithUserMessage("verdict_recorded: "+receipt.ID+" saved but output failed. Run "+lookup, err)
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

type verdictItem struct {
	PR     string  `json:"pull_request_id"`
	Digest *string `json:"contract_snapshot_sha256"`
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

func printIssueVerdicts(w io.Writer, items []verdictItem, restricted int) error {
	out := new(bytes.Buffer)
	if restricted > 0 {
		fmt.Fprintf(out, "Restricted records: %d\n", restricted)
	}
	if len(items) == 0 && restricted == 0 {
		fmt.Fprintln(out, "No review verdicts recorded.")
	}
	for _, v := range items {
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
			fmt.Fprintln(out, "  Partial scope. Supply --since, --patch-file, --head-sha and --base-sha.")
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
	_, err := out.WriteTo(w)
	return err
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
