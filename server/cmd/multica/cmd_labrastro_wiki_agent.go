package main

import (
	"encoding/json"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func init() { projectCmd.AddCommand(newWikiAgentCmd()) }

func addWikiDecisionFlags(cmd *cobra.Command) {
	cmd.Flags().String("decision-input", "", "Original member instruction UUID for the Wiki Agent")
	cmd.Flags().String("decision-reason", "", "Shareable facts and rationale for an autonomous Wiki Agent decision")
	cmd.MarkFlagsMutuallyExclusive("decision-input", "decision-reason")
}

func setWikiDecisionSource(cmd *cobra.Command, body map[string]any) {
	if cmd.Flags().Changed("decision-input") {
		body["decision_input_id"] = mustString(cmd, "decision-input")
	}
	if cmd.Flags().Changed("decision-reason") {
		body["decision_reason"] = mustString(cmd, "decision-reason")
	}
}

func newWikiAgentCmd() *cobra.Command {
	root := &cobra.Command{Use: "wiki-agent", Short: "Manage the project Wiki maintainer, ask questions and review proposed changes"}
	root.PersistentFlags().String("output", "json", "Output format (json)")
	add := func(name, short string) *cobra.Command {
		c := &cobra.Command{Use: name + " <project-id>", Short: short, Args: cobra.ExactArgs(1), RunE: runWikiAgent}
		root.AddCommand(c)
		return c
	}
	get := add("get", "Show binding, permissions, check progress and cited answers")
	get.Long = `Read the current binding, standing permissions and progress. Use --decision-input in
the original chat to look up a settings receipt. A missing receipt can also
mean the chat is no longer visible. Do not infer that the write failed.`
	get.Example = "  multica project wiki-agent get PROJECT --decision-input MESSAGE_ID --output json"
	get.Flags().String("before", "", "Read turns before this input UUID")
	get.Flags().Int64("permission-revision", 0, "Show the recorded permission change at this revision")
	get.Flags().String("decision-input", "", "Show the settings receipt for a message in the original chat")
	get.MarkFlagsMutuallyExclusive("before", "permission-revision", "decision-input")
	permissions := add("permissions", "Replace standing decision and execution rights for the current Wiki Agent")
	permissions.Flags().String("file", "", "JSON with binding_epoch, base_revision, can_decide, can_execute. Wiki turns must cite the project decider's current input_id")
	_ = permissions.MarkFlagRequired("file")
	settings := add("set", "Assign, replace or remove the Wiki maintainer, or change scope and checks")
	settings.Long = `In a private chat or the project's Lead chat, review the member's instructions,
delegation and latest corrections with chat history. Run project wiki-agent get
for each project. If can_manage, use its current_input_id and binding_epoch
in one patch per project and message. Use --if-unbound for vacancies only.
For receipt edits, resolve page and section names with project baseline map.
Send the original JSON array with --base-fact-sync-scope. Repeat
--fact-sync-scope once per entry, keeping commas and spaces in each value.
Keep unmatched rules unless asked to remove them. Read back with get.
On conflict review what changed before acting.
Replacing a maintainer clears the old scope and disables checks unless
explicitly set. This command does not grant decision or execution rights.
If the response is lost, use get --decision-input with the original message
before retrying. If a required flag is unknown, stop and report the need for
a coordinated CLI and daemon upgrade. Keep the authorization and concurrency flags.`
	settings.Example = "  multica project wiki-agent set PROJECT --decision-input MESSAGE_ID --binding-epoch 0 --if-unbound --agent NAME"
	set := settings.Flags()
	set.String("decision-input", "", "Chat message UUID from get (required for chat tasks)")
	set.Int64("binding-epoch", 0, "Expected binding epoch from get, including zero for first assignment")
	set.Bool("if-unbound", false, "Skip projects with a maintainer, even if assigned since the read")
	set.String("agent", "", "Agent name or ID")
	set.Bool("clear", false, "Unbind and revoke the current agent")
	set.StringArray("fact-sync-scope", nil, "One receipt section per flag. Repeat for multiple entries. Use --fact-sync-scope= to clear")
	set.String("base-fact-sync-scope", "", "Original fact_sync_scope JSON array from get to guard against concurrent edits")
	set.Bool("checkin-enabled", false, "Periodically look for unregistered deliveries")
	set.Int32("checkin-interval-seconds", 0, "1800, 3600, 14400 or 86400")
	ask := add("ask", "Start a cited investigation. Read the answer with get.").Flags()
	ask.String("page", "", "Wiki page slug")
	ask.String("section", "", "Section anchor")
	ask.String("component", "", "C4 component FQN")
	ask.String("question", "", "Question to send")
	ask.Int32("from", 0, "Start revision for an impact comparison")
	ask.Int32("to", 0, "Pinned revision (defaults to current)")
	proposals := add("proposals", "List proposals or submit a contract_change or fact_sync from a Wiki Agent turn")
	proposals.Flags().String("file", "", "Change JSON with edit_kind, page_slug, section, base_revision_number and either content_markdown and reason or issue_id and pull_request_id")
	decide := add("decide", "Review a pending proposal as a project decider").Flags()
	decide.String("proposal", "", "Proposal UUID")
	decide.String("decision", "", "effective, approved_pending or rejected")
	decide.String("file", "", "JSON with applies_to_scope and activation_rule. Agents also supply base_revision_number and decision_input_id for a current project decider instruction or decision_reason for their own authorized decision")
	return root
}

func runWikiAgent(cmd *cobra.Command, args []string) error {
	if mustString(cmd, "output") != "json" {
		return baselineFailure(2, "use --output json")
	}
	var input string
	if cmd.Flags().Changed("decision-input") {
		id, err := uuid.Parse(mustString(cmd, "decision-input"))
		if err != nil {
			return baselineFailure(2, "--decision-input requires a message UUID")
		}
		input = id.String()
		if cmd.Name() == "set" && !cmd.Flags().Changed("binding-epoch") {
			return baselineFailure(2, "pass --binding-epoch from project wiki-agent get with --decision-input")
		}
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
	path := "/api/projects/" + project.ID + "/wiki-agent"
	flags := cmd.Flags()
	body := map[string]any{}
	if flags.Changed("file") {
		data, err := readProjectTextFile(mustString(cmd, "file"), "file", 4<<20)
		if err != nil {
			return err
		}
		if json.Unmarshal([]byte(data), &body) != nil || body == nil {
			return baselineFailure(2, "--file requires a JSON object")
		}
	}
	var out json.RawMessage
	var settings struct {
		Epoch  *int64 `json:"binding_epoch"`
		Result string `json:"result"`
		Input  string `json:"decision_input_id"`
	}
	switch cmd.Name() {
	case "get":
		if flags.Changed("before") {
			before, err := uuid.Parse(mustString(cmd, "before"))
			if err != nil {
				return baselineFailure(2, "--before requires an input UUID")
			}
			path += "?before=" + before.String()
		}
		if flags.Changed("permission-revision") {
			rev, _ := flags.GetInt64("permission-revision")
			path += "?permission_revision=" + strconv.FormatInt(rev, 10)
		}
		if input != "" {
			path += "?decision_input_id=" + input
		}
		err = client.GetJSON(ctx, path, &out)
		if input != "" {
			if err != nil {
				return baselineFailure(1, "%s. Check access to the original chat before drawing conclusions about the write", projectRequestError(err, ""))
			}
			if json.Unmarshal(out, &settings) != nil || settings.Input != input || settings.Result == "" {
				return baselineFailure(1, "no matching settings receipt. Check server support for --decision-input before retrying")
			}
		}
	case "permissions":
		err = client.PostJSON(ctx, path+"/permissions", body, &out)
	case "set":
		clear, _ := flags.GetBool("clear")
		if clear {
			if flags.Changed("agent") {
				return baselineFailure(2, "choose either --clear or --agent")
			}
			body["wiki_agent_id"] = nil
		} else if flags.Changed("agent") {
			id, err := resolveAgent(ctx, client, mustString(cmd, "agent"))
			if err != nil {
				return err
			}
			body["wiki_agent_id"] = id
		}
		if flags.Changed("fact-sync-scope") {
			body["fact_sync_scope"], _ = flags.GetStringArray("fact-sync-scope")
		}
		if flags.Changed("base-fact-sync-scope") {
			var base []string
			if !flags.Changed("fact-sync-scope") || json.Unmarshal([]byte(mustString(cmd, "base-fact-sync-scope")), &base) != nil || base == nil {
				return baselineFailure(2, "use --base-fact-sync-scope with the original JSON array and --fact-sync-scope")
			}
			body["base_fact_sync_scope"] = base
		}
		if flags.Changed("checkin-enabled") {
			body["checkin_enabled"], _ = flags.GetBool("checkin-enabled")
		}
		if flags.Changed("checkin-interval-seconds") {
			body["checkin_interval_seconds"], _ = flags.GetInt32("checkin-interval-seconds")
		}
		if len(body) == 0 {
			return baselineFailure(2, "provide a binding, fact scope or check-in setting")
		}
		if input != "" {
			body["decision_input_id"] = input
		}
		if flags.Changed("binding-epoch") {
			body["binding_epoch"], _ = flags.GetInt64("binding-epoch")
		}
		if only, _ := flags.GetBool("if-unbound"); only {
			if !flags.Changed("agent") {
				return baselineFailure(2, "--if-unbound requires --agent")
			}
			body["if_unbound"] = true
		}
		lookup := "Run project wiki-agent get " + project.ID
		if input != "" {
			lookup += " --decision-input " + input + " --output json in the original chat"
		}
		if err := client.PatchJSON(ctx, path, body, &out); err != nil {
			return projectRequestError(err, lookup)
		}
		if json.Unmarshal(out, &settings) != nil || settings.Epoch == nil || input != "" && settings.Result == "" {
			return baselineFailure(1, "write outcome unknown. Do not repeat the write. %s", lookup)
		}
	case "ask":
		body["question"] = strings.TrimSpace(mustString(cmd, "question"))
		if body["question"] == "" {
			return baselineFailure(2, "--question is required")
		}
		if flags.Changed("page") || flags.Changed("section") || flags.Changed("component") || flags.Changed("from") || flags.Changed("to") {
			if mustString(cmd, "page") == "" {
				return baselineFailure(2, "page selectors require --page")
			}
			body["page_slug"] = mustString(cmd, "page")
			body["section"] = mustString(cmd, "section")
			body["component_fqn"] = mustString(cmd, "component")
			body["from_revision"], _ = flags.GetInt32("from")
			body["to_revision"], _ = flags.GetInt32("to")
		}
		err = client.PostJSON(ctx, path+"/sessions", body, &out)
	case "proposals":
		if flags.Changed("file") {
			err = client.PostJSON(ctx, path+"/proposals", body, &out)
		} else {
			err = client.GetJSON(ctx, path+"/proposals", &out)
		}
	case "decide":
		proposal, e := uuid.Parse(mustString(cmd, "proposal"))
		if e != nil {
			return baselineFailure(2, "--proposal requires a UUID")
		}
		body["decision"] = mustString(cmd, "decision")
		err = client.PostJSON(ctx, path+"/proposals/"+proposal.String()+"/decide", body, &out)
	}
	if err != nil {
		if len(body) > 0 {
			return projectRequestError(err, "Check project wiki-agent get and the relevant proposal or permission history")
		}
		return projectRequestError(err, "")
	}
	return cli.PrintJSON(cmd.OutOrStdout(), out)
}
