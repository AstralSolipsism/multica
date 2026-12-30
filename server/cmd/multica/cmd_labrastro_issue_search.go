package main

import (
	"fmt"
	"net/url"
	"os"

	"github.com/spf13/cobra"

	"github.com/multica-ai/multica/server/internal/cli"
)

// applyIssueSearchPage runs the OL-458 preflight — the workspace is required,
// --scope must be known and --offset must not be negative — and writes the
// effective --limit, --offset and --scope onto params. It returns the page the
// request carries so --output json can echo it.
func applyIssueSearchPage(cmd *cobra.Command, client *cli.APIClient, params url.Values) (limit, offset int, err error) {
	if client.WorkspaceID == "" {
		if _, err := requireWorkspaceID(cmd); err != nil {
			return 0, 0, err
		}
	}
	scope, _ := cmd.Flags().GetString("scope")
	if scope != "all" && scope != "title_desc" {
		return 0, 0, fmt.Errorf("invalid --scope %q: valid values are all, title_desc", scope)
	}
	limit, _ = cmd.Flags().GetInt("limit")
	offset, _ = cmd.Flags().GetInt("offset")
	if offset < 0 {
		return 0, 0, fmt.Errorf("--offset must be zero or greater")
	}
	// The server caps the page at 50; echo the effective limit so callers
	// paging with offset += limit do not skip issues (OL-458 review #4).
	if limit <= 0 || limit > issueSearchMaxLimit {
		limit = issueSearchMaxLimit
	}

	params.Set("limit", fmt.Sprintf("%d", limit))
	if offset > 0 {
		params.Set("offset", fmt.Sprintf("%d", offset))
	}
	if scope == "title_desc" {
		params.Set("scope", scope)
	}
	return limit, offset, nil
}

// issueSearchJSONPage wraps the server's search response with the paging
// envelope: the page that was requested and whether more issues follow.
func issueSearchJSONPage(result map[string]any, issuesRaw []any, limit, offset int) map[string]any {
	page := map[string]any{
		"issues":   issuesRaw,
		"limit":    limit,
		"offset":   offset,
		"has_more": boolVal(result, "has_more"),
	}
	if boolVal(result, "comments_incomplete") {
		page["comments_incomplete"] = true
	}
	return page
}

// printIssueSearchHasMore tells table readers where the next page starts.
func printIssueSearchHasMore(result map[string]any, offset, count int) {
	if boolVal(result, "has_more") {
		fmt.Fprintf(os.Stderr, "More results available: --offset %d\n", offset+count)
	}
}

// boolVal reads a boolean field from a decoded JSON object, defaulting to
// false when the backend omitted it.
func boolVal(m map[string]any, key string) bool {
	v, _ := m[key].(bool)
	return v
}
