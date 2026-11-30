package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/multica-ai/multica/server/internal/cli"
)

func init() {
	skillCmd.AddCommand(newSkillPackageCmd())
}

func newSkillPackageCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "package", Short: "Import and inspect workspace skill packages"}
	for _, action := range []string{"import", "list", "get", "rescan", "dissolve", "delete"} {
		sub := &cobra.Command{RunE: runSkillPackage, Args: exactArgs(1)}
		output := "json"
		switch action {
		case "import":
			sub.Use = "import <url>"
			sub.Short = "Preview and import a GitHub or skills.sh repository"
			sub.Long = "Import through the workspace API using the server's manifest defaults.\n" +
				"Use --dry-run for a read-only preview. " + skillPackageTimeoutHelp
			sub.Flags().Bool("dry-run", false, "Only preview; do not create or update workspace data")
		case "rescan":
			sub.Use = "rescan <package>"
			sub.Short = "Preview changes from a package's saved URL and ref"
			sub.Long = "Preview only unless --apply is supplied. Apply defaults to changed imported skills;\n" +
				"new skills require --skill or --all. Removed source paths are retained.\n" +
				skillPackageTimeoutHelp + "\nFailed writes are never retried automatically."
			sub.Flags().Bool("apply", false, "Apply after a fresh preview")
			sub.Flags().String("url", "", "Switch the same repository to this branch/tag URL")
		case "list":
			sub.Use, sub.Short, sub.Args = "list", "List packages in the workspace", exactArgs(0)
			output = "table"
			sub.Flags().Bool("full-id", false, "Show full UUIDs")
		case "dissolve", "delete":
			sub.Use = action + " <package>"
			sub.Short = "Preview and " + action + " a workspace package"
			sub.Flags().Bool("dry-run", false, "Show affected skills and agent bindings without writing")
			if action == "delete" {
				sub.Flags().BoolP("yes", "y", false, "Permanently delete managed skills and their bindings without a prompt")
			}
		case "get":
			sub.Use, sub.Short = "get <package>", "Get package metadata and its last applied candidate summary"
		}
		if action == "import" || action == "rescan" {
			sub.Flags().StringArray("skill", nil, "Repository-relative skill directory (repeatable; use an empty string for the repository root)")
			sub.Flags().Bool("all", false, "Select all candidates, including candidates with failures")
			sub.Flags().String("on-conflict", "skip", "Conflict strategy: skip, rename, or overwrite")
			sub.MarkFlagsMutuallyExclusive("skill", "all")
		}
		sub.Flags().String("output", output, "Output format: table or json")
		cmd.AddCommand(sub)
	}
	return cmd
}

