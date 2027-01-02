package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
	"golang.org/x/mod/modfile"
)

func init() {
	issueCmd.AddCommand(newBoundaryCheckCmd())
}

func newBoundaryCheckCmd() *cobra.Command {
	root := &cobra.Command{Use: "boundary-check", Short: "Compare new dependencies with a Wiki C4 model"}
	for _, action := range []string{"run", "get"} {
		c := &cobra.Command{Use: action + " <issue-id>", Args: cobra.ExactArgs(1), PreRunE: validateTextOutput, RunE: runBoundaryCheck}
		c.Flags().String("pr", "", "Linked pull request ID or number")
		c.Flags().String("c4-revision", "", "Wiki revision number or UUID (default: bound target or effective model)")
		c.Flags().String("head-sha", "", "Patch head commit")
		c.Flags().String("worktree", "", "Repository root at or below the current directory (use its HEAD)")
		c.Flags().String("output", "text", "Output format: text or json")
		c.Short = "Read the boundary report, coverage gaps and candidate clause bindings"
		if action == "run" {
			c.Short = "Check a patch against the Wiki model and save the boundary report"
			c.Example = "  multica issue boundary-check run ISSUE --pr 12 --worktree . --base-sha BASE"
			c.Flags().String("base-sha", "", "Comparison commit (required with --pr and --worktree)")
			c.Flags().String("patch-file", "", "Unified diff file")
			c.Flags().String("changed-files", "", "JSON array of changed files with source or native import results")
			c.MarkFlagsMutuallyExclusive("worktree", "patch-file")
			c.MarkFlagsMutuallyExclusive("worktree", "changed-files")
			c.Long = `Check an existing patch, a local worktree, or a native analyzer's JSON.
This saves a report. Read it with issue boundary-check get before rerunning.
--worktree sends changed paths, Go and .csproj sources and diffs, supporting go.mod
files, the repository's go.work, and declared tests in affected Go packages.
Use --base-sha to include committed changes. With --pr it compares the merge base
to the committed HEAD and excludes local edits. Only a linked PR supplies a
verified target repository for a scoped Wiki model.
--changed-files accepts [{ "path":"ui/cart.ts", "imports":[{"line":4,"specifier":"./api"},
{"line":5,"dynamic":true}] }]. Supply repository-relative "resolved" paths or "pkg:" names
when the analyzer resolves aliases. Omitted imports mean missing coverage, [] means none.
Include supporting go.mod or package.json files with their repository paths, "content"
and "context_only":true. Include the workspace package manifests for internal aliases.
Combine with --patch-file to filter imports by added lines. Supply "tests" with
test names for non-Go entry points.`
		}
		root.AddCommand(c)
	}
	return root
}

func runBoundaryCheck(cmd *cobra.Command, args []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()
	head := mustString(cmd, "head-sha")
	var worktree *os.Root
	if dir := mustString(cmd, "worktree"); dir != "" {
		worktree, err = openProjectInputDir(dir, "worktree")
		if err != nil {
			return err
		}
		defer worktree.Close()
	}
	issue, err := resolveIssueRef(ctx, client, args[0])
	if err != nil {
		return err
	}
	endpoint := "/api/issues/" + url.PathEscape(issue.ID) + "/boundary-checks"
	if worktree != nil {
		// Check the issue before inspecting even HEAD in the local repository.
		if err := client.PostJSON(ctx, endpoint+"/inputs?preflight=true", nil, nil); err != nil {
			return err
		}
		actual, err := boundaryGit(ctx, worktree.Name(), "rev-parse", "--verify", "HEAD")
		if err != nil {
			return err
		}
		if head != "" && head != strings.TrimSpace(actual) {
			return fmt.Errorf("--head-sha does not match worktree HEAD")
		}
		head = strings.TrimSpace(actual)
	}
	refs := url.Values{}
	if ref := mustString(cmd, "pr"); ref != "" {
		var listed struct {
			PRs []map[string]any `json:"pull_requests"`
		}
		if err := client.GetJSON(ctx, issuePullRequestsPath(issue.ID), &listed); err != nil {
			return err
		}
		id, err := matchLinkedPullRequest(listed.PRs, ref)
		if err != nil {
			return err
		}
		refs.Set("pull_request_id", id)
	}
	if rev := mustString(cmd, "c4-revision"); rev != "" {
		refs.Set("c4_revision_id", rev)
	}
	if head != "" {
		refs.Set("head_sha", head)
	}
	var raw json.RawMessage
	if cmd.Name() == "get" {
		err = client.GetJSON(ctx, endpoint+"?"+refs.Encode(), &raw)
	} else {
		if head == "" {
			return fmt.Errorf("supply --head-sha or --worktree")
		}
		base := mustString(cmd, "base-sha")
		body := map[string]any{"base_sha": base}
		for key := range refs {
			body[key] = refs.Get(key)
		}
		if worktree != nil {
			files, base, err := boundaryWorktree(ctx, client, endpoint, worktree, head, base, refs)
			if err != nil {
				return err
			}
			body["base_sha"], body["changed_files"] = base, files
		}
		if file := mustString(cmd, "patch-file"); file != "" {
			patch, err := readProjectTextFile(file, "patch-file", 4<<20)
			if err != nil {
				return err
			}
			body["patch_text"] = patch
		}
		if file := mustString(cmd, "changed-files"); file != "" {
			input, err := readProjectTextFile(file, "changed-files", 4<<20)
			if err != nil {
				return err
			}
			body["changed_files"] = json.RawMessage(input)
		}
		err = client.PostJSON(ctx, endpoint, body, &raw)
	}
	if err != nil {
		return err
	}
	return printBoundaryCheck(cmd, raw)
}

