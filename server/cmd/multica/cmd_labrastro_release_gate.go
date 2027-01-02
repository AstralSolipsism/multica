package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func init() {
	issueCmd.AddCommand(newReleaseCheckCmd())
}

func newReleaseCheckCmd() *cobra.Command {
	c := &cobra.Command{
		Use: "release-check <issue-id>", Short: "Preview, check or inspect past release decisions",
		Long: `Check a transition (default done) or linked PR merge without performing it.
The default check records an audit entry unless the policy is off. Use --preview
to evaluate current evidence without recording it, or --history to read past decisions.
Inspect missing_items even when allowed is true. A blocked decision prints the
result and exits nonzero. If a check loses its response, read --history first.`,
		Example: `  multica issue release-check ISSUE --preview --pr 12 --output json
  multica issue release-check ISSUE --target-status qa
  multica issue release-check ISSUE --history --output json`,
		Args: cobra.ExactArgs(1), RunE: runReleaseCheck,
	}
	c.Flags().String("target-status", "", "Target status (qa, summarizing or a done status, defaults to done)")
	c.Flags().String("pr", "", "Linked PR number or UUID to check for merge")
	c.Flags().Bool("preview", false, "Evaluate the target without writing an audit entry")
	c.Flags().Bool("history", false, "Read recent release decisions and external merges without a new check")
	c.Flags().String("output", "text", "Output format: text or json")
	c.MarkFlagsMutuallyExclusive("target-status", "pr", "history")
	c.MarkFlagsMutuallyExclusive("preview", "history")
	return c
}

var releaseRequirements = []string{"require-review", "require-qa", "require-tests", "require-boundary", "require-decisions"}

func newReleasePolicyCmd() *cobra.Command {
	root := &cobra.Command{Use: "release-policy", Short: "Read or configure engineering release checks"}
	for _, action := range []string{"get", "set"} {
		c := &cobra.Command{Use: action + " <project-id>", Args: cobra.ExactArgs(1), RunE: runReleasePolicy}
		c.Flags().String("output", "text", "Output format: text or json")
		c.Short = "Read the current release mode and required evidence"
		if action == "set" {
			c.Short = "Change the project release mode or evidence requirements"
			c.Long = `Only a human project decider can change the policy. Only supplied fields change.
Off skips checks, observe audits, warn also reports gaps, and enforce blocks
operations with applicable gaps. Read release-policy get before and after a change.`
			c.Flags().String("mode", "", "off, observe, warn or enforce")
			for _, flag := range releaseRequirements {
				c.Flags().Bool(flag, true, "Set to false to relax this requirement")
			}
			c.MarkFlagsOneRequired(append([]string{"mode"}, releaseRequirements...)...)
		}
		root.AddCommand(c)
	}
	return root
}

func runReleasePolicy(cmd *cobra.Command, args []string) error {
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
	project, err := resolveEngineeringProject(ctx, client, args[0])
	if err != nil {
		return err
	}
	endpoint := "/api/projects/" + url.PathEscape(project) + "/engineering/release-policy"
	var raw json.RawMessage
	if cmd.Name() == "get" {
		if err := client.GetJSON(ctx, endpoint, &raw); err != nil {
			return projectRequestError(err, "")
		}
	} else {
		body := map[string]any{}
		if cmd.Flags().Changed("mode") {
			body["release_gate_mode"] = mustString(cmd, "mode")
		}
		for _, flag := range releaseRequirements {
			if cmd.Flags().Changed(flag) {
				body[strings.ReplaceAll(flag, "-", "_")], _ = cmd.Flags().GetBool(flag)
			}
		}
		if err := client.PatchJSON(ctx, endpoint, body, &raw); err != nil {
			return projectRequestError(err, "Run project engineering release-policy get "+project)
		}
	}
	if output == "json" {
		return cli.PrintJSON(cmd.OutOrStdout(), raw)
	}
	var policy map[string]any
	if err := json.Unmarshal(raw, &policy); err != nil {
		return err
	}
	fmt.Fprintln(cmd.OutOrStdout(), policy["release_gate_mode"])
	for _, flag := range releaseRequirements {
		fmt.Fprintln(cmd.OutOrStdout(), flag, policy[strings.ReplaceAll(flag, "-", "_")])
	}
	return nil
}

