package handler

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) RegisterLabrastroContractAssemblyRoutes(r chi.Router) {
	r.Get("/contract-context", h.issueContractContext)
}

func (h *Handler) issueContractContext(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUserWithDescription(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	ctx := r.Context()
	hidden, err := issueBaselineHiddenProjects(ctx, r, h.Queries, issue.WorkspaceID)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if !hidden.CanSeeProject(issue.ProjectID) {
		writeError(w, http.StatusNotFound, "issue not found")
		return
	}
	receipts, err := h.Queries.ListContractAssemblyReceipts(ctx, db.ListContractAssemblyReceiptsParams{
		WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, IssueProjectID: issue.ProjectID, HiddenProjectIds: hidden.IDs(),
	})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	result := map[string]any{"receipts": json.RawMessage(receipts)}
	if r.URL.Query().Get("preview") == "true" {
		rows, err := h.Queries.ListIssueContractTargets(ctx, db.ListIssueContractTargetsParams{
			WorkspaceID: issue.WorkspaceID, IssueProjectID: issue.ProjectID, IssueID: issue.ID,
		})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		preview, _, err := assembleIssueContract(ctx, h.Queries, issue.WorkspaceID, issue.ID, rows, hidden)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		result["preview"] = preview
	}
	writeJSON(w, http.StatusOK, result)
}

type lockedIssueContract struct {
	issue   db.LockIssueBaselineBindingIssueRow
	targets []db.ListIssueContractTargetsRow
}

func (h *Handler) lockIssueContract(ctx context.Context, q *db.Queries, ws, issueID pgtype.UUID, response *AgentTaskResponse) (*lockedIssueContract, error) {
	if response == nil || !response.contractProjectID.Valid {
		return nil, nil
	}
	source := response.contractProjectID
	// Discover the lock set first. A concurrent disable can commit while
	// delivery waits for a project lock, so resolve the clauses afterwards.
	var projects []pgtype.UUID
	var issue db.LockIssueBaselineBindingIssueRow
	var err error
	if issueID.Valid {
		projects, err = q.ListIssueContractProjects(ctx, db.ListIssueContractProjectsParams{
			WorkspaceID: ws, IssueProjectID: source, IssueID: issueID,
		})
		if err != nil {
			return nil, err
		}
	}
	if len(projects) > 0 {
		issue, err = lockIssueBaselineScope(ctx, q, db.Issue{WorkspaceID: ws, ProjectID: source, ID: issueID}, projects)
		if err != nil {
			return nil, err
		}
	} else if _, err = q.LockIssueBaselineBindingWorkspace(ctx, ws); err != nil {
		return nil, err
	}
	// Even an unbound task can carry the Wiki directory prepared before
	// delivery. Restore the plain project description if disable won the lock.
	project, err := q.LabrastroReadEngineeringProject(ctx, db.LabrastroReadEngineeringProjectParams{WorkspaceID: ws, ID: source})
	if err != nil {
		return nil, err
	}
	config, err := q.LabrastroClaimEngineering(ctx, db.LabrastroClaimEngineeringParams{
		WorkspaceID: ws, ProjectID: source, ProjectMain: response.IsProjectMainChat,
	})
	if err != nil {
		return nil, err
	}
	if !config.Enabled {
		response.ProjectDescription = project.Description.String
		return nil, nil
	}
	if config.WikiAgentID.Valid {
		h.includeWikiMaintainer(ctx, q, project, config.WikiAgentID, response)
	}
	if len(projects) == 0 {
		return nil, nil
	}
	rows, err := q.ListIssueContractTargets(ctx, db.ListIssueContractTargetsParams{
		WorkspaceID: ws, IssueProjectID: source, IssueID: issueID, LockedProjects: projects,
	})
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return &lockedIssueContract{issue: issue, targets: rows}, nil
}

// Authorize against the locked agent's current owner and persist the receipt
// in the same transaction as the task token.
func (c *lockedIssueContract) deliver(ctx context.Context, q *db.Queries, agent db.Agent, task *db.AgentTaskQueue, response *AgentTaskResponse) error {
	principals := projectaccess.RunPrincipals(*task, agent.OwnerID)
	if !principals[0].Valid {
		return nil
	}
	ws, source := agent.WorkspaceID, c.issue.ProjectID
	hidden, err := projectaccess.ForPrincipals(ctx, q, ws, principals...)
	if err != nil || !hidden.CanSeeProject(source) {
		return err
	}
	a, targets, err := assembleIssueContract(ctx, q, ws, task.IssueID, c.targets, hidden)
	if err != nil || len(targets) == 0 {
		return err
	}
	assembled, err := json.Marshal(a.AssembledClauses)
	if err != nil {
		return err
	}
	omitted, err := json.Marshal(a.OmittedClauses)
	if err != nil {
		return err
	}
	var trigger struct {
		HandoffRevision *int64 `json:"workflow_handoff_revision"`
	}
	phase := "claim"
	if json.Unmarshal(task.Context, &trigger) == nil && trigger.HandoffRevision != nil {
		phase = "handoff"
	} else if response.PriorSessionID != "" {
		phase = "resume"
	}
	response.ProjectDescription += "\n\n" + a.Text
	return q.RecordContractAssembly(ctx, db.RecordContractAssemblyParams{
		WorkspaceID: ws, IssueProjectID: source, IssueID: task.IssueID, TaskID: task.ID,
		TriggerPhase: phase, WorkflowStep: cmp.Or(task.WorkflowStep.String, c.issue.Status),
		TargetProjectIds: targets, SnapshotSha256: a.SnapshotSHA256,
		AssembledClauses: assembled, OmittedClauses: omitted, BudgetRunes: int32(a.BudgetRunes), UsedRunes: int32(a.UsedRunes),
	})
}

type contractRevision struct {
	slug     string
	number   int32
	sections []clauses.Section
}

// An implicit heading can have a different key today. Resolve it in the
// pinned revision by the version's own hash, preferring the original key.
func (r contractRevision) section(key, hash string) (clauses.Section, error) {
	var found clauses.Section
	for _, s := range r.sections {
		if s.Hash != hash {
			continue
		}
		if s.Key == key {
			return s, nil
		}
		found = s
	}
	if found.Hash == "" {
		return found, errors.New("bound clause missing from its revision")
	}
	return found, nil
}

func assembleIssueContract(ctx context.Context, q *db.Queries, ws, issue pgtype.UUID, rows []db.ListIssueContractTargetsRow, hidden projectaccess.Hidden) (traceability.Assembly, []pgtype.UUID, error) {
	a, projects, err := directIssueContract(ctx, q, ws, issue, rows, hidden)
	if err != nil {
		return traceability.Assembly{}, nil, err
	}
	var background []string
	for _, p := range projects {
		state := engineeringState{q: q, project: db.Project{WorkspaceID: ws, ID: p}}
		lines, err := state.contractBackground(ctx, a.AssembledClauses)
		if err != nil {
			return traceability.Assembly{}, nil, err
		}
		background = append(background, lines...)
	}
	a.AddBackground(background)
	return a, projects, nil
}

func directIssueContract(ctx context.Context, q *db.Queries, ws, issue pgtype.UUID, rows []db.ListIssueContractTargetsRow, hidden projectaccess.Hidden) (traceability.Assembly, []pgtype.UUID, error) {
	var projects []pgtype.UUID
	groups := make(map[pgtype.UUID][]db.ListIssueContractTargetsRow)
	for _, row := range rows {
		p := row.TargetProjectID
		if !hidden.CanSeeProject(p) {
			continue
		}
		applies, err := clauses.TargetApplies(row.VersionState, row.AppliesToScope, issue, row.Milestone, row.IssueCreatedAt.Time, row.ApprovedAt.Time)
		if err != nil {
			return traceability.Assembly{}, nil, err
		}
		if !applies {
			continue
		}
		if len(groups[p]) == 0 {
			projects = append(projects, p)
		}
		groups[p] = append(groups[p], row)
	}
	var direct []clauses.Clause
	for _, p := range projects {
		items, err := projectContractClauses(ctx, q, ws, p, groups[p])
		if err != nil {
			return traceability.Assembly{}, nil, err
		}
		direct = append(direct, items...)
	}
	return traceability.Assemble(uuidToString(issue), direct), projects, nil
}

func projectContractClauses(ctx context.Context, q *db.Queries, ws, project pgtype.UUID, rows []db.ListIssueContractTargetsRow) ([]clauses.Clause, error) {
	var ids []pgtype.UUID
	for _, row := range rows {
		ids = append(ids, row.RevisionID)
		if row.BasisRevisionID.Valid {
			ids = append(ids, row.BasisRevisionID)
		}
	}
	revisions, err := q.ListContractTargetRevisionsByID(ctx, db.ListContractTargetRevisionsByIDParams{
		WorkspaceID: ws, ProjectID: project, Ids: ids,
	})
	if err != nil {
		return nil, err
	}
	byID := make(map[pgtype.UUID]contractRevision, len(revisions))
	for _, r := range revisions {
		byID[r.ID] = contractRevision{r.Slug, r.RevisionNumber, clauses.Sections(uuidToString(r.PageID), r.ContentMarkdown)}
	}
	items := make([]clauses.Clause, 0, len(rows))
	for _, row := range rows {
		r := byID[row.RevisionID]
		section, err := r.section(row.ClauseKey, row.ContentSha256)
		if err != nil {
			return nil, err
		}
		c := clauses.Clause{
			TargetProjectID: uuidToString(project), ClauseID: uuidToString(row.ClauseID), ClauseKey: section.Key,
			RelationKind: row.RelationKind, TargetClauseVersionID: uuidToString(row.TargetVersionID),
			SemanticVersionID: uuidToString(row.SemanticVersionID), VersionState: row.VersionState,
			PageSlug: r.slug, SectionAnchor: section.Anchor, RevisionNumber: r.number, Title: section.Title, Body: section.Body,
		}
		if row.RelationKind == "changes" {
			basis := byID[row.BasisRevisionID]
			s, err := basis.section(row.ClauseKey, row.BasisHash.String)
			if err != nil {
				return nil, err
			}
			c.BasisClauseVersionID = uuidToString(row.BasisVersionID)
			c.BasisSemanticID = uuidToString(row.BasisSemanticID)
			c.BasisAnchor = fmt.Sprintf("%s#%s@v%d", basis.slug, s.Anchor, basis.number)
		}
		if row.NewerVersionID.Valid {
			c.NewerClauseVersionID = uuidToString(row.NewerVersionID)
			c.ChangeHint = fmt.Sprintf("已有新版 v%d (%s)，仍按绑定版本执行", row.NewerRevision.Int32, row.NewerState.String)
			if row.SemanticVersionID == row.NewerSemanticID {
				c.ChangeHint += "（契约语义未变）"
			}
		}
		items = append(items, c)
	}
	return items, nil
}

func (s *engineeringState) contractBackground(ctx context.Context, direct []clauses.Clause) ([]string, error) {
	p := s.project
	pid := uuidToString(p.ID)
	var idx *engineering.WikiIndex
	revisions := map[string]int32{}
	var commands, hashes []string
	seen := map[string]bool{}
	for _, c := range direct {
		if c.TargetProjectID != pid {
			continue
		}
		links := engineering.ExtractWikiLinks(c.Body)
		if len(links) == 0 {
			continue
		}
		if idx == nil {
			pages, err := s.q.LabrastroListBaselinePages(ctx, db.LabrastroListBaselinePagesParams{WorkspaceID: p.WorkspaceID, ProjectID: p.ID})
			if err != nil {
				return nil, err
			}
			idx, err = s.cachedWikiIndex(ctx, pages)
			if err != nil {
				return nil, err
			}
			for _, page := range pages {
				revisions[page.Slug] = page.LastRevisionNumber
			}
		}
		from := idx.PageIndex(c.PageSlug)
		for _, raw := range links {
			link := idx.ResolveWikiLink(from, raw)
			if link.Kind != "page" || link.State != "resolved" {
				continue
			}
			command := traceability.ReadCommand(pid, link.TargetSlug, link.SectionAnchor, revisions[link.TargetSlug])
			if !seen[command] {
				seen[command] = true
				_, hash := wikiLinkSummary(idx.Map(link.TargetSlug), link.SectionAnchor)
				commands = append(commands, command)
				hashes = append(hashes, hash)
			}
		}
	}
	summaries, err := wikiSummaryValues(ctx, s.q, p.WorkspaceID, p.ID, hashes)
	if err != nil {
		return nil, err
	}
	for i, hash := range hashes {
		// A missing model summary gives only the entry point. A Wiki map's
		// generated fallback can contain the section's entire first paragraph.
		commands[i] = strings.TrimSpace(wikiShort(summaries[hash], 80) + " `" + commands[i] + "`")
	}
	return commands, nil
}