func printBoundaryCheck(cmd *cobra.Command, raw json.RawMessage) error {
	if mustString(cmd, "output") == "json" {
		return cli.PrintJSON(cmd.OutOrStdout(), raw)
	}
	type boundaryOutput struct {
		ID             string           `json:"id"`
		Scope          map[string]any   `json:"boundary_scope"`
		Number         int              `json:"pr_number"`
		MissingBasis   string           `json:"missing_basis"`
		RecoveryAction string           `json:"recovery_action"`
		Additional     []boundaryOutput `json:"additional_reports"`
		Candidates     []struct {
			Page     string `json:"page_slug"`
			Anchor   string `json:"section_anchor"`
			Revision int    `json:"revision_number"`
			Hits     []struct {
				Number    int    `json:"pr_number"`
				Component string `json:"component_fqn"`
				Path      string `json:"path"`
				Page      string `json:"c4_page_slug"`
				Revision  int    `json:"c4_revision_number"`
			} `json:"hits"`
		} `json:"binding_candidates"`
		Status     string
		Head       string `json:"head_sha"`
		Base       string `json:"base_sha"`
		Page       string `json:"c4_page_slug"`
		Revision   int    `json:"c4_revision_number"`
		StalePatch bool   `json:"stale_patch"`
		StaleModel bool   `json:"stale_model"`
		Findings   []struct {
			Kind, File, Source, Target, Dependency, Rule string
			Line                                         int
			MissingBasis                                 string `json:"missing_basis"`
			RecoveryAction                               string `json:"recovery_action"`
		}
	}
	var report *boundaryOutput
	if err := json.Unmarshal(raw, &report); err != nil {
		return err
	}
	out := cmd.OutOrStdout()
	if report == nil {
		fmt.Fprintln(out, "No boundary check found.")
		return nil
	}
	for _, report := range append([]boundaryOutput{*report}, report.Additional...) {
		if report.Number != 0 {
			fmt.Fprintf(out, "PR #%d  ", report.Number)
		}
		fmt.Fprintf(out, "%s  head=%s", report.Status, report.Head)
		if report.Base != "" {
			fmt.Fprintf(out, " base=%s", report.Base)
		}
		if report.Page != "" {
			fmt.Fprintf(out, "  %s v%d", report.Page, report.Revision)
		}
		if report.StalePatch {
			fmt.Fprint(out, "  stale_patch")
		}
		if report.StaleModel {
			fmt.Fprint(out, "  stale_model")
		}
		fmt.Fprintln(out)
		printBoundaryScope(out, report.ID, report.Scope)
		for _, f := range report.Findings {
			location := f.File
			if f.Line > 0 {
				location = fmt.Sprintf("%s:%d", f.File, f.Line)
			}
			fmt.Fprintln(out, f.Kind, location, f.Source, f.Target, f.Dependency, f.Rule)
			if f.MissingBasis != "" {
				fmt.Fprintf(out, "  Missing %s. %s\n", f.MissingBasis, f.RecoveryAction)
			}
		}
		if report.RecoveryAction != "" {
			fmt.Fprintf(out, "  Missing %s. %s\n", report.MissingBasis, report.RecoveryAction)
		}
	}
	for _, candidate := range report.Candidates {
		fmt.Fprintf(out, "Possible missing binding (advisory)  %s#%s@v%d\n", candidate.Page, candidate.Anchor, candidate.Revision)
		for _, hit := range candidate.Hits {
			fmt.Fprintf(out, "  PR #%d  %s → %s  %s@v%d\n", hit.Number, hit.Path, hit.Component, hit.Page, hit.Revision)
		}
	}
	return nil
}