func runReleaseCheck(cmd *cobra.Command, args []string) error {
	if cmd.Flags().Changed("pr") && strings.TrimSpace(mustString(cmd, "pr")) == "" {
		return fmt.Errorf("--pr requires a linked PR number or UUID")
	}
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
	id, err := engineeringResolveIssue(ctx, client, args[0])
	if err != nil {
		return err
	}
	path := "/api/issues/" + url.PathEscape(id)
	endpoint := path + "/release-check"
	if history, _ := cmd.Flags().GetBool("history"); history {
		var raw json.RawMessage
		if err = client.GetJSON(ctx, endpoint+"?history=true", &raw); err != nil {
			return err
		}
		if output == "json" {
			return cli.PrintJSON(cmd.OutOrStdout(), raw)
		}
		var rows []map[string]any
		if err := json.Unmarshal(raw, &rows); err != nil {
			return err
		}
		for _, row := range rows {
			fmt.Fprintln(cmd.OutOrStdout(), row["created_at"], row["operation"], row["release_gate_mode"], row["head_sha"])
			reportReleaseItems(cmd.OutOrStdout(), row)
			printReleaseEvidence(cmd.OutOrStdout(), row)
		}
		return nil
	}
	preview, _ := cmd.Flags().GetBool("preview")
	body := map[string]any{"target_status": mustString(cmd, "target-status")}
	if ref := mustString(cmd, "pr"); ref != "" {
		var list struct {
			Patches []map[string]any `json:"patches"`
		}
		if err = client.GetJSON(ctx, path+"/verdicts", &list); err != nil {
			return err
		}
		p, err := linkedVerdictPatch(list.Patches, ref)
		if err != nil {
			return err
		}
		if preview && (strVal(p, "head_sha") == "" || strVal(p, "base_sha") == "") {
			return fmt.Errorf("refresh the linked PR head and base before previewing the merge")
		}
		body = map[string]any{"pull_request_id": p["pull_request_id"], "expected_head_sha": p["head_sha"], "expected_base_sha": p["base_sha"]}
	}
	var raw json.RawMessage
	if preview {
		query := url.Values{}
		for key := range body {
			query.Set(key, strVal(body, key))
		}
		err = client.GetJSON(ctx, endpoint+"?"+query.Encode(), &raw)
	} else {
		err = client.PostJSON(ctx, endpoint, body, &raw)
	}
	var failure *cli.HTTPError
	if errors.As(err, &failure) && failure.StatusCode == http.StatusConflict && cli.ServerErrorCode(err) == "release_gate_blocked" {
		raw = json.RawMessage(failure.Body)
		err = nil
	}
	var out map[string]any
	if err == nil {
		err = json.Unmarshal(raw, &out)
		if _, ok := out["allowed"].(bool); err == nil && !ok {
			err = fmt.Errorf("invalid release decision")
		}
	}
	if err != nil {
		if !preview && (!errors.As(err, &failure) || failure.StatusCode >= 500) {
			return cli.WithUserMessage("Check outcome unknown. Read issue release-check "+id+" --history before retrying.", err)
		}
		return err
	}
	if output == "json" {
		if err := cli.PrintJSON(cmd.OutOrStdout(), raw); err != nil {
			return err
		}
	} else {
		fmt.Fprintln(cmd.OutOrStdout(), out["release_gate_mode"], "allowed", out["allowed"])
		reportReleaseItems(cmd.OutOrStdout(), out)
		printReleaseEvidence(cmd.OutOrStdout(), out)
		fmt.Fprintln(cmd.OutOrStdout(), out["platform_merge_boundary_notice"])
	}
	if out["allowed"] == false {
		return fmt.Errorf("release_gate_blocked")
	}
	return nil
}

func printReleaseEvidence(w io.Writer, decision map[string]any) {
	patches, _ := decision["patches"].([]any)
	for _, raw := range patches {
		p, _ := raw.(map[string]any)
		fmt.Fprintf(w, "    PR #%v %v..%v\n", p["number"], p["base_sha"], p["head_sha"])
		if status, _ := p["boundary_status"].(string); status != "" {
			fmt.Fprintln(w, "    boundary", status)
			check, _ := p["check_id"].(string)
			scope, _ := p["boundary_scope"].(map[string]any)
			printBoundaryScope(w, check, scope)
		}
		printTestEvidence(w, p["test_evidence"])
	}
}

