package handler

import (
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/c4"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type bindingCandidate struct {
	c4Clause
	Project  pgtype.UUID  `json:"target_project_id"`
	Version  pgtype.UUID  `json:"clause_version_id"`
	Revision int32        `json:"revision_number"`
	Hits     []bindingHit `json:"hits"`
}

type bindingHit struct {
	PR        pgtype.UUID `json:"pull_request_id"`
	Number    int32       `json:"pr_number"`
	Head      string      `json:"head_sha"`
	Base      string      `json:"base_sha"`
	Model     pgtype.UUID `json:"c4_revision_id"`
	Revision  int32       `json:"c4_revision_number"`
	Page      string      `json:"c4_page_slug"`
	Path      string      `json:"path"`
	Component string      `json:"component_fqn"`
}

// Resolve all linked comparisons together so each visible clause appears
// once, with the exact path, component and comparison behind each hit.
func (h *Handler) boundaryCandidates(r *http.Request, issue db.Issue, idx c4.Ownership, reports []boundaryResponse) error {
	ctx := r.Context()
	type match struct {
		hit  bindingHit
		keys []string
	}
	var matches []match
	params := db.UnboundBoundaryClausesParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, ProjectID: issue.ProjectID}
	for _, report := range reports {
		if report.StalePatch || report.StaleModel || report.Status == "not_applicable" {
			continue
		}
		excluded := map[string]bool{}
		if report.Scope != nil {
			for _, name := range report.Scope.ExcludedPaths {
				excluded[name] = true
			}
		}
		for _, path := range report.ChangedPaths {
			if excluded[path] {
				continue
			}
			c, _ := idx.OwnerOf(path)
			if c == nil || len(c.ClauseRefs) == 0 {
				continue
			}
			m := match{hit: bindingHit{report.PullRequestID, report.Number, report.HeadSha, report.BaseSha, report.C4RevisionID, report.C4RevisionNumber, report.C4PageSlug, path, c.FQN}}
			for _, ref := range c.ClauseRefs {
				key := componentClauseKey(*c, ref)
				m.keys = append(m.keys, key)
				if id, err := util.ParseUUID(key); err == nil {
					params.ReferencedIds = append(params.ReferencedIds, id)
				}
			}
			matches = append(matches, m)
		}
	}
	if len(matches) == 0 {
		return nil
	}
	hidden, err := issueBaselineHiddenProjects(ctx, r, h.Queries, issue.WorkspaceID)
	if err != nil {
		return err
	}
	if !hidden.CanSeeProject(issue.ProjectID) {
		return pgx.ErrNoRows
	}
	params.HiddenProjectIds = hidden.Param()
	rows, err := h.Queries.UnboundBoundaryClauses(ctx, params)
	if err != nil {
		return err
	}
	refs := map[string]c4Clause{}
	versions := map[pgtype.UUID]db.UnboundBoundaryClausesRow{}
	for _, row := range rows {
		c := row.ProjectBaselineClause
		if c.ProjectID == issue.ProjectID {
			indexC4Clause(refs, row.Slug, c)
		} else {
			refs[c.ID.String()] = newC4Clause(row.Slug, c)
		}
		versions[c.ID] = row
	}
	candidates := []bindingCandidate{}
	type target struct{ project, clause pgtype.UUID }
	positions := map[target]int{}
	for _, m := range matches {
		for _, key := range m.keys {
			ref, ok := refs[key]
			if !ok {
				continue
			}
			row := versions[ref.ID]
			id := target{row.ProjectBaselineClause.ProjectID, ref.ID}
			i, found := positions[id]
			if !found {
				i = len(candidates)
				positions[id] = i
				candidates = append(candidates, bindingCandidate{c4Clause: ref, Project: id.project, Version: row.ProjectBaselineClause.EffectiveVersionID, Revision: row.RevisionNumber})
			}
			hits := candidates[i].Hits
			if len(hits) == 0 || hits[len(hits)-1] != m.hit {
				candidates[i].Hits = append(hits, m.hit)
			}
		}
	}
	reports[0].Candidates = candidates
	return nil
}
