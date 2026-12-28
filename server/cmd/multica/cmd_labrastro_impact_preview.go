package main

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/spf13/cobra"
)

func init() { baselineSubcommands = append(baselineSubcommands, newImpactPreviewCmd) }

func newImpactPreviewCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "impact-preview <project-id>", Short: "Preview Wiki and C4 changes without saving or notifying", Args: cobra.ExactArgs(1), RunE: runImpactPreview}
	f := cmd.Flags()
	f.String("proposal", "", "Pending proposal UUID")
	f.String("scope", "", approvalScopeHelp)
	f.String("activation-rule", "manual_decider", "Proposed activation rule")
	f.String("page", "", "Wiki page slug")
	f.String("section", "", "Section anchor or title (draft file replaces this subtree)")
	f.String("clause", "", "Clause key or UUID")
	f.String("component", "", "Component FQN")
	f.String("edge-source", "", "Relationship source FQN")
	f.String("edge-target", "", "Relationship target FQN")
	f.String("issue", "", "Change issue UUID or identifier")
	f.String("content-file", "", "Draft Markdown file")
	f.String("edit-kind", "", "Draft edit hint: editorial, fact_sync or contract_change")
	f.Int("base", 0, "Base revision of the draft")
	f.Int("from", 0, "First saved revision")
	f.Int("to", 0, "Saved revision to compare or inspect with a section, clause, component or edge")
	f.String("output", "text", "Output format: text or json")
	return cmd
}