func runSkillPackage(cmd *cobra.Command, args []string) error {
	output, _ := cmd.Flags().GetString("output")
	if output != "json" && output != "table" {
		return fmt.Errorf("--output must be table or json")
	}
	action := cmd.Name()
	body := map[string]any{}
	if action == "import" || action == "rescan" {
		if cmd.Flags().Changed("skill") && cmd.Flags().Changed("all") {
			return fmt.Errorf("--skill and --all are mutually exclusive")
		}
		strategy, _ := cmd.Flags().GetString("on-conflict")
		if !slices.Contains([]string{"skip", "rename", "overwrite"}, strategy) {
			return fmt.Errorf("--on-conflict must be skip, rename, or overwrite")
		}
		body["on_conflict"] = strategy
		if cmd.Flags().Changed("skill") {
			body["skills"], _ = cmd.Flags().GetStringArray("skill")
		}
		if all, _ := cmd.Flags().GetBool("all"); all {
			body["all"] = true
		}
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	path := "/api/skill-packages"
	if action == "get" || action == "rescan" || action == "dissolve" || action == "delete" {
		ref, err := resolveSkillPackageRef(cmd, client, args[0])
		if err != nil {
			return err
		}
		path += "/" + ref.ID
	}
	if action == "dissolve" || action == "delete" {
		return runSkillPackageRemoval(cmd, client, path)
	}
	if action == "list" || action == "get" {
		result, err := requestSkillPackage(cmd, client, path, nil)
		if err != nil {
			return err
		}
		return printSkillPackageResponse(cmd, result, action)
	}
	previewBody := map[string]any{}
	previewPath := path + "/preview"
	applyPath := path + "/apply"
	apply, _ := cmd.Flags().GetBool("apply")
	if action == "import" {
		previewBody["url"] = args[0]
		dryRun, _ := cmd.Flags().GetBool("dry-run")
		apply = !dryRun
	} else {
		previewPath, applyPath = path+"/rescan", path+"/rescan"
		body["apply"] = true
		if cmd.Flags().Changed("url") {
			url, _ := cmd.Flags().GetString("url")
			previewBody["url"], body["url"] = url, url
		}
	}
	preview, err := requestSkillPackage(cmd, client, previewPath, previewBody)
	if err != nil {
		return err
	}
	// A candidate state this CLI cannot interpret cannot be selected from: the
	// preview is printed once as raw JSON, whatever the output preference, and
	// no apply is sent.
	if err := skillPackageStatesKnown(preview); err != nil {
		if printErr := cli.PrintJSON(cmd.OutOrStdout(), preview); printErr != nil {
			return printErr
		}
		return err
	}
	if err := validateSkillPackageSelection(preview, body); err != nil {
		if printErr := printSkillPackageResponse(cmd, preview, "preview"); printErr != nil {
			return printErr
		}
		return err
	}
	warnSkillPackageDuplicateNames(cmd.ErrOrStderr(), preview, body)
	if !apply {
		next := "Omit --dry-run to apply."
		if action == "rescan" {
			next = "Use --apply to update this package."
		}
		fmt.Fprintln(cmd.ErrOrStderr(), "Read-only preview; no workspace changes. "+next)
		if cmd.Flags().Changed("skill") || cmd.Flags().Changed("all") || cmd.Flags().Changed("on-conflict") {
			fmt.Fprintln(cmd.ErrOrStderr(), "Selection/conflict flags were not applied to this preview; stdout shows the server's default selection.")
		}
		return printSkillPackageResponse(cmd, preview, "preview")
	}
	// Do not resolve manifests or filter on can_write here: rename may create
	// an independent skill even when the existing target cannot be overwritten.
	// Omitting both selectors delegates defaults (including rescan) to the server.
	body["preview_id"] = preview["preview_id"]
	if action == "import" {
		body["url"] = nestedMap(preview, "source")["url"]
	}
	result, err := requestSkillPackage(cmd, client, applyPath, body)
	if err != nil {
		return err
	}
	// The contract reports every preview candidate, including unselected and
	// removed paths. An empty or truncated report cannot establish success: it
	// is printed once as raw JSON, whatever the output preference, and fails.
	if !skillPackageReportCovers(result, preview) {
		if printErr := cli.PrintJSON(cmd.OutOrStdout(), result); printErr != nil {
			return printErr
		}
		return fmt.Errorf("skill package report does not cover every preview candidate; result is indeterminate. %s", skillPackageRepreview)
	}
	return printSkillPackageResponse(cmd, result, "apply")
}

const skillPackageTimeoutHelp = "The server has a 45-second work limit; the CLI waits at least 60 seconds for its report and honors MULTICA_HTTP_TIMEOUT."

const skillPackageRepreview = "Preview again with 'multica skill package import <url> --dry-run' or 'multica skill package rescan <package-id>', inspect the report, then explicitly select any remaining items."

func requestSkillPackage(cmd *cobra.Command, client *cli.APIClient, path string, body map[string]any) (map[string]any, error) {
	// Both transport and context must outlive the server's 45s work deadline
	// so it can return partial results. Each request gets a fresh finite budget.
	repreview := skillPackageRepreview
	kind := "Skill package"
	if strings.HasPrefix(path, "/api/skill-folders") {
		repreview = "Preview again with multica skill folder migrate, inspect the report, then explicitly apply. No write was retried."
		kind = "Skill organization"
	}
	timeout := cli.AtLeastAPITimeout(60 * time.Second)
	client.HTTPClient.Timeout = timeout
	ctx, cancel := context.WithTimeout(cmd.Context(), timeout)
	defer cancel()
	var result map[string]any
	var err error
	if body == nil {
		err = client.GetJSON(ctx, path, &result)
	} else {
		err = client.PostJSON(ctx, path, body, &result)
	}
	if err == nil {
		return result, nil
	}
	var httpErr *cli.HTTPError
	isHTTPError := errors.As(err, &httpErr)
	if isHTTPError && !httpErr.BodyTruncated && json.Unmarshal([]byte(httpErr.Body), &result) == nil && result != nil {
		// Preserve structured server errors too, without a second JSON document.
		if printErr := cli.PrintJSON(cmd.OutOrStdout(), result); printErr != nil {
			return nil, printErr
		}
	}
	writing := body != nil && (strings.HasSuffix(path, "/apply") || body["apply"] == true)
	if writing && isHTTPError && httpErr.StatusCode == http.StatusConflict {
		return nil, cli.WithUserMessage(kind+" apply conflict. "+repreview, err)
	}
	if writing && (!isHTTPError || httpErr.StatusCode >= 500) {
		return nil, cli.WithUserMessage(cli.FormatError(err, false)+" The apply result is indeterminate. "+repreview, err)
	}
	return nil, err
}

// The wire contract's preview candidate states and apply item statuses. A
// newer server may add others; the CLI then prints the report and fails instead
// of driving the next write or the exit code from a status it cannot interpret.
var (
	skillPackageStates  = []string{"new", "adoptable", "changed", "unchanged", "removed", "conflict", "failed"}
	skillPackageApplied = []string{"created", "adopted", "updated", "unchanged", "skipped", "retained"}
)

// skillPackageStatesKnown reports the first preview candidate whose state this
// CLI cannot select from.
func skillPackageStatesKnown(preview map[string]any) error {
	for _, c := range jsonList[map[string]any](preview, "candidates") {
		if state := strVal(c, "state"); !slices.Contains(skillPackageStates, state) {
			return fmt.Errorf("skill package preview reported unsupported candidate state %q for %s; no apply was sent. %s", state, skillPackageDisplayPath(c), skillPackageRepreview)
		}
	}
	return nil
}

// skillPackageReportCovers reports whether the apply report holds an item for
// every preview candidate and no other path.
func skillPackageReportCovers(result, preview map[string]any) bool {
	candidates := jsonList[map[string]any](preview, "candidates")
	paths := map[string]bool{}
	for _, item := range jsonList[map[string]any](result, "results") {
		paths[strVal(item, "path")] = true
	}
	if len(paths) != len(candidates) {
		return false
	}
	for _, item := range candidates {
		if !paths[strVal(item, "path")] {
			return false
		}
	}
	return true
}

func validateSkillPackageSelection(preview, selection map[string]any) error {
	requested, ok := selection["skills"].([]string)
	if !ok {
		return nil
	}
	available := []string{}
	for _, item := range jsonList[map[string]any](preview, "candidates") {
		available = append(available, strVal(item, "path"))
	}
	unknown := []string{}
	for _, path := range requested {
		if !slices.Contains(available, path) {
			unknown = append(unknown, path)
		}
	}
	if len(unknown) > 0 {
		return fmt.Errorf("--skill paths are not in the preview: %q; available paths: %q", unknown, available)
	}
	return nil
}

// jsonList returns the objects (or strings) under key, skipping others.
func jsonList[T any](m map[string]any, key string) []T {
	values, _ := m[key].([]any)
	items := make([]T, 0, len(values))
	for _, v := range values {
		if item, ok := v.(T); ok {
			items = append(items, item)
		}
	}
	return items
}

func printSkillPackageResponse(cmd *cobra.Command, result map[string]any, kind string) error {
	failed, indeterminate := false, ""
	if kind == "apply" {
		// The failed flag and the item statuses decide the exit code; a status
		// outside the contract leaves the outcome unknown and is never success.
		var ok bool
		if failed, ok = result["failed"].(bool); !ok {
			indeterminate = "missing failed flag"
		}
		for _, item := range jsonList[map[string]any](result, "results") {
			switch status := strVal(item, "status"); {
			case status == "failed":
				failed = true
			case !slices.Contains(skillPackageApplied, status):
				indeterminate = fmt.Sprintf("unsupported item status %q for %s", status, skillPackageDisplayPath(item))
			}
		}
	}
	output, _ := cmd.Flags().GetString("output")
	// Failure reports must remain complete and machine-readable even when the
	// caller normally prefers tables. Warnings and exit errors use stderr.
	if output == "json" || failed || indeterminate != "" {
		if err := cli.PrintJSON(cmd.OutOrStdout(), result); err != nil {
			return err
		}
	} else {
		printSkillPackageTable(cmd, result, kind)
	}
	if indeterminate != "" {
		return fmt.Errorf("skill package apply result is indeterminate (%s). %s", indeterminate, skillPackageRepreview)
	}
	if failed {
		return fmt.Errorf("one or more skill package items failed; successful items remain applied. %s", skillPackageRepreview)
	}
	return nil
}

func printSkillPackageTable(cmd *cobra.Command, result map[string]any, kind string) {
	w := cmd.OutOrStdout()
	if kind == "list" || kind == "get" {
		packages := jsonList[map[string]any](result, "packages")
		if kind == "get" {
			packages = []map[string]any{result}
		}
		rows := make([][]string, 0, len(packages))
		for _, p := range packages {
			fullID, _ := cmd.Flags().GetBool("full-id")
			rows = append(rows, []string{displayID(strVal(p, "id"), kind == "get" || fullID), strVal(p, "owner_repo"), strVal(p, "subdirectory"), strVal(p, "ref"), strVal(p, "source_url")})
		}
		cli.PrintTable(w, []string{"ID", "REPOSITORY", "SUBDIRECTORY", "REF", "SOURCE"}, rows)
		if kind == "get" {
			rows = nil
			for _, c := range jsonList[map[string]any](result, "candidates") {
				rows = append(rows, []string{skillPackageDisplayPath(c), strVal(c, "name"), strVal(c, "description"), strVal(c, "digest")})
			}
			cli.PrintTable(w, []string{"PATH (LAST APPLIED)", "NAME", "DESCRIPTION", "DIGEST"}, rows)
		}
		return
	}
	key := "results"
	headers := []string{"PATH", "STATUS", "SKILL_ID", "CODE", "REASON", "RETRYABLE"}
	if kind == "preview" {
		key = "candidates"
		headers = []string{"PATH", "NAME", "STATE", "DEFAULT", "CAN_WRITE", "CONFLICT", "FILES", "SIZE"}
		source := nestedMap(result, "source")
		fmt.Fprintf(w, "Source: %s (ref %s, revision %s)\n", strVal(source, "url"), strVal(source, "ref"), strVal(source, "revision"))
		fmt.Fprintln(w, "Read-only preview. DEFAULT shows the server selection without --skill/--all.")
	}
	if p := nestedMap(result, "package"); len(p) > 0 {
		fmt.Fprintf(w, "Package: %s (saved source %s, ref %s)\n", strVal(p, "id"), strVal(p, "source_url"), strVal(p, "ref"))
	}
	items := jsonList[map[string]any](result, key)
	rows := [][]string{}
	for _, m := range items {
		row := []string{skillPackageDisplayPath(m)}
		fields := []string{"status", "skill_id", "code", "reason", "retryable"}
		if kind == "preview" {
			fields = []string{"name", "state", "default_selected", "can_write", "conflict", "file_count", "bytes"}
		}
		for _, field := range fields {
			if size, ok := m[field].(float64); field == "bytes" && ok {
				row = append(row, formatBytes(int64(size)))
			} else {
				row = append(row, strVal(m, field))
			}
		}
		rows = append(rows, row)
	}
	cli.PrintTable(w, headers, rows)
	printSkillDiagnostics(w, result)
	for _, m := range items {
		if diagnostics, _ := m["diagnostics"].([]any); len(diagnostics) > 0 {
			fmt.Fprintf(w, "Diagnostics for %s:\n", skillPackageDisplayPath(m))
			printSkillDiagnostics(w, m)
		}
	}
}

func skillPackageDisplayPath(m map[string]any) string {
	if p := strVal(m, "path"); p != "" {
		return p
	}
	return "(repository root)"
}

func warnSkillPackageDuplicateNames(w io.Writer, preview, selection map[string]any) {
	paths := map[string][]string{}
	for _, c := range jsonList[map[string]any](preview, "candidates") {
		// Only new candidates selected for the next apply can race each other
		// for a name. Imported/renamed candidates do not have this limitation.
		selected := c["default_selected"] == true
		if explicit, ok := selection["skills"].([]string); ok {
			selected = slices.Contains(explicit, strVal(c, "path"))
		} else if selection["all"] == true {
			selected = true
		}
		if selected && strVal(c, "state") == "new" && strVal(c, "name") != "" {
			name := strVal(c, "name")
			paths[name] = append(paths[name], skillPackageDisplayPath(c))
		}
	}
	names := []string{}
	for name, candidates := range paths {
		if len(candidates) > 1 {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	for _, name := range names {
		fmt.Fprintf(w, "Warning: candidates named %q (%s) may return name_conflict on the first apply, even with --on-conflict rename. %s\n", name, strings.Join(paths[name], ", "), skillPackageRepreview)
	}
}

// Single-skill import and refresh also expose these optional diagnostics.
func printSkillDiagnostics(w io.Writer, result map[string]any) {
	diagnostics, _ := result["diagnostics"].([]any)
	for _, item := range diagnostics {
		d, ok := item.(map[string]any)
		if !ok {
			continue
		}
		fmt.Fprintf(w, "Diagnostic %s: %s", strVal(d, "code"), strVal(d, "message"))
		for _, key := range []string{"path", "target", "retryable"} {
			if _, exists := d[key]; exists {
				fmt.Fprintf(w, " (%s=%s)", key, strVal(d, key))
			}
		}
		fmt.Fprintln(w)
	}
}