func printBoundaryScope(w io.Writer, check string, scope map[string]any) {
	if check != "" {
		fmt.Fprintln(w, "    check", check)
	}
	if repo, _ := scope["repository"].(string); repo != "" {
		fmt.Fprint(w, "    repository ", repo)
		if reason, _ := scope["reason"].(string); reason != "" {
			fmt.Fprint(w, "  ", reason)
		}
		fmt.Fprintln(w)
	}
	if paths, _ := scope["excluded_paths"].([]any); len(paths) > 0 {
		fmt.Fprintln(w, "    excluded", paths)
	}
}

func boundaryGit(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("git %s in --worktree: %w", args[0], err)
	}
	return string(out), nil
}

// Git defaults to -p1 even for --no-prefix diffs. Select the strip level
// from the first header and leave path decoding and hunk parsing to Git.
func verdictStripLevel(patch string) string {
	var old string
	for line := range strings.SplitSeq(patch, "\n") {
		if names, ok := strings.CutPrefix(line, "diff --git "); ok {
			if strings.HasPrefix(strings.TrimPrefix(names, `"`), "a/") &&
				(strings.Contains(names, " b/") || strings.Contains(names, ` "b/`)) {
				return "-p1"
			}
			return "-p0"
		}
		// Plain unified diffs can omit the diff --git header.
		if name, ok := strings.CutPrefix(line, "--- "); ok {
			old = strings.TrimPrefix(name, `"`)
		}
		if name, ok := strings.CutPrefix(line, "+++ "); ok {
			if (strings.HasPrefix(old, "a/") || strings.HasPrefix(old, "/dev/null")) &&
				(strings.HasPrefix(strings.TrimPrefix(name, `"`), "b/") || strings.HasPrefix(name, "/dev/null")) {
				return "-p1"
			}
			break
		}
	}
	return "-p0"
}

// Use Git's read-only statistics mode for verdicts. Only paths go on the wire.
// Run outside the checkout so Git won't prefix paths with a subdirectory.
func reviewedPaths(ctx context.Context, patch string) ([]string, error) {
	cmd := exec.CommandContext(ctx, "git", "apply", "--numstat", "-z", verdictStripLevel(patch))
	cmd.Dir = os.TempDir()
	cmd.Stdin = strings.NewReader(patch)
	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("invalid_boundary_patch: %w. Supply a complete git diff --binary or use --reviewed-path when recording a verdict", err)
	}
	var paths []string
	for row := range strings.SplitSeq(string(output), "\x00") {
		if row == "" {
			continue
		}
		_, counts, _ := strings.Cut(row, "\t")
		_, name, _ := strings.Cut(counts, "\t")
		paths = append(paths, name)
	}
	return paths, nil
}

type worktreeFile struct {
	Path        string `json:"path"`
	Content     string `json:"content,omitempty"`
	AddedLines  []int  `json:"added_lines"`
	ContextOnly bool   `json:"context_only,omitempty"`
	Deleted     bool   `json:"deleted,omitempty"`
}

