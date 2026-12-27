package handler

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Bind the test scope to the same contract used for verdict validity. Fetch
// the replaceable GitHub rows once, including when no review has been posted.
func (s *engineeringState) loadTestChecks(ctx context.Context, issues map[pgtype.UUID]*traceIssue, patches map[pgtype.UUID][]db.ListReviewPatchesRow) error {
	var ids []pgtype.UUID
	for id, t := range issues {
		seen := map[string]bool{}
		for _, c := range t.contract.Clauses {
			target := clauses.TestClause{Project: c.TargetProjectID, ID: c.ClauseID, Version: c.TargetClauseVersionID}
			if !seen[target.Version] {
				seen[target.Version] = true
				t.tests = append(t.tests, target)
			}
		}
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
		byPR[c.PrID] = append(byPR[c.PrID], clauses.CheckRun{
			Head: row.HeadSha, Base: row.BaseSha, SnapshotHead: row.SnapshotHeadSha, RunHead: c.HeadSha,
			FetchedAt: row.SnapshotFetchedAt.Time, Ordinal: c.Ordinal, StatusContext: c.IsStatusContext,
			Name: c.Name, Status: c.Status, Conclusion: c.Conclusion.String, DetailsURL: c.DetailsUrl.String,
		})
	}
	for id, t := range issues {
		if t.active && !t.contract.Incomplete && slices.ContainsFunc(patches[id], func(p db.ListReviewPatchesRow) bool { return len(byPR[p.ID]) > 0 }) {
			t.checks = byPR
		}
	}
	return nil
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
