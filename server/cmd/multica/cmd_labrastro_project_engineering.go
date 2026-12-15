package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func newLabrastroProjectEngineeringCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "engineering", Short: "Read or update project engineering milestones"}
	oneProjectArg := func(_ *cobra.Command, args []string) error {
		if len(args) != 1 {
			return baselineFailure(2, "exactly one project ID is required")
		}
		return nil
	}
	for _, action := range []string{"get", "set"} {
		sub := &cobra.Command{Use: action + " <project-id>", Args: oneProjectArg, RunE: runLabrastroProjectEngineering}
		sub.Flags().String("output", "text", "Output format: text or json")
		if action == "set" {
			sub.Short = "Update the approach and milestone plan"
			sub.Long = "On enabled projects, task agents and human deciders can update the approach and replace or clear milestones. Only human deciders can change the current milestone. Only human workspace owners and admins can enable or disable engineering and manage deciders."
			sub.Flags().Int32("current-milestone", 1, "Current milestone (positive integer)")
			sub.Flags().Int32("current-stage", 1, "Alias for --current-milestone")
			sub.Flags().String("mode-summary", "", "Engineering approach summary")
			sub.Flags().String("milestones-file", "", "UTF-8 JSON milestone array inside the current directory")
			sub.Flags().String("stages-file", "", "Alias for --milestones-file")
			sub.Flags().Bool("clear-milestones", false, "Clear all configured milestones")
			sub.Flags().Bool("clear-stages", false, "Alias for --clear-milestones")
		} else {
			sub.Short = "Read engineering configuration and milestone goals"
		}
		cmd.AddCommand(sub)
	}

	milestoneCmd := &cobra.Command{Use: "milestone", Short: "List, bind, or clear project milestone assignments for issues"}

	listCmd := &cobra.Command{
		Use:   "list <project-id>",
		Short: "List issue milestone assignments for a project",
		Args:  oneProjectArg,
		RunE:  runLabrastroProjectEngineeringMilestoneList,
	}
	listCmd.Flags().Int32("milestone", 0, "Filter by milestone number (positive integer)")
	listCmd.Flags().String("issue", "", "Filter by issue UUID or identifier")
	listCmd.Flags().String("output", "text", "Output format: text or json")

	setCmd := &cobra.Command{
		Use:   "set <project-id>",
		Short: "Bind one or more project issues to a milestone",
		Args:  oneProjectArg,
		RunE:  runLabrastroProjectEngineeringMilestonePatch,
	}
	setCmd.Flags().Int32("milestone", 0, "Target milestone number (positive integer)")
	setCmd.Flags().StringArray("issue", nil, "Issue UUID or identifier (repeatable, 1..100)")
	setCmd.Flags().String("output", "text", "Output format: text or json")

	clearCmd := &cobra.Command{
		Use:   "clear <project-id>",
		Short: "Clear milestone assignment from one or more project issues",
		Args:  oneProjectArg,
		RunE:  runLabrastroProjectEngineeringMilestonePatch,
	}
	clearCmd.Flags().StringArray("issue", nil, "Issue UUID or identifier (repeatable, 1..100)")
	clearCmd.Flags().String("output", "text", "Output format: text or json")

	milestoneCmd.AddCommand(listCmd, setCmd, clearCmd)
	cmd.AddCommand(milestoneCmd)
	return cmd
}

func engineeringOutputFormat(cmd *cobra.Command) (string, error) {
	output := mustString(cmd, "output")
	if output != "text" && output != "table" && output != "json" {
		return "", baselineFailure(2, "unsupported --output format")
	}
	return output, nil
}

func resolveEngineeringProject(ctx context.Context, client *cli.APIClient, ref string) (string, error) {
	var lookupErr error
	project, err := resolveIDByPrefix(ctx, client, "project", ref, func(ctx context.Context, client *cli.APIClient) ([]idCandidate, error) {
		candidates, err := fetchProjectCandidates(ctx, client)
		lookupErr = err
		return candidates, err
	})
	if err != nil {
		if lookupErr != nil {
			return "", engineeringRequestError(lookupErr, false)
		}
		return "", baselineFailure(2, "%s", err)
	}
	return project.ID, nil
}