func boundaryWorktree(ctx context.Context, client *cli.APIClient, endpoint string, root *os.Root, head, base string, refs url.Values) ([]worktreeFile, string, error) {
	pr := refs.Has("pull_request_id")
	git := func(args ...string) (string, error) { return boundaryGit(ctx, root.Name(), args...) }
	if base == "" {
		if pr {
			return nil, "", fmt.Errorf("--base-sha is required for a PR comparison")
		}
		base = head
	} else {
		ref, err := git("rev-parse", "--verify", "--end-of-options", base+"^{commit}")
		if err != nil {
			return nil, "", err
		}
		base = strings.TrimSpace(ref)
	}
	comparison := base
	if pr {
		// Preserve the requested base SHA in the report, but exclude
		// changes made only on the target branch since the fork.
		comparison += "..." + head
	}
	diff, err := git("diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=0", comparison, "--", "*.go", "*.csproj")
	if err != nil {
		return nil, "", err
	}
	var inputs struct {
		Added map[string][]int `json:"added_lines"`
		Tests []string         `json:"test_files"`
	}
	req := map[string]string{"patch_text": diff, "c4_revision_id": refs.Get("c4_revision_id")}
	if err := client.PostJSON(ctx, endpoint+"/inputs", req, &inputs); err != nil {
		return nil, "", err
	}
	// Git selects all paths locally. Only source types with a native analyzer
	// need patch coordinates, so unrelated file contents stay in the checkout.
	names, err := git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", comparison, "--")
	if err != nil {
		return nil, "", err
	}
	var files []worktreeFile
	for names != "" {
		status, rest, _ := strings.Cut(names, "\x00")
		name, rest, _ := strings.Cut(rest, "\x00")
		names = rest
		lines, ok := inputs.Added[name]
		if !ok && status != "D" && (path.Ext(name) == ".go" || path.Ext(name) == ".csproj") {
			return nil, "", fmt.Errorf("missing patch coordinates for %s", name)
		}
		files = append(files, worktreeFile{Path: name, AddedLines: lines, Deleted: status == "D"})
	}
	if !pr {
		others, err := git("ls-files", "--others", "--exclude-standard", "-z")
		if err != nil {
			return nil, "", err
		}
		for name := range strings.SplitSeq(others, "\x00") {
			if name != "" {
				files = append(files, worktreeFile{Path: name})
			}
		}
	}
	// Never follow a symlink from a patch into the rest of the filesystem.
	read := func(name string) (string, bool) {
		if pr {
			src, err := git("show", head+":"+name)
			return src, err == nil
		}
		stat, err := root.Lstat(name)
		if err != nil || !stat.Mode().IsRegular() {
			return "", false
		}
		src, err := root.ReadFile(name)
		return string(src), err == nil
	}
	var workspace string
	seen := map[string]bool{}
	for i, f := range files {
		seen[f.Path] = true
		if !f.Deleted && (path.Ext(f.Path) == ".go" || path.Ext(f.Path) == ".csproj" || path.Base(f.Path) == "go.mod" || f.Path == "go.work") {
			files[i].Content, _ = read(f.Path)
			if f.Path == "go.work" {
				workspace = files[i].Content
			}
		}
	}
	includeModule := func(folder string) bool {
		name := path.Join(folder, "go.mod")
		if seen[name] {
			return true
		}
		src, ok := read(name)
		if ok {
			files = append(files, worktreeFile{Path: name, Content: src, ContextOnly: true})
			seen[name] = true
		}
		return ok
	}
	packages := map[string]bool{}
	for _, f := range files {
		if f.Deleted || path.Ext(f.Path) != ".go" {
			continue
		}
		packages[path.Dir(f.Path)] = true
		for folder := path.Dir(f.Path); ; folder = path.Dir(folder) {
			if includeModule(folder) || folder == "." {
				break
			}
		}
	}
	// An unchanged sibling can be the target of a new workspace import.
	if len(packages) != 0 && !seen["go.work"] {
		if src, ok := read("go.work"); ok {
			workspace = src
			files = append(files, worktreeFile{Path: "go.work", Content: src, ContextOnly: true})
		}
	}
	// Leave missing or invalid inputs to the server's coverage report.
	if workspace != "" {
		if work, err := modfile.ParseWork("go.work", []byte(workspace), nil); err == nil {
			for _, use := range work.Use {
				if filepath.IsLocal(use.Path) {
					includeModule(filepath.ToSlash(use.Path))
				}
			}
		}
	}
	var tests []string
	for _, name := range inputs.Tests {
		if !seen[name] && packages[path.Dir(name)] && strings.HasSuffix(name, "_test.go") {
			tests = append(tests, name)
			seen[name] = true
		}
	}
	if len(tests) > 0 {
		args := append([]string{"--literal-pathspecs", "ls-tree", "-z", "--name-only", head, "--"}, tests...)
		entries, err := git(args...)
		if err != nil {
			return nil, "", err
		}
		for name := range strings.SplitSeq(entries, "\x00") {
			if seen[name] && strings.HasSuffix(name, "_test.go") {
				if src, ok := read(name); ok {
					files = append(files, worktreeFile{Path: name, ContextOnly: true, Content: src})
				}
			}
		}
	}
	return files, base, nil
}
