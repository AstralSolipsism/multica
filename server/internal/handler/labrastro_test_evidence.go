package handler

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Bind the test scope to the same contract used for verdict validity. Fetch
// the replaceable GitHub rows once, including when no review has been posted.
func (s *engineeringState) loadTestChecks(ctx context.Context, issues map[pgtype.UUID]*traceIssue, patches map[pgtype.UUID][]db.ListReviewPatchesRow) error {
	var ids []pgtype.UUID
	for id, t := range issues {
		t.bindTests()
		if len(t.tests) == 0 || !t.active || t.contract.Incomplete {
			continue
		}
		for _, p := range patches[id] {
			if p.Kind == "github" && p.State != "closed" {
				ids = append(ids, p.ID)
			}
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := s.q.ListReviewCheckRuns(ctx, db.ListReviewCheckRunsParams{WorkspaceID: s.project.WorkspaceID, PrIds: ids})
	if err != nil {
		return err
	}
	now := time.Now()
	byPR := map[pgtype.UUID][]clauses.CheckRun{}
	for _, row := range rows {
		if staleGitHubSnapshot(row.State, now.Sub(row.SnapshotFetchedAt.Time)) {
			continue
		}
		c := row.GithubPullRequestCheckRun
		var report *clauses.TestRun
		if len(c.TestExecution) != 0 {
			if err := json.Unmarshal(c.TestExecution, &report); err != nil {
				return err
			}
		}
		byPR[c.PrID] = append(byPR[c.PrID], clauses.CheckRun{
			Report: report, Head: row.HeadSha, Base: row.BaseSha, SnapshotHead: row.SnapshotHeadSha, RunHead: c.HeadSha,
			FetchedAt: row.SnapshotFetchedAt.Time, Ordinal: c.Ordinal, StatusContext: c.IsStatusContext,
			Name: c.Name, Status: c.Status, Conclusion: c.Conclusion.String, DetailsURL: c.DetailsUrl.String,
		})
	}
	for _, t := range issues {
		if t.active && !t.contract.Incomplete {
			t.checks = byPR
		}
	}
	return nil
}

func (t *traceIssue) bindTests() {
	if !t.active || t.contract.Incomplete {
		return
	}
	seen := map[string]bool{}
	for _, c := range t.contract.Clauses {
		if !seen[c.TargetClauseVersionID] {
			seen[c.TargetClauseVersionID] = true
			t.tests = append(t.tests, clauses.TestClause{Project: c.TargetProjectID, ID: c.ClauseID, Version: c.TargetClauseVersionID, Semantic: c.SemanticVersionID})
		}
	}
}

// Resolve all delivery obligations without a viewer filter. The stored pins
// stay internal. Reads project only the viewer's applicable test item.
func snapshotTestPins(ctx context.Context, q *db.Queries, ws, pr pgtype.UUID) ([]clauses.TestPin, error) {
	ids, err := q.EngineeringPRIssues(ctx, db.EngineeringPRIssuesParams{PrID: pr})
	if err != nil || len(ids) == 0 {
		return nil, err
	}
	s := engineeringState{q: q, project: db.Project{WorkspaceID: ws}}
	issues := map[pgtype.UUID]*traceIssue{}
	projects := make([]pgtype.UUID, 0, len(ids))
	for _, id := range ids {
		issue, err := q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{WorkspaceID: ws, ID: id})
		if err != nil {
			return nil, err
		}
		issues[id] = &traceIssue{bindingProject: issue.ProjectID, verdictContext: verdictContext{issue: issue, active: issue.ProjectID.Valid}}
		projects = append(projects, issue.ProjectID)
	}
	if err := s.loadTraceContracts(ctx, projectaccess.Hidden{}, issues, ids); err != nil {
		return nil, err
	}
	rows, err := q.ListReviewPatches(ctx, db.ListReviewPatchesParams{WorkspaceID: ws, IssueIds: ids, ProjectIds: projects})
	if err != nil {
		return nil, err
	}
	patches := map[pgtype.UUID][]db.ListReviewPatchesRow{}
	for _, row := range rows {
		if row.ID == pr && row.Kind == "github" && row.State != "closed" {
			t := issues[row.IssueID]
			t.contract.Digest = clauses.SnapshotDigest(t.contract.Clauses)
			t.bindTests()
			patches[row.IssueID] = []db.ListReviewPatchesRow{row}
		}
	}
	if err := s.loadTraceModels(ctx, issues, patches); err != nil {
		return nil, err
	}
	var pins []clauses.TestPin
	for _, id := range ids {
		for _, p := range issues[id].patches {
			for _, c := range p.Tests {
				for _, item := range c.Items {
					pins = append(pins, p.Pin(c, item))
				}
			}
		}
	}
	return pins, nil
}

// Use the applicable model revision, never a draft from the live page or a
// subset selected by the matrix's component filter. Cache per project/revision.
func (p *traceBoundaryProject) addTests(ctx context.Context, row db.BoundaryWikiRevisionsRow, scope clauses.TestScope) error {
	page, rev := row.ProjectBaselinePage, row.ProjectBaselineRevision
	if p.tests == nil {
		p.tests = map[pgtype.UUID]map[string][]c4.Component{}
	}
	byClause, ok := p.tests[rev.ID]
	if !ok {
		byClause = map[string][]c4.Component{}
		p.tests[rev.ID] = byClause
		model, err := wikiC4Model(ctx, page, rev)
		if err != nil {
			// An unavailable compiler cannot establish CI coverage. Keep
			// independent review records accessible.
			return ctx.Err()
		}
		idx, err := c4.NewOwnership(model)
		if err != nil {
			return nil
		}
		for _, c := range idx.Components {
			for _, ref := range componentItem(c, p.refs).Clauses {
				if ref.ID.Valid {
					key := ref.ID.String()
					byClause[key] = append(byClause[key], c)
				}
			}
		}
	}
	for i := range scope {
		target := &scope[i]
		for _, c := range byClause[target.ID] {
			if c.Contract && len(c.Tests) == 0 {
				target.Missing = true
			}
			for _, name := range c.Tests {
				if strings.TrimSpace(name) == "" {
					target.Missing = true
					continue
				}
				target.Items = append(target.Items, clauses.TestItem{Component: c.FQN, Test: name, Model: c.RevisionID})
			}
		}
	}
	return nil
}
