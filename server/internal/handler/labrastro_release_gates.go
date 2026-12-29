package handler

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/engineering/releasegate"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) RegisterLabrastroReleaseGateRoutes(r chi.Router) {
	r.Get("/api/projects/{id}/engineering/release-policy", h.releasePolicy)
	r.Patch("/api/projects/{id}/engineering/release-policy", h.releasePolicy)
	r.Get("/api/issues/{id}/release-check", h.releaseCheck)
	r.Post("/api/issues/{id}/release-check", h.releaseCheck)
	r.Post("/api/issues/pull-requests/release-check", h.managedMerge)
}

func (h *Handler) releasePolicy(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	s, ok := h.engineeringState(w, r, r.Method == http.MethodPatch)
	if !ok {
		return
	}
	if s.tx != nil {
		defer s.tx.Rollback(ctx)
	}
	if err := s.wikiRequireEnabled(); err != nil {
		writeEngineeringError(w, err)
		return
	}
	p, err := s.q.GetReleasePolicy(ctx, db.GetReleasePolicyParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	if s.tx != nil {
		actor, err := engineeringActor(r)
		if err != nil || actor.kind == "agent" || !s.isDecider() {
			writeEngineeringError(w, baselineError(403, "engineering_not_decider"))
			return
		}
		// Decode the partial update over the locked current policy.
		if !decodeEngineering(w, r, &p) {
			return
		}
		if !slices.Contains([]string{"off", "observe", "warn", "enforce"}, p.ReleaseGateMode) {
			writeEngineeringError(w, baselineError(422, "invalid_release_gate_mode"))
			return
		}
		err = s.q.SetReleasePolicy(ctx, db.SetReleasePolicyParams{
			WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, ReleaseGateMode: p.ReleaseGateMode,
			RequireReview: p.RequireReview, RequireQa: p.RequireQa, RequireTests: p.RequireTests, RequireBoundary: p.RequireBoundary, RequireDecisions: p.RequireDecisions,
		})
		if err == nil {
			err = s.tx.Commit(ctx)
		}
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	writeJSON(w, 200, p)
}

type releaseTarget struct {
	bindingProject pgtype.UUID
	url            string
	Status         string      `json:"target_status"`
	PR             pgtype.UUID `json:"pull_request_id"`
	Head           string      `json:"expected_head_sha"`
	Base           string      `json:"expected_base_sha"`
}

func releaseStatus(ctx context.Context, q *db.Queries, ws pgtype.UUID, status string) (bool, error) {
	switch status {
	case "qa", "summarizing", issuestatus.Done:
		return true, nil
	case "":
		return false, nil
	}
	category, err := issuestatus.CategoryWithError(ctx, q, ws, status)
	return category == issuestatus.CategoryDone, err
}

type releaseDecision struct {
	releasegate.Result
	Code    string `json:"code,omitempty"`
	Message string `json:"error,omitempty"`
	audit   db.RecordReleaseAuditParams
}

func (d *releaseDecision) Error() string { return d.Message }

func (d *releaseDecision) record(ctx context.Context, q *db.Queries) (pgtype.UUID, error) {
	if d.Mode == "off" {
		return pgtype.UUID{}, nil
	}
	items, err := json.Marshal(d.AuditMissing())
	if err != nil {
		return pgtype.UUID{}, err
	}
	d.audit.MissingItems = items
	if len(d.Patches) > 0 {
		d.audit.TestEvidence, err = json.Marshal(d.Patches)
		if err != nil {
			return pgtype.UUID{}, err
		}
	}
	return q.RecordReleaseAudit(ctx, d.audit)
}

func (d *releaseDecision) respond(w http.ResponseWriter) {
	if !d.Allowed {
		writeJSON(w, http.StatusConflict, d)
		return
	}
	writeJSON(w, http.StatusOK, d)
}

// Use the same binding selection, evidence revisions, reviewer roster and
// Wiki model as the issue timeline and matrix. No client supplies a verdict.
func evaluateRelease(ctx context.Context, q *db.Queries, issue db.Issue, hidden projectaccess.Hidden, target releaseTarget) (*releaseDecision, error) {
	ws, id := issue.WorkspaceID, issue.ID
	p, err := q.GetReleasePolicy(ctx, db.GetReleasePolicyParams{WorkspaceID: ws, ProjectID: issue.ProjectID})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && p.ReleaseGateMode == "off" {
		return &releaseDecision{Result: releasegate.Policy{ReleaseGateMode: "off"}.Evaluate(releasegate.Input{})}, nil
	}
	if err != nil {
		return nil, err
	}
	if err = q.LockReleasePatches(ctx, db.LockReleasePatchesParams{WorkspaceID: ws, IssueID: id}); err != nil {
		return nil, err
	}
	patches, err := q.ListReviewPatches(ctx, db.ListReviewPatchesParams{WorkspaceID: ws, IssueIds: []pgtype.UUID{id}, ProjectIds: []pgtype.UUID{issue.ProjectID}})
	if err != nil {
		return nil, err
	}
	if target.PR.Valid {
		patches = slices.DeleteFunc(patches, func(row db.ListReviewPatchesRow) bool { return row.ID != target.PR })
	}
	// During a move the locked source owns both the contract and its model
	// pins. The destination still supplies policy, workflow and boundary checks.
	if !target.bindingProject.Valid {
		target.bindingProject = issue.ProjectID
	}
	timeline, err := loadReviewTimeline(ctx, q, issue, hidden, patches, reviewTimelineOptions{forRelease: true, bindingProject: target.bindingProject})
	if err != nil {
		return nil, err
	}
	in := releasegate.Input{Target: target.Status, IncompleteContract: timeline.contract.Incomplete, Expected: releasegate.Patch{Head: target.Head, Base: target.Base}}
	if target.PR.Valid || target.Status == "merge" {
		in.PR = target.PR.String()
		in.Target = "merge"
	}
	if in.Target != "qa" && p.RequireDecisions {
		in.OpenQuestion, err = q.HasUnresolvedReleaseQuestion(ctx, db.HasUnresolvedReleaseQuestionParams{WorkspaceID: ws, IssueID: id})
		if err != nil {
			return nil, err
		}
	}
	// The model depends on an applicable contract. QA entry never needs
	// architecture evidence, and a missing contract is already a blocker.
	var t traceIssue
	if in.Target != "qa" && !in.IncompleteContract {
		t.contract = timeline.contract
		t.active = true
		if p.RequireBoundary || len(t.contract.Clauses) > 0 {
			t.issue = issue
			t.bindingProject = target.bindingProject
		}
	}
	s := engineeringState{q: q, project: db.Project{WorkspaceID: ws, ID: issue.ProjectID}}
	if err = s.loadTracePatches(ctx, map[pgtype.UUID]*traceIssue{id: &t}, map[pgtype.UUID][]db.ListReviewPatchesRow{id: patches}); err != nil {
		return nil, err
	}
	in.Patches = t.patches
	in.BoundaryGaps = timeline.boundaryGaps
	in.RestrictedRechecks = timeline.privateRecheckPRs
	for i, row := range patches {
		if row.StaleComparison && in.Patches[i].Boundary == "" {
			in.Patches[i].Boundary = "stale_patch"
		}
	}
	for _, v := range timeline.Items {
		in.Verdicts = append(in.Verdicts, v.decision())
	}
	result := releasegate.Policy(p).Evaluate(in)
	audit := db.RecordReleaseAuditParams{WorkspaceID: ws, ProjectID: issue.ProjectID, IssueID: id, Operation: in.Target,
		ReleaseGateMode: result.Mode, Allowed: result.Allowed, PullRequestID: target.PR, HeadSha: target.Head, BaseSha: target.Base}
	if len(patches) == 1 && (in.Target != "merge" || target.PR.Valid) {
		audit.PullRequestID = patches[0].ID
		if audit.HeadSha == "" {
			audit.HeadSha = patches[0].HeadSha
		}
		if audit.BaseSha == "" {
			audit.BaseSha = patches[0].BaseSha
		}
	}
	d := &releaseDecision{Result: result, audit: audit}
	if !d.Allowed {
		d.Code = "release_gate_blocked"
		reasons := make([]string, len(d.Missing))
		for i, item := range d.Missing {
			reasons[i] = item.Detail + " " + item.Recovery
		}
		d.Message = strings.Join(reasons, "\n")
	}
	return d, nil
}

func lockReleaseIssue(ctx context.Context, q *db.Queries, lock db.LockReleaseProjectsParams) (db.Issue, error) {
	if _, err := q.LockIssueBaselineBindingWorkspace(ctx, lock.WorkspaceID); err != nil {
		return db.Issue{}, err
	}
	if err := q.LockReleaseProjects(ctx, lock); err != nil {
		return db.Issue{}, err
	}
	return q.LockIssueForDescriptionUpdate(ctx, db.LockIssueForDescriptionUpdateParams{WorkspaceID: lock.WorkspaceID, ID: lock.ID})
}

func (h *Handler) releaseCheck(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUserWithDescription(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	ctx := r.Context()
	var target releaseTarget
	if r.Method == http.MethodPost {
		if !decodeEngineering(w, r, &target) {
			return
		}
	} else {
		v := r.URL.Query()
		if v.Has("pull_request_id") {
			target.PR, ok = parseUUIDOrBadRequest(w, v.Get("pull_request_id"), "pull_request_id")
			if !ok {
				return
			}
		}
		target.Status, target.Head, target.Base = v.Get("target_status"), v.Get("expected_head_sha"), v.Get("expected_base_sha")
	}
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	issue, err = lockReleaseIssue(ctx, q, db.LockReleaseProjectsParams{WorkspaceID: issue.WorkspaceID, ID: issue.ID})
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	hidden, err := issueBaselineHiddenProjects(ctx, r, q, issue.WorkspaceID)
	if err != nil || !hidden.CanSeeProject(issue.ProjectID) {
		writeEngineeringError(w, pgx.ErrNoRows)
		return
	}
	if r.Method == http.MethodGet && r.URL.Query().Get("history") == "true" {
		rows, err := q.ListReleaseAudits(ctx, db.ListReleaseAuditsParams{WorkspaceID: issue.WorkspaceID, ProjectID: issue.ProjectID, IssueID: issue.ID})
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		type historyEntry struct {
			db.ListReleaseAuditsRow
			Missing json.RawMessage          `json:"missing_items"`
			Patches []releasegate.TestReport `json:"patches,omitempty"`
		}
		entries := make([]historyEntry, len(rows))
		for i, row := range rows {
			entry := historyEntry{ListReleaseAuditsRow: row, Missing: row.MissingItems}
			if len(row.Patches) > 0 {
				if err := json.Unmarshal(row.Patches, &entry.Patches); err != nil {
					writeEngineeringError(w, err)
					return
				}
				// An attestation covers the entire comparison, including targets
				// that may have been unbound since this decision.
				entry.Patches = slices.DeleteFunc(entry.Patches, func(report releasegate.TestReport) bool {
					return slices.ContainsFunc(report.Targets, func(c clauses.TestClause) bool {
						return !hidden.CanSeeProject(parseUUID(c.Project))
					})
				})
			}
			entries[i] = entry
		}
		writeJSON(w, 200, entries)
		return
	}
	if target.PR.Valid {
		if target.Status != "" || target.Head == "" {
			writeEngineeringError(w, baselineError(422, "release_patch_required"))
			return
		}
	} else {
		if target.Status == "" {
			target.Status = issuestatus.Done
		}
		valid, err := releaseStatus(ctx, q, issue.WorkspaceID, target.Status)
		if !valid || err != nil || target.Head != "" || target.Base != "" {
			writeEngineeringError(w, baselineError(422, "invalid_release_target"))
			return
		}
	}
	d, err := evaluateRelease(ctx, q, issue, hidden, target)
	if err == nil && r.Method == http.MethodPost {
		d.audit.Operation = "check_" + d.audit.Operation
		_, err = d.record(ctx, q)
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	d.respond(w)
}

// A rejected write rolls its transaction back, including label and property
// edits. Preserve its decision separately, only while its owners still exist.
func (h *Handler) rejectedRelease(ctx context.Context, err error) *releaseDecision {
	var d *releaseDecision
	if !errors.As(err, &d) {
		return nil
	}
	if _, auditErr := d.record(ctx, h.Queries); auditErr != nil {
		slog.Warn("release rejection audit failed", "error", auditErr)
	}
	return d
}
