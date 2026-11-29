package main

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"unicode/utf8"

	"github.com/spf13/cobra"

	"github.com/multica-ai/multica/server/internal/cli"
)

func runIssueSearch(cmd *cobra.Command, args []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}

	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	if client.WorkspaceID == "" {
		if _, err := requireWorkspaceID(cmd); err != nil {
			return err
		}
	}

	scope, _ := cmd.Flags().GetString("scope")
	if scope != "all" && scope != "title_desc" {
		return fmt.Errorf("invalid --scope %q: valid values are all, title_desc", scope)
	}

	includeClosed, _ := cmd.Flags().GetBool("include-closed")

	limit, _ := cmd.Flags().GetInt("limit")
	offset, _ := cmd.Flags().GetInt("offset")
	if offset < 0 {
		return fmt.Errorf("--offset must be zero or greater")
	}
	// The server caps the page at 50; echo the effective limit so callers
	// paging with offset += limit do not skip issues (OL-458 review #4).
	if limit <= 0 || limit > issueSearchMaxLimit {
		limit = issueSearchMaxLimit
	}

	params := url.Values{}
	params.Set("q", args[0])
	params.Set("limit", fmt.Sprintf("%d", limit))
	if offset > 0 {
		params.Set("offset", fmt.Sprintf("%d", offset))
	}
	if includeClosed {
		params.Set("include_closed", "true")
	}
	if scope == "title_desc" {
		params.Set("scope", scope)
	}
	if projectInput, _ := cmd.Flags().GetString("project"); projectInput != "" {
		project, err := resolveProjectID(ctx, client, projectInput)
		if err != nil {
			return err
		}
		params.Set("project_id", project.ID)
	}

	path := "/api/issues/search?" + params.Encode()

	var result map[string]any
	if err := client.GetJSON(ctx, path, &result); err != nil {
		return fmt.Errorf("search issues: %w", err)
	}

	issuesRaw, _ := result["issues"].([]any)

	output, _ := cmd.Flags().GetString("output")
	if output == "json" {
		wrapped := map[string]any{
			"issues":   issuesRaw,
			"limit":    limit,
			"offset":   offset,
			"has_more": boolVal(result, "has_more"),
		}
		return cli.PrintJSON(os.Stdout, wrapped)
	}

	headers := []string{"KEY", "TITLE", "STATUS", "MATCH"}
	rows := make([][]string, 0, len(issuesRaw))
	for _, raw := range issuesRaw {
		issue, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		matchInfo := strVal(issue, "match_source")
		if snippet := strVal(issue, "matched_snippet"); snippet != "" {
			if utf8.RuneCountInString(snippet) > 50 {
				runes := []rune(snippet)
				snippet = string(runes[:47]) + "..."
			}
			matchInfo += ": " + snippet
		}
		rows = append(rows, []string{
			strVal(issue, "identifier"),
			strVal(issue, "title"),
			strVal(issue, "status"),
			matchInfo,
		})
	}
	cli.PrintTable(os.Stdout, headers, rows)
	if hasMore := boolVal(result, "has_more"); hasMore {
		fmt.Fprintf(os.Stderr, "More results available: --offset %d\n", offset+len(issuesRaw))
	}
	return nil
}

// boolVal reads a boolean field from a decoded JSON object, defaulting to
// false when the backend omitted it.
func boolVal(m map[string]any, key string) bool {
	v, _ := m[key].(bool)
	return v
}
