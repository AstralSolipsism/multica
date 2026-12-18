package main

import (
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func init() { agentCmd.AddCommand(newAgentFolderCmd()) }

func newAgentFolderCmd() *cobra.Command {
	group := &cobra.Command{Use: "folder", Short: "View and organize agent folders without changing squad membership"}
	for _, action := range []string{"tree", "create", "update", "delete", "move", "move-squad"} {
		cmd := &cobra.Command{Use: action, Args: exactArgs(0), RunE: runAgentFolder}
		output := "json"
		switch action {
		case "tree":
			cmd.Short = "Show custom folders, squad folders, placed agents and agents at the root"
			output = "table"
			cmd.Flags().Bool("full-id", false, "Show full UUIDs")
		case "create":
			cmd.Short = "Create a custom folder"
			cmd.Flags().String("name", "", "Folder name (required)")
			cmd.MarkFlagRequired("name")
			cmd.Flags().String("parent", "", "Parent folder ID, path, name, or UUID prefix")
		case "update":
			cmd.Use, cmd.Short, cmd.Args = "update <folder>", "Rename or move a custom folder", exactArgs(1)
			cmd.Flags().String("name", "", "New folder name")
			cmd.Flags().String("parent", "", "Parent folder ID, path, name, or UUID prefix")
			cmd.Flags().Bool("root", false, "Move to the root")
			cmd.MarkFlagsMutuallyExclusive("parent", "root")
		case "delete":
			cmd.Use, cmd.Short, cmd.Args = "delete <folder>", "Delete a custom folder, promoting its direct contents one level", exactArgs(1)
		case "move":
			cmd.Use, cmd.Short, cmd.Args = "move <agent>...", "Move agents into a custom folder or back to the root", minimumArgs(1)
			cmd.Long = "Resolve the destination and all agents before writing; duplicate agents are moved once.\nSquad membership never changes: an agent stays in its squad folders.\nWrites are sequential, stop on the first failure, and are never retried.\nA partial failure prints a JSON report of completed agent_ids and the failed item."
		case "move-squad":
			cmd.Use, cmd.Short, cmd.Args = "move-squad <squad>...", "Move squad folders into a custom folder or back to the root", minimumArgs(1)
			cmd.Long = "Resolve the destination and all squads before writing; duplicate squads are moved once.\nMembers are not changed. Archived squads are not movable.\nWrites are sequential, stop on the first failure, and are never retried.\nA partial failure prints a JSON report of completed squad_ids and the failed item."
		}
		if action == "move" || action == "move-squad" {
			cmd.Flags().String("folder", "", "Destination folder ID, path, name, or UUID prefix")
			cmd.Flags().Bool("root", false, "Move to the root")
			cmd.MarkFlagsMutuallyExclusive("folder", "root")
			cmd.MarkFlagsOneRequired("folder", "root")
		}
		cmd.Flags().String("output", output, "Output format: table or json")
		group.AddCommand(cmd)
	}
	return group
}

func runAgentFolder(cmd *cobra.Command, args []string) error {
	output, _ := cmd.Flags().GetString("output")
	if output != "json" && output != "table" {
		return fmt.Errorf("--output must be table or json")
	}
	action := cmd.Name()
	root, _ := cmd.Flags().GetBool("root")
	if action == "update" && !cmd.Flags().Changed("name") && !cmd.Flags().Changed("parent") && !root {
		return fmt.Errorf("no fields to update; use --name, --parent, or --root")
	}
	// --root=false satisfies the required-flag pair without naming a destination.
	if (action == "move" || action == "move-squad") && !cmd.Flags().Changed("folder") && !root {
		return fmt.Errorf("one of --folder or --root is required")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	tree, err := readAgentFolderTree(cmd, client)
	if err != nil {
		return printSkillOrganizationError(cmd, err, agentFolderReadFailed)
	}
	if action == "tree" {
		agents, err := readAgentFolderAgents(cmd, client)
		if err != nil {
			return printSkillOrganizationError(cmd, err, agentFolderReadFailed)
		}
		return printAgentFolderTree(cmd, tree, agents, output)
	}
	if action == "move" || action == "move-squad" {
		return runAgentFolderMove(cmd, client, action, args, tree)
	}
	return runAgentFolderWrite(cmd, client, action, args, tree)
}

// Every command reads before it writes, so a failed read always means no write.
const agentFolderReadFailed = "Agent folder read failed; nothing was written."

func readAgentFolderTree(cmd *cobra.Command, client *cli.APIClient) (map[string]any, error) {
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	var tree map[string]any
	err := client.GetJSON(ctx, "/api/agent-folders", &tree)
	return tree, err
}

func readAgentFolderAgents(cmd *cobra.Command, client *cli.APIClient) ([]map[string]any, error) {
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	// Archived agents keep their placement and squad row; fetch them so every
	// ID in the tree resolves to a name.
	query := url.Values{"workspace_id": {client.WorkspaceID}, "include_archived": {"true"}}
	var agents []map[string]any
	err := client.GetJSON(ctx, "/api/agents?"+query.Encode(), &agents)
	return agents, err
}

func printAgentFolderTree(cmd *cobra.Command, tree map[string]any, agents []map[string]any, output string) error {
	names, archived := map[string]string{}, map[string]bool{}
	slim := make([]map[string]any, 0, len(agents))
	for _, a := range agents {
		id := strVal(a, "id")
		names[id], archived[id] = strVal(a, "name"), strVal(a, "archived_at") != ""
		slim = append(slim, map[string]any{"id": id, "name": names[id], "archived_at": a["archived_at"]})
	}
	children := map[string][]map[string]any{}
	for _, f := range jsonList[map[string]any](tree, "folders") {
		children[strVal(f, "parent_id")] = append(children[strVal(f, "parent_id")], f)
	}
	// members maps a custom folder or squad ID to the agent IDs shown inside it.
	members, organized := map[string][]string{}, map[string]bool{}
	squads := map[string][]map[string]any{}
	for _, s := range jsonList[map[string]any](tree, "squads") {
		squads[strVal(s, "parent_id")] = append(squads[strVal(s, "parent_id")], s)
		members[strVal(s, "squad_id")] = jsonList[string](s, "agent_ids")
	}
	for _, p := range jsonList[map[string]any](tree, "placements") {
		folder, id := strVal(p, "folder_id"), strVal(p, "agent_id")
		members[folder] = append(members[folder], id)
	}
	for _, ids := range members {
		for _, id := range ids {
			organized[id] = true
		}
		sort.Slice(ids, func(i, j int) bool {
			if names[ids[i]] != names[ids[j]] {
				return names[ids[i]] < names[ids[j]]
			}
			return ids[i] < ids[j]
		})
	}
	// An agent sits at the root only with neither a squad nor a custom placement.
	root := []string{}
	for _, a := range agents {
		if id := strVal(a, "id"); !archived[id] && !organized[id] {
			root = append(root, id)
		}
	}
	sort.Slice(root, func(i, j int) bool { return names[root[i]] < names[root[j]] })
	for _, list := range children {
		sort.Slice(list, func(i, j int) bool { return strVal(list[i], "name") < strVal(list[j], "name") })
	}
	for _, list := range squads {
		sort.Slice(list, func(i, j int) bool { return strVal(list[i], "name") < strVal(list[j], "name") })
	}
	if output == "json" {
		tree["agents"], tree["root_agent_ids"] = slim, root
		return cli.PrintJSON(cmd.OutOrStdout(), tree)
	}
	w := cmd.OutOrStdout()
	fullID, _ := cmd.Flags().GetBool("full-id")
	line := func(depth int, id, name, mark string) {
		fmt.Fprintf(w, "%s%s (%s)%s\n", strings.Repeat("  ", depth), name, displayID(id, fullID), mark)
	}
	member := func(depth int, id string) {
		mark := ""
		if archived[id] {
			mark = " [archived]"
		}
		line(depth, id, names[id], mark)
	}
	var walk func(folder string, depth int)
	walk = func(folder string, depth int) {
		for _, f := range children[folder] {
			line(depth, strVal(f, "id"), strVal(f, "name"), " [folder]")
			walk(strVal(f, "id"), depth+1)
		}
		for _, s := range squads[folder] {
			id := strVal(s, "squad_id")
			line(depth, id, strVal(s, "name"), " [squad]")
			for _, agentID := range members[id] {
				member(depth+1, agentID)
			}
		}
		for _, id := range members[folder] {
			member(depth, id)
		}
	}
	walk("", 0)
	fmt.Fprintf(w, "Root agents: %d\n", len(root))
	for _, id := range root {
		member(1, id)
	}
	return nil
}

func runAgentFolderWrite(cmd *cobra.Command, client *cli.APIClient, action string, args []string, tree map[string]any) error {
	refs := skillFolderRefs(tree)
	var ref resolvedID
	var err error
	if action != "create" {
		if ref, err = resolveAgentFolderRef(args[0], refs); err != nil {
			return err
		}
	}
	root, _ := cmd.Flags().GetBool("root")
	body := map[string]any{}
	if cmd.Flags().Changed("name") {
		body["name"], _ = cmd.Flags().GetString("name")
	}
	switch {
	case cmd.Flags().Changed("parent"):
		parent, _ := cmd.Flags().GetString("parent")
		resolved, err := resolveAgentFolderRef(parent, refs)
		if err != nil {
			return err
		}
		body["parent_id"] = resolved.ID
	case root:
		body["parent_id"] = ""
	}
	method, path := http.MethodPost, "/api/agent-folders"
	switch action {
	case "update":
		method, path = http.MethodPatch, path+"/"+ref.ID
	case "delete":
		method, path, body = http.MethodDelete, path+"/"+ref.ID, nil
	}
	result, err := requestSkillOrganizationWrite(cmd, client, method, path, body)
	if err != nil {
		return printSkillOrganizationError(cmd, err, "Agent folder write failed; inspect the tree before retrying.")
	}
	return printSkillOrganizationResult(cmd, result)
}

func runAgentFolderMove(cmd *cobra.Command, client *cli.APIClient, action string, args []string, tree map[string]any) error {
	kind, route := "agent", "/api/agent-placements/"
	if action == "move-squad" {
		kind, route = "squad", "/api/agent-squad-placements/"
	}
	folderID := ""
	if cmd.Flags().Changed("folder") {
		input, _ := cmd.Flags().GetString("folder")
		ref, err := resolveAgentFolderRef(input, skillFolderRefs(tree))
		if err != nil {
			return err
		}
		folderID = ref.ID
	}
	candidates := []idCandidate{}
	if kind == "squad" {
		for _, s := range jsonList[map[string]any](tree, "squads") {
			candidates = append(candidates, idCandidate{ID: strVal(s, "squad_id"), Display: strVal(s, "name")})
		}
	} else {
		agents, err := readAgentFolderAgents(cmd, client)
		if err != nil {
			return printSkillOrganizationError(cmd, err, agentFolderReadFailed)
		}
		for _, a := range agents {
			candidates = append(candidates, idCandidate{ID: strVal(a, "id"), Display: strVal(a, "name")})
		}
	}
	ids, seen := []string{}, map[string]bool{}
	for _, input := range args {
		ref, err := resolveAgentFolderMemberRef(kind, input, candidates)
		if err != nil {
			return err
		}
		if !seen[ref.ID] {
			ids = append(ids, ref.ID)
			seen[ref.ID] = true
		}
	}
	result, err := moveIntoFolder(cmd, client, kind, route, folderID, ids)
	if err != nil {
		return err
	}
	return printSkillOrganizationResult(cmd, result)
}

// A folder also resolves by path; an agent or squad only by name and ID, so
// their disambiguation hints differ.
func resolveAgentFolderRef(input string, refs []idCandidate) (resolvedID, error) {
	return resolveOrganizationRef("folder", input, "tree", "full path or ID", refs)
}

func resolveAgentFolderMemberRef(kind, input string, candidates []idCandidate) (resolvedID, error) {
	return resolveOrganizationRef(kind, input, "tree", "full UUID or a longer UUID prefix", candidates)
}