func engineeringResolveIssue(ctx context.Context, client *cli.APIClient, value string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return "", baselineFailure(2, "--issue must not be empty")
	}
	resolved, err := resolveIssueRef(ctx, client, trimmed)
	if err != nil {
		if looksLikeIssueIdentifier(trimmed) {
			return "", engineeringRequestError(err, false)
		}
		return "", baselineFailure(2, "%s", err)
	}
	if resolved.ID == "" {
		return "", baselineFailure(1, "invalid issue lookup response; inspect configuration before retrying")
	}
	return resolved.ID, nil
}

func parseEngineeringMilestonesFile(content, flag string) ([]json.RawMessage, error) {
	var rawItems []json.RawMessage
	if json.Unmarshal([]byte(content), &rawItems) != nil || !strings.HasPrefix(strings.TrimSpace(content), "[") {
		return nil, baselineFailure(2, "--%s must contain one JSON array", flag)
	}
	normalized := make([]json.RawMessage, 0, len(rawItems))
	for _, rawItem := range rawItems {
		var obj map[string]json.RawMessage
		if json.Unmarshal(rawItem, &obj) != nil || obj == nil {
			normalized = append(normalized, rawItem)
			continue
		}
		_, hasStage := obj["stage"]
		milestoneRaw, hasMilestone := obj["milestone"]
		if hasStage && hasMilestone {
			return nil, baselineFailure(2, "--%s entry cannot specify both milestone and stage", flag)
		}
		if hasMilestone {
			delete(obj, "milestone")
			obj["stage"] = milestoneRaw
			encoded, err := json.Marshal(obj)
			if err != nil {
				return nil, baselineFailure(2, "--%s contains an invalid milestone entry", flag)
			}
			normalized = append(normalized, encoded)
		} else {
			normalized = append(normalized, rawItem)
		}
	}
	return normalized, nil
}

func runLabrastroProjectEngineering(cmd *cobra.Command, args []string) error {
	output, err := engineeringOutputFormat(cmd)
	if err != nil {
		return err
	}
	body := map[string]any{}
	if cmd.Name() == "set" {
		flags := cmd.Flags()
		if flags.Changed("current-milestone") && flags.Changed("current-stage") {
			return baselineFailure(2, "--current-milestone and --current-stage are mutually exclusive")
		}
		if flags.Changed("milestones-file") && flags.Changed("stages-file") {
			return baselineFailure(2, "--milestones-file and --stages-file are mutually exclusive")
		}
		if flags.Changed("clear-milestones") && flags.Changed("clear-stages") {
			return baselineFailure(2, "--clear-milestones and --clear-stages are mutually exclusive")
		}
		hasFile := flags.Changed("milestones-file") || flags.Changed("stages-file")
		hasClear := flags.Changed("clear-milestones") || flags.Changed("clear-stages")
		if hasFile && hasClear {
			return baselineFailure(2, "--milestones-file/--stages-file and --clear-milestones/--clear-stages are mutually exclusive")
		}
		if flags.Changed("current-milestone") {
			milestone, _ := flags.GetInt32("current-milestone")
			if milestone < 1 {
				return baselineFailure(2, "--current-milestone must be positive")
			}
			body["current_stage"] = milestone
		} else if flags.Changed("current-stage") {
			stage, _ := flags.GetInt32("current-stage")
			if stage < 1 {
				return baselineFailure(2, "--current-stage must be positive")
			}
			body["current_stage"] = stage
		}
		if flags.Changed("mode-summary") {
			body["mode_summary"] = mustString(cmd, "mode-summary")
		}
		if clearMilestones, _ := flags.GetBool("clear-milestones"); clearMilestones {
			body["stages"] = []any{}
		} else if clearStages, _ := flags.GetBool("clear-stages"); clearStages {
			body["stages"] = []any{}
		}
		if flags.Changed("milestones-file") || flags.Changed("stages-file") {
			flagName := "milestones-file"
			if flags.Changed("stages-file") {
				flagName = "stages-file"
			}
			content, err := readProjectTextFile(mustString(cmd, flagName), flagName, 1<<20)
			if err != nil {
				return err
			}
			stages, err := parseEngineeringMilestonesFile(content, flagName)
			if err != nil {
				return err
			}
			body["stages"] = stages
		}
		if len(body) == 0 {
			return baselineFailure(2, "specify --current-milestone, --mode-summary, --milestones-file or --clear-milestones")
		}
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return baselineFailure(1, "%s", err)
	}
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	projectID, err := resolveEngineeringProject(ctx, client, args[0])
	if err != nil {
		return err
	}
	path := "/api/projects/" + projectID + "/engineering"
	var result struct {
		Engineering json.RawMessage `json:"engineering"`
	}
	if cmd.Name() == "set" {
		err = client.PatchJSON(ctx, path, body, &result)
	} else {
		err = client.GetJSON(ctx, path, &result)
	}
	if err != nil {
		return engineeringRequestError(err, cmd.Name() == "set")
	}
	var config struct {
		Enabled      bool   `json:"enabled"`
		CurrentStage int32  `json:"current_stage"`
		ModeSummary  string `json:"mode_summary"`
		Stages       []struct {
			Stage int64  `json:"stage"`
			Title string `json:"title"`
			Goal  string `json:"goal"`
		} `json:"stages"`
	}
	if json.Unmarshal(result.Engineering, &config) != nil || config.CurrentStage < 1 {
		return baselineFailure(1, "invalid engineering configuration response; inspect configuration before retrying")
	}
	if output == "json" {
		if err := cli.PrintJSON(cmd.OutOrStdout(), result.Engineering); err != nil {
			return baselineFailure(1, "cannot write engineering output")
		}
		return nil
	}
	fmt.Fprintf(cmd.OutOrStdout(), "Enabled: %t\nCurrent milestone: M%d\nMode summary: %s\n", config.Enabled, config.CurrentStage, config.ModeSummary)
	rows := make([][]string, 0, len(config.Stages))
	for _, stage := range config.Stages {
		rows = append(rows, []string{fmt.Sprintf("M%d", stage.Stage), stage.Title, stage.Goal})
	}
	cli.PrintTable(cmd.OutOrStdout(), []string{"MILESTONE", "TITLE", "GOAL"}, rows)
	return nil
}