func printTestEvidence(w io.Writer, raw any) {
	items, _ := raw.([]any)
	for _, raw := range items {
		e, _ := raw.(map[string]any)
		fmt.Fprintf(w, "      %v accepted=%v", e["source"], e["accepted"])
		for _, key := range []string{"stage_kind", "actor_type", "actor_id", "verdict_id", "kind", "id", "revision", "unavailable", "clause_id", "component_fqn", "test", "required_job", "name", "status", "conclusion", "c4_revision_id", "snapshot_fetched_at", "ordinal", "details_url", "reason", "recovery_action"} {
			if value, ok := e[key]; ok {
				fmt.Fprintf(w, " %s=%v", key, value)
			}
		}
		if execution, ok := e["execution"]; ok {
			data, _ := json.Marshal(execution)
			fmt.Fprintf(w, " execution=%s", data)
		}
		fmt.Fprintln(w)
	}
}

func reportReleaseItems(w io.Writer, decision map[string]any) {
	items, _ := decision["missing_items"].([]any)
	for _, raw := range items {
		item, _ := raw.(map[string]any)
		fmt.Fprintln(w, item["code"], item["detail"], item["recovery_action"])
	}
}

func reportReleaseWarning(w io.Writer, issue map[string]any) {
	if decision, ok := issue["release_check"].(map[string]any); ok {
		reportReleaseItems(w, decision)
	}
}

type mergePreflight struct {
	Code     string   `json:"code"`
	Allowed  bool     `json:"allowed"`
	Attempts []string `json:"attempts"`
	Missing  []struct {
		Code, Detail string
		Recovery     string `json:"recovery_action"`
	} `json:"missing_items"`
}

// Use the same task-scoped client as issue commands for both App and host
// credentials. The second call is only a receipt for a successful gh command.
func preflightGHMerge(cmd *cobra.Command, realGH string, env []string, cwd string, info *ghInvocationInfo, args []string) ([]string, func(), error) {
	client, err := newAPIClient(cmd)
	if err != nil {
		return nil, nil, err
	}
	const fields = "number,url,headRefOid,baseRefOid,state"
	item, ok := viewObservedGHPR(realGH, env, cwd, *info, "", fields)
	if !ok || item.HeadSHA == "" || item.BaseSHA == "" {
		return nil, nil, fmt.Errorf("cannot resolve the current pull request comparison for release check")
	}
	if info.MatchHead != "" && info.MatchHead != item.HeadSHA {
		return nil, nil, fmt.Errorf("stale_patch: --match-head-commit differs from the current PR head")
	}
	info.TargetPRSelector = strconv.Itoa(int(item.Number))
	info.RepoURL = "https://github.com/" + item.RepoOwner + "/" + item.RepoName
	const path = "/api/issues/pull-requests/release-check"
	body := map[string]any{"url": item.HTMLURL, "head_sha": item.HeadSHA, "base_sha": item.BaseSHA}
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	var check mergePreflight
	if err = client.PostJSON(ctx, path, body, &check); err != nil {
		var conflict *cli.HTTPError
		if !errors.As(err, &conflict) || conflict.StatusCode != http.StatusConflict || json.Unmarshal([]byte(conflict.Body), &check) != nil || check.Code != "release_gate_blocked" {
			return nil, nil, err
		}
	}
	for _, m := range check.Missing {
		fmt.Fprintln(cmd.ErrOrStderr(), m.Code, m.Detail, m.Recovery)
	}
	if err != nil || !check.Allowed {
		return nil, nil, fmt.Errorf("release_gate_blocked")
	}
	if len(check.Attempts) == 0 {
		return args, nil, nil
	}
	if info.MatchHead == "" {
		flag := "--match-head-commit=" + item.HeadSHA
		args = slices.Insert(args, info.FlagsEnd, flag)
	}
	return args, func() {
		// gh can succeed after only enqueueing auto-merge. A later merge is
		// outside this process and must not inherit the preflight receipt.
		merged, ok := viewObservedGHPR(realGH, env, cwd, *info, "", fields)
		if item.Merged || !ok || !merged.Merged || item.HTMLURL != merged.HTMLURL || item.HeadSHA != merged.HeadSHA || item.BaseSHA != merged.BaseSHA {
			return
		}
		ctx, cancel := cli.APIContext(cmd.Context())
		defer cancel()
		body["attempts"] = check.Attempts
		if err := client.PostJSON(ctx, path, body, nil); err != nil {
			fmt.Fprintln(cmd.ErrOrStderr(), "Could not confirm the managed merge for audit", err)
		}
	}, nil
}
