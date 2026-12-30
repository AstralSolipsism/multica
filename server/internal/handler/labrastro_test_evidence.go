package handler

import (
	"context"
	"encoding/json"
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
			ambiguous := p.Tests.AmbiguousTests()
			for _, c := range p.Tests {
				for _, item := range c.Items {
					if !ambiguous[item.Test] {
						pins = append(pins, p.Pin(c, item))
					}
				}
			}
		}
	}
	return pins, nil
}

// The empty key holds gaps with no identifiable owner. They apply once to
// the model, outside the intersection with the delivery's clause IDs.
// A nil index means the model could not establish the required set.
type testsByClause map[string]*clauses.TestClause

func (p *traceBoundaryProject) modelTests(ctx context.Context, row db.BoundaryWikiRevisionsRow) (testsByClause, error) {
	page, rev := row.ProjectBaselinePage, row.ProjectBaselineRevision
	if p.tests == nil {
		p.tests = map[pgtype.UUID]testsByClause{}
	}
	if tests, ok := p.tests[rev.ID]; ok {
		return tests, nil
	}
	p.tests[rev.ID] = nil
	model, err := wikiC4Model(ctx, page, rev)
	if err != nil {
		// Keep independent review records accessible if the compiler is down.
		return nil, ctx.Err()
	}
	idx, err := c4.NewOwnership(model)
	if err != nil {
		return nil, nil
	}
	tests := testsByClause{}
	for _, c := range idx.Components {
		for _, b := range componentItem(c, p.refs).TestBindings {
			target := tests[b.ClauseID]
			if target == nil {
				target = &clauses.TestClause{Explicit: map[clauses.TestItem]bool{}}
				tests[b.ClauseID] = target
			}
			item := clauses.TestItem{Component: c.FQN, Test: b.Test, Model: c.RevisionID}
			if b.Reason != "" {
				target.Gaps = append(target.Gaps, clauses.TestEvidence{Source: "ci", ClauseID: b.ClauseID, ClauseRef: b.ClauseRef,
					TestItem: &item, Reason: b.Reason, Recovery: b.Recovery})
				continue
			}
			target.Items = append(target.Items, item)
			target.Explicit[item] = c.TestBindings != nil
		}
	}
	p.tests[rev.ID] = tests
	return tests, nil
}

func (tests testsByClause) apply(project string, scope clauses.TestScope) {
	for i := range scope {
		target := &scope[i]
		if target.Project != project {
			continue
		}
		if tests == nil {
			target.Gaps = []clauses.TestEvidence{{Source: "ci", ClauseID: target.ID, Reason: "unavailable_test_model",
				Recovery: "Resolve the applicable C4 revision and its diagnostics before running the tests."}}
		} else if t := tests[target.ID]; t != nil {
			target.Items, target.Explicit, target.Gaps = t.Items, t.Explicit, t.Gaps
		}
	}
}