func runLabrastroProjectEngineeringMilestoneList(cmd *cobra.Command, args []string) error {
	output, err := engineeringOutputFormat(cmd)
	if err != nil {
		return err
	}
	query := url.Values{}
	if cmd.Flags().Changed("milestone") {
		milestone, _ := cmd.Flags().GetInt32("milestone")
		if milestone < 1 {
			return baselineFailure(2, "--milestone must be positive")
		}
		query.Set("milestone", strconv.FormatInt(int64(milestone), 10))
	}
	issueFlag := mustString(cmd, "issue")
	if cmd.Flags().Changed("issue") && strings.TrimSpace(issueFlag) == "" {
		return baselineFailure(2, "--issue must not be empty")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return baselineFailure(1, "%s", err)
	}
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	projectID, err := resolveEngineeringProject(ctx, client, args[0])
	if err != nil {
		return err
	}
	if strings.TrimSpace(issueFlag) != "" {
		issueID, err := engineeringResolveIssue(ctx, client, issueFlag)
		if err != nil {
			return err
		}
		query.Set("issue_id", issueID)
	}
	path := "/api/projects/" + projectID + "/engineering/issue-milestones"
	if encoded := query.Encode(); encoded != "" {
		path += "?" + encoded
	}
	var raw json.RawMessage
	if err := client.GetJSON(ctx, path, &raw); err != nil {
		return engineeringRequestError(err, false)
	}
	var resp struct {
		Items []struct {
			IssueID    string `json:"issue_id"`
			Identifier string `json:"identifier"`
			Title      string `json:"title"`
			Status     string `json:"status"`
			Milestone  int32  `json:"milestone"`
		} `json:"items"`
	}
	if json.Unmarshal(raw, &resp) != nil || resp.Items == nil {
		return baselineFailure(1, "invalid milestone list response; inspect configuration before retrying")
	}
	if output == "json" {
		if err := cli.PrintJSON(cmd.OutOrStdout(), raw); err != nil {
			return baselineFailure(1, "cannot write milestone output")
		}
		return nil
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, item := range resp.Items {
		rows = append(rows, []string{fmt.Sprintf("M%d", item.Milestone), item.Identifier, item.Status, item.Title})
	}
	cli.PrintTable(cmd.OutOrStdout(), []string{"MILESTONE", "ISSUE", "STATUS", "TITLE"}, rows)
	return nil
}

func runLabrastroProjectEngineeringMilestonePatch(cmd *cobra.Command, args []string) error {
	output, err := engineeringOutputFormat(cmd)
	if err != nil {
		return err
	}
	isSet := cmd.Name() == "set"
	var milestoneValue any
	if isSet {
		if !cmd.Flags().Changed("milestone") {
			return baselineFailure(2, "--milestone is required")
		}
		milestone, _ := cmd.Flags().GetInt32("milestone")
		if milestone < 1 {
			return baselineFailure(2, "--milestone must be positive")
		}
		milestoneValue = milestone
	} else {
		milestoneValue = nil
	}
	issueArgs, _ := cmd.Flags().GetStringArray("issue")
	if len(issueArgs) == 0 {
		return baselineFailure(2, "at least one --issue is required")
	}
	for _, rawIssue := range issueArgs {
		if strings.TrimSpace(rawIssue) == "" {
			return baselineFailure(2, "--issue must not be empty")
		}
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return baselineFailure(1, "%s", err)
	}
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	projectID, err := resolveEngineeringProject(ctx, client, args[0])
	if err != nil {
		return err
	}
	seen := make(map[string]bool, len(issueArgs))
	issueIDs := make([]string, 0, len(issueArgs))
	for _, rawIssue := range issueArgs {
		id, err := engineeringResolveIssue(ctx, client, rawIssue)
		if err != nil {
			return err
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		issueIDs = append(issueIDs, id)
	}
	if len(issueIDs) > 100 {
		return baselineFailure(2, "at most 100 unique --issue values are allowed")
	}
	path := "/api/projects/" + projectID + "/engineering/issue-milestones"
	var raw json.RawMessage
	if err := client.PatchJSON(ctx, path, map[string]any{
		"issue_ids": issueIDs,
		"milestone": milestoneValue,
	}, &raw); err != nil {
		return engineeringRequestError(err, false)
	}
	var resp struct {
		IssueIDs  []string `json:"issue_ids"`
		Milestone *int32   `json:"milestone"`
		Updated   int      `json:"updated"`
	}
	if json.Unmarshal(raw, &resp) != nil {
		return baselineFailure(1, "invalid milestone update response; inspect configuration before retrying")
	}
	if output == "json" {
		if err := cli.PrintJSON(cmd.OutOrStdout(), raw); err != nil {
			return baselineFailure(1, "cannot write milestone output")
		}
		return nil
	}
	if resp.Milestone == nil {
		fmt.Fprintf(cmd.OutOrStdout(), "Cleared milestone for %d issue(s)\n", resp.Updated)
	} else {
		fmt.Fprintf(cmd.OutOrStdout(), "Bound %d issue(s) to M%d\n", resp.Updated, *resp.Milestone)
	}
	return nil
}

func engineeringRequestError(err error, configWrite bool) error {
	var httpErr *cli.HTTPError
	if errors.As(err, &httpErr) {
		serverCode := cli.ServerErrorCode(err)
		if httpErr.StatusCode == 403 && (serverCode == "engineering_not_decider" || configWrite && serverCode == "") {
			return baselineFailure(1, "工程管理启用后，任务智能体和人类决定人可修改推进方针和里程碑列表。仅人类决定人可切换当前里程碑。")
		}
		if httpErr.StatusCode == 401 {
			return baselineRequestError(err, configWrite)
		}
		code := 1
		if httpErr.StatusCode == 400 || httpErr.StatusCode == 404 || httpErr.StatusCode == 422 {
			code = 2
		}
		detail := fmt.Sprintf("HTTP %d", httpErr.StatusCode)
		if serverCode != "" {
			detail += ", " + serverCode
		}
		return baselineFailure(code, "engineering request failed (%s); inspect configuration before retrying", detail)
	}
	return baselineFailure(1, "engineering request failed; check project access and inspect configuration before retrying")
}