func runImpactPreview(cmd *cobra.Command, args []string) error {
	page, file, format := mustString(cmd, "page"), mustString(cmd, "content-file"), mustString(cmd, "output")
	from, _ := cmd.Flags().GetInt("from")
	to, _ := cmd.Flags().GetInt("to")
	base, _ := cmd.Flags().GetInt("base")
	if page == "" || format != "text" && format != "json" || (file != "") != (base > 0) ||
		from < 0 || to < 0 || base < 0 || from > 0 && to == 0 || file != "" && to != 0 {
		return baselineFailure(2, "use --page with optional --content-file and --base, --from and --to, or a selection and --to, and --output text or json")
	}
	body := map[string]any{}
	for flag, key := range map[string]string{"section": "section", "clause": "clause_id", "component": "component_fqn", "edge-source": "edge_source", "edge-target": "edge_target"} {
		if v := mustString(cmd, flag); v != "" {
			body[key] = v
		}
	}
	if to > 0 && from == 0 && len(body) == 0 {
		return baselineFailure(2, "--to without --from requires a section, clause, component or edge")
	}
	body["page_slug"] = page
	proposal := mustString(cmd, "proposal")
	if proposal != "" {
		body["proposal_id"] = proposal
	}
	if scope := mustString(cmd, "scope"); scope != "" {
		if proposal == "" || !json.Valid([]byte(scope)) {
			return baselineFailure(2, "--scope requires --proposal and a JSON scope")
		}
		body["applies_to_scope"] = json.RawMessage(scope)
		body["activation_rule"] = mustString(cmd, "activation-rule")
	}
	if kind := mustString(cmd, "edit-kind"); kind != "" {
		body["edit_kind_hint"] = kind
	}
	if file != "" {
		draft, err := baselineReadContent(file)
		if err != nil {
			return err
		}
		body["base_revision_number"], body["draft_markdown"] = base, draft
	} else if to > 0 {
		if from > 0 {
			body["from_revision"] = from
		}
		body["to_revision"] = to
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
	if ref := mustString(cmd, "issue"); ref != "" {
		issue, err := resolveIssueRef(ctx, client, ref)
		if err != nil {
			return err
		}
		body["issue_id"] = issue.ID
	}
	var raw json.RawMessage
	if err = client.PostJSON(ctx, "/api/projects/"+project.ID+"/baseline/impact-preview", body, &raw); err != nil {
		return baselineRequestError(err, false)
	}
	out := cmd.OutOrStdout()
	if format == "json" {
		return cli.PrintJSON(out, raw)
	}
	type element struct {
		Title    string
		Metadata map[string]any
	}
	type edge struct{ Label string }
	type impactIssue struct {
		Identifier, Title, Status string
		Category                  string `json:"status_category"`
		Links                     []struct {
			Path     []string
			Origin   string
			Relation string `json:"relation_kind"`
			Basis    int32  `json:"basis_revision"`
			Target   int32  `json:"target_revision"`
		}
	}
	var p struct {
		Approvals []approvalText
		Page      string `json:"page_slug"`
		From      int32  `json:"from_revision"`
		To        int32  `json:"to_revision"`
		Outcome   string
		Changes   []struct {
			Operation, Kind, Ref string
			Edit                 string `json:"edit_kind"`
			Lineage              []string
			Element              *struct{ Before, After *element }
			Edge                 *struct{ Before, After *edge }
		} `json:"semantic_changes"`
		Paths           [][]string
		InFlight        []impactIssue                    `json:"in_flight_issues"`
		Historical      []impactIssue                    `json:"historical_issues"`
		Implementations []struct{ Path, Paths []string } `json:"existing_implementations"`
		Tests           []struct {
			Path  []string
			Entry string
		} `json:"verification_entries"`
		Uncertainties struct {
			Restricted   int      `json:"restricted_cross_project_count"`
			Truncated    bool     `json:"pagination_truncated"`
			Unmapped     []string `json:"unmapped_paths"`
			Unregistered []string
		}
	}
	if err = json.Unmarshal(raw, &p); err != nil {
		return err
	}
	target := fmt.Sprintf("v%d", p.To)
	if p.To == 0 {
		target = "draft"
	}
	if p.From > 0 {
		target = fmt.Sprintf("v%d → %s", p.From, target)
	}
	fmt.Fprintln(out, p.Page, target, p.Outcome)
	for _, approval := range p.Approvals {
		approval.print(out)
	}
	for _, c := range p.Changes {
		fmt.Fprintln(out, c.Operation, c.Kind, c.Ref, c.Edit, strings.Join(c.Lineage, ", "))
		if c.Element != nil {
			for i, e := range []*element{c.Element.Before, c.Element.After} {
				if e != nil {
					fmt.Fprintln(out, " ", []string{"before", "after"}[i], e.Title, e.Metadata)
				}
			}
		}
		if c.Edge != nil {
			for i, e := range []*edge{c.Edge.Before, c.Edge.After} {
				if e != nil {
					fmt.Fprintln(out, " ", []string{"before", "after"}[i], e.Label)
				}
			}
		}
	}
	for _, path := range p.Paths {
		fmt.Fprintln(out, "via", strings.Join(path, " → "))
	}
	for i, items := range [][]impactIssue{p.InFlight, p.Historical} {
		for _, v := range items {
			fmt.Fprintln(out, []string{"in_flight", "historical"}[i], v.Identifier, v.Title, v.Status, v.Category)
			for _, link := range v.Links {
				fmt.Fprint(out, "  ", strings.Join(link.Path, " → "), " ", link.Origin, " ", link.Relation)
				if link.Basis > 0 {
					fmt.Fprintf(out, " v%d →", link.Basis)
				}
				fmt.Fprintf(out, " v%d\n", link.Target)
			}
		}
	}
	for _, c := range p.Implementations {
		fmt.Fprintln(out, "implementation", strings.Join(c.Path, " → "), strings.Join(c.Paths, ", "))
	}
	for _, v := range p.Tests {
		fmt.Fprintln(out, "test", strings.Join(v.Path, " → "), v.Entry)
	}
	u := p.Uncertainties
	if u.Restricted > 0 {
		fmt.Fprintln(out, "restricted_cross_project_count", u.Restricted)
	}
	if u.Truncated {
		fmt.Fprintln(out, "pagination_truncated")
	}
	for _, v := range u.Unmapped {
		fmt.Fprintln(out, "unmapped", v)
	}
	for _, v := range u.Unregistered {
		fmt.Fprintln(out, "unregistered", v, "· Wiki Agent investigation and backfill")
	}
	return nil
}
