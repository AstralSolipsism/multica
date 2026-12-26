package main

import (
	"encoding/json"
	"net/url"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func init() { baselineSubcommands = append(baselineSubcommands, newC4Cmd) }

func newC4Cmd() *cobra.Command {
	root := &cobra.Command{Use: "c4", Short: "Inspect LikeC4 views derived from Wiki revisions"}
	for _, action := range []string{"validate", "inspect", "diff", "export", "components"} {
		cmd := &cobra.Command{Use: action + " <project-id>", Args: cobra.ExactArgs(1), RunE: runC4}
		flags := cmd.Flags()
		flags.String("page", "", "Wiki page slug or UUID")
		if action != "components" {
			_ = cmd.MarkFlagRequired("page")
		}
		if action != "export" {
			flags.String("output", "json", "Output format (json)")
		}
		if action == "diff" {
			flags.String("from", "", "Base revision")
			_ = cmd.MarkFlagRequired("from")
			flags.String("to", "", "Target revision (default latest)")
		} else {
			flags.String("revision", "", "Wiki revision (default latest)")
		}
		switch action {
		case "components":
			cmd.Short = "Look up Wiki component ownership, tests and merged pull requests"
			flags.String("component", "", "Component FQN")
			flags.String("path", "", "Repository-relative file, directory or test entry")
			flags.String("clause", "", "Clause key or UUID")
			cmd.MarkFlagsMutuallyExclusive("component", "path", "clause")
		case "validate":
			flags.String("content-file", "", "Validate a draft Wiki Markdown file instead of a stored revision")
			cmd.MarkFlagsMutuallyExclusive("content-file", "revision")
		case "inspect":
			flags.String("view", "", "Limit output to one view")
		case "export":
			flags.String("format", "c4", "Read-only snapshot format (c4)")
		}
		root.AddCommand(cmd)
	}
	return root
}

func runC4(cmd *cobra.Command, args []string) error {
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
	page := mustString(cmd, "page")
	base := "/api/projects/" + project + "/baseline"
	path := base + "/pages/" + url.PathEscape(page) + "/c4"
	q := url.Values{}
	for _, key := range []string{"revision", "view", "from", "to", "format"} {
		if f := cmd.Flags().Lookup(key); f != nil && f.Value.String() != "" {
			q.Set(key, f.Value.String())
		}
	}
	if cmd.Name() == "export" {
		data, err := client.DownloadFile(ctx, path+"/export?"+q.Encode())
		if err != nil {
			return baselineRequestError(err, false)
		}
		_, err = cmd.OutOrStdout().Write(data)
		return err
	}
	if mustString(cmd, "output") != "json" {
		return baselineFailure(2, "--output must be json")
	}
	var raw json.RawMessage
	if cmd.Name() == "validate" && cmd.Flags().Changed("content-file") {
		content, readErr := baselineReadContent(mustString(cmd, "content-file"))
		if readErr != nil {
			return readErr
		}
		err = client.PostJSON(ctx, base+"/c4/validate", map[string]string{"page_slug": page, "content_markdown": content}, &raw)
	} else {
		switch cmd.Name() {
		case "components":
			path = base + "/c4/components"
			if page != "" {
				q.Set("page", page)
			}
			for _, flag := range []string{"component", "path", "clause"} {
				if value := mustString(cmd, flag); value != "" {
					q.Set("kind", flag)
					q.Set("query", value)
				}
			}
		case "diff":
			path += "/diff"
		}
		err = client.GetJSON(ctx, path+"?"+q.Encode(), &raw)
	}
	if err != nil {
		return baselineRequestError(err, false)
	}
	if err = cli.PrintJSON(cmd.OutOrStdout(), raw); err != nil {
		return err
	}
	if cmd.Name() == "validate" {
		var result struct {
			Diagnostics []json.RawMessage
			SHA         string `json:"source_sha256"`
		}
		if err = json.Unmarshal(raw, &result); err != nil {
			return err
		}
		if result.SHA == "" || len(result.Diagnostics) > 0 {
			return baselineFailure(1, "missing or invalid Wiki LikeC4 model")
		}
	}
	return nil
}
