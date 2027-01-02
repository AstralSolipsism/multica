package handler

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/followup"
	"github.com/multica-ai/multica/server/internal/fieldlimit"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) RegisterLabrastroImpactApplyRoutes(r chi.Router) {
	r.Post("/api/projects/{id}/baseline/impact-apply", h.applyImpact)
}

type impactPlan struct {
	DecisionInput pgtype.UUID       `json:"decision_input_id"`
	Source        string            `json:"source_revision_id"`
	Basis         string            `json:"basis_revision_id"`
	Actions       []followup.Action `json:"actions"`
}

type impactTarget struct {
	Key        string `json:"idempotency_key,omitempty"`
	Kind       string `json:"action_kind,omitempty"`
	IssueID    string `json:"target_issue_id,omitempty"`
	Identifier string `json:"identifier,omitempty"`
}

type impactReceipt struct {
	impactTarget
	ExecutedBy      pgtype.UUID `json:"executed_by"`
	ExecutedByType  string      `json:"executed_by_type,omitempty"`
	ExecutionTaskID pgtype.UUID `json:"execution_task_id"`
	version         pgtype.UUID
	Status          string `json:"status"`
	CommentID       string `json:"comment_id,omitempty"`
	Replayed        bool   `json:"replayed"`
}

type skippedImpact struct {
	Index    int    `json:"action_index"`
	Status   string `json:"status"`
	Reason   string `json:"reason,omitempty"`
	Recovery string `json:"recovery_action,omitempty"`
	impactTarget
}

type impactResult struct {
	Approvals      []approvalReceipt `json:"approvals,omitempty"`
	Results        []impactReceipt   `json:"results"`
	SkippedActions []skippedImpact   `json:"skipped_actions"`
	Skipped        int               `json:"skipped"`
	NoThread       int               `json:"no_thread"`
}

func (s *engineeringState) impactTarget(key, kind string, id pgtype.UUID, number int32) impactTarget {
	return impactTarget{Key: key, Kind: kind, IssueID: id.String(), Identifier: fmt.Sprintf("%s-%d", s.issuePrefix, number)}
}

// A hidden receipt still consumes its key, even if the issue has since moved.
func (s *engineeringState) recordedImpacts(ctx context.Context, hidden projectaccess.Hidden, keys []string) (map[string]impactReceipt, error) {
	recorded := make(map[string]impactReceipt)
	if len(keys) == 0 {
		return recorded, nil
	}
	rows, err := s.q.ListImpactActions(ctx, db.ListImpactActionsParams{WorkspaceID: s.project.WorkspaceID, ProjectID: s.project.ID, Keys: keys})
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		var receipt impactReceipt
		if hidden.CanSeeProject(row.TargetProjectID) && hidden.CanSeeProject(row.CurrentProjectID) {
			receipt = impactReceipt{
				impactTarget: s.impactTarget(row.IdempotencyKey, row.ActionKind, row.TargetIssueID, row.Number),
				version:      row.ClauseVersionID,
				ExecutedBy:   row.ExecutedBy, ExecutedByType: row.ExecutedByType.String, ExecutionTaskID: row.ExecutionTaskID,
				Status: "applied", CommentID: uuidToString(row.CommentID),
			}
		}
		recorded[row.IdempotencyKey] = receipt
	}
	return recorded, nil
}

func (h *Handler) applyImpact(w http.ResponseWriter, r *http.Request) {
	if !h.allowCheckinWrite(w, r) {
		return
	}
	var plan impactPlan
	if !decodeEngineering(w, r, &plan) {
		return
	}
	source, ok := parseUUIDOrBadRequest(w, plan.Source, "source_revision_id")
	if !ok {
		return
	}
	basis, ok := parseUUIDOrBadRequest(w, plan.Basis, "basis_revision_id")
	if !ok {
		return
	}
	actor, err := engineeringActor(r)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	// The same project write lock serializes approvals, teardown and competing
	// retries. Read the ledger under that lock, before re-evaluating bindings:
	// a successful rebind is no longer a candidate on the next preview.
	ctx := r.Context()
	for attempt := 0; ; attempt++ {
		s, ok := h.engineeringState(w, r, true)
		if !ok {
			return
		}
		if err = s.wikiRequireEnabled(); err != nil {
			s.fail(w, r, err)
			return
		}
		hidden, err := s.traceAccess(r)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		if err = h.checkWikiExecution(r, s, actor, plan.DecisionInput); err != nil {
			s.fail(w, r, err)
			return
		}
		result, publish, err := h.executeImpact(r, s, hidden, actor, source, basis, plan.Actions)
		if err == nil {
			err = s.tx.Commit(ctx)
		} else {
			s.tx.Rollback(ctx)
			if attempt == 0 && h.IssueService.HealIssueCounterAfterCollision(ctx, s.project.WorkspaceID, err) {
				continue
			}
		}
		if err != nil {
			if errors.Is(err, service.ErrProjectArchived) {
				writeProjectArchived(w)
				return
			}
			if errors.Is(err, service.ErrActiveDuplicate) {
				err = baselineError(409, "duplicate_issue_title")
			}
			if !writeIfFieldTooLong(w, err) {
				writeEngineeringError(w, err)
			}
			return
		}
		for _, send := range publish {
			send()
		}
		writeJSON(w, http.StatusOK, result)
		return
	}
}

func (h *Handler) executeImpact(r *http.Request, s *engineeringState, hidden projectaccess.Hidden, actor baselineActor, source, basis pgtype.UUID, selected []followup.Action) (impactResult, []func(), error) {
	ctx := r.Context()
	ws, project := s.project.WorkspaceID, s.project.ID
	var out impactResult
	var publish []func()
	keys := make([]string, 0, len(selected))
	titles := map[string]string{}
	for _, a := range selected {
		if a.Key == "" {
			return out, nil, baselineError(400, "missing_idempotency_key")
		}
		if _, exists := titles[a.Key]; !exists {
			keys = append(keys, a.Key)
			titles[a.Key] = strings.TrimSpace(sanitizeNullBytes(a.Title))
		}
	}
	recorded, err := s.recordedImpacts(ctx, hidden, keys)
	if err != nil {
		return out, nil, err
	}
	var targets []pgtype.UUID
	for key, receipt := range recorded {
		delete(titles, key)
		if receipt.version.Valid {
			targets = append(targets, receipt.version)
		}
		receipt.Status, receipt.Replayed = "replayed", true
		recorded[key] = receipt
	}
	finish := func(noThread map[string]impactTarget) (impactResult, []func(), error) {
		result := impactOutcomes(selected, recorded, noThread)
		result.Approvals, err = s.pendingApprovals(r, s.tx, targets)
		return result, publish, err
	}
	if len(titles) == 0 {
		return finish(nil)
	}
	get := func(id pgtype.UUID) (db.ProjectBaselineRevision, error) {
		return s.q.LabrastroGetBaselineRevision(ctx, db.LabrastroGetBaselineRevisionParams{WorkspaceID: ws, ProjectID: project, ID: id})
	}
	before, err := get(basis)
	if err != nil {
		return out, nil, err
	}
	after, err := get(source)
	if err != nil {
		return out, nil, err
	}
	catalog, err := s.c4Catalog(ctx)
	if err != nil {
		return out, nil, err
	}
	i := wikiPageRef(catalog.pages, after.PageID.String())
	if i < 0 {
		return out, nil, pgx.ErrNoRows
	}
	p, err := h.compareImpact(ctx, s, hidden, catalog, catalog.pages[i], before, after, impactRequest{}, false)
	if err != nil {
		return out, nil, err
	}
	// Only the selection and gap titles come from the client. Resolve every
	// target again from the two saved revisions and current project access.
	noThread := map[string]impactTarget{}
	for _, a := range followup.Candidates(p.ImpactPreviewResult, p.scopes) {
		title, ok := titles[a.Key]
		if !ok {
			continue
		}
		a.Title = title
		v := p.versions[a.ClauseID]
		if v.pending {
			targets = append(targets, v.target)
		}
		record := db.RecordImpactActionParams{
			WorkspaceID: ws, ProjectID: project, SourceRevisionID: parseUUID(p.scopes[a.ClauseID].SourceRevisionID),
			ClauseID: parseUUID(a.ClauseID), ActionKind: a.Kind, IdempotencyKey: a.Key,
			ExecutedByType: pgtype.Text{String: actor.kind, Valid: true}, ExecutedBy: actor.id, ExecutionTaskID: actor.task,
		}
		note := fmt.Sprintf("%s · v%d → v%d", engineering.AnnotationTicketText(p.Page+"#"+a.Ref), p.From, p.To)
		var issue db.Issue
		var send func()
		if a.Kind == followup.Create {
			issue, send, err = h.createImpactGap(ctx, s, actor, a, v, note, p)
		} else {
			issue, record.CommentID, send, err = h.applyBoundImpact(r, s, hidden, actor, a, v, note)
			if errors.Is(err, errImpactNoThread) {
				noThread[a.Key] = s.impactTarget(a.Key, a.Kind, issue.ID, issue.Number)
				continue
			}
			if err == nil && send == nil {
				continue // The binding or issue changed while we were waiting for its lock.
			}
		}
		if err != nil {
			return out, nil, err
		}
		record.TargetIssueID, record.TargetProjectID = issue.ID, issue.ProjectID
		if err = s.q.RecordImpactAction(ctx, record); err != nil {
			return out, nil, err
		}
		publish = append(publish, send)
		recorded[a.Key] = impactReceipt{
			impactTarget: s.impactTarget(a.Key, a.Kind, issue.ID, issue.Number),
			Status:       "applied", CommentID: uuidToString(record.CommentID),
			ExecutedBy: actor.id, ExecutedByType: actor.kind, ExecutionTaskID: actor.task,
		}
	}
	return finish(noThread)
}

// Keep results success-only for existing clients. The input position identifies
// a stale selection without echoing any previously visible issue details.
func impactOutcomes(selected []followup.Action, recorded map[string]impactReceipt, noThread map[string]impactTarget) impactResult {
	out := impactResult{Results: []impactReceipt{}, SkippedActions: []skippedImpact{}}
	for i, a := range selected {
		if receipt := recorded[a.Key]; receipt.Key != "" {
			out.Results = append(out.Results, receipt)
			receipt.Status, receipt.Replayed = "replayed", true
			recorded[a.Key] = receipt
			continue
		}
		skip := skippedImpact{Index: i, Status: "inapplicable"}
		if target, ok := noThread[a.Key]; ok {
			skip.impactTarget = target
			skip.Status, skip.Reason, skip.Recovery = "undelivered", "no_thread", "open_or_reopen_discussion_then_retry"
			out.NoThread++
		}
		out.SkippedActions = append(out.SkippedActions, skip)
	}
	out.Skipped = len(out.SkippedActions)
	return out
}

func (h *Handler) createImpactGap(ctx context.Context, s *engineeringState, actor baselineActor, a followup.Action, v impactVersions, note string, p *impactComparison) (db.Issue, func(), error) {
	ws, project := s.project.WorkspaceID, s.project.ID
	if a.Title == "" {
		a.Title = fmt.Sprintf("%s · %s → v%d", a.Ref, a.Component, p.To)
	}
	link := url.Values{"tab": {"wiki"}, "page": {p.Page}, "section": {a.Ref}, "history": {"1"}, "rev": {fmt.Sprint(p.To)}}
	desc := fmt.Sprintf("[%s](/%s/projects/%s?%s)\n\n%s", note, url.PathEscape(s.workspaceSlug), project.String(), link.Encode(), engineering.AnnotationTicketText(a.Component))
	for _, item := range p.Implementations {
		if item.PageSlug+"#"+item.FQN == a.Component {
			desc += "\n\n" + engineering.AnnotationTicketText(strings.Join(item.Paths, ", "))
			break
		}
	}
	issue, send, err := h.IssueService.InsertBaselineGap(ctx, s.tx, service.IssueCreateParams{WorkspaceID: ws, ProjectID: project, Title: a.Title, Description: pgtype.Text{Valid: true, String: desc}, Priority: "none", CreatorType: actor.kind, CreatorID: actor.id})
	if err != nil {
		return db.Issue{}, nil, err
	}
	_, err = s.q.UpsertIssueBaselineClauseBinding(ctx, db.UpsertIssueBaselineClauseBindingParams{
		ExecutedByType: pgtype.Text{String: actor.kind, Valid: true}, ExecutedBy: actor.id, ExecutionTaskID: actor.task,
		WorkspaceID: ws, IssueID: issue.ID, IssueProjectID: project, TargetProjectID: project, ClauseID: parseUUID(a.ClauseID),
		RelationKind: "changes", BasisClauseVersionID: v.basis, TargetClauseVersionID: v.target,
	})
	return issue, send, err
}

var errImpactNoThread = errors.New("no open discussion for impact reminder")

func (h *Handler) applyBoundImpact(r *http.Request, s *engineeringState, hidden projectaccess.Hidden, actor baselineActor, a followup.Action, v impactVersions, note string) (db.Issue, pgtype.UUID, func(), error) {
	ctx := r.Context()
	ws, project := s.project.WorkspaceID, s.project.ID
	var none pgtype.UUID
	issue, err := s.q.LockIssueForDescriptionUpdate(ctx, db.LockIssueForDescriptionUpdateParams{WorkspaceID: ws, ID: parseUUID(a.IssueID)})
	if errors.Is(err, pgx.ErrNoRows) {
		return issue, none, nil, nil
	}
	if err != nil {
		return issue, none, nil, err
	}
	category, err := issuestatus.CategoryWithError(ctx, s.q, ws, issue.Status)
	if err != nil {
		return issue, none, nil, err
	}
	expected := issuestatus.CategoryStarted
	if a.Kind == followup.Rebind {
		expected = issuestatus.CategoryUnstarted
	}
	if !hidden.CanSeeProject(issue.ProjectID) || category != expected {
		return issue, none, nil, nil
	}
	b, err := s.q.LockImpactBinding(ctx, db.LockImpactBindingParams{
		WorkspaceID: ws, IssueID: issue.ID, IssueProjectID: issue.ProjectID, TargetProjectID: project, ClauseID: parseUUID(a.ClauseID),
		ID: parseUUID(a.BindingID), TargetClauseVersionID: parseUUID(a.PreviousTarget),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return issue, none, nil, nil
	}
	if err != nil {
		return issue, none, nil, err
	}
	// A comment or description is visible to everyone in the issue project,
	// even after revocation. Keep cross-project details in the gated binding.
	if issue.ProjectID != project {
		note = "Review the updated contract in this issue’s baseline references."
	}
	if a.Kind == followup.Rebind {
		_, err = s.q.UpdateIssueBaselineClauseBinding(ctx, db.UpdateIssueBaselineClauseBindingParams{
			ExecutedByType: pgtype.Text{String: actor.kind, Valid: true}, ExecutedBy: actor.id, ExecutionTaskID: actor.task,
			WorkspaceID: ws, IssueID: issue.ID, ID: b.ID, IssueProjectID: b.IssueProjectID, TargetProjectID: project, ClauseID: b.ClauseID,
			RelationKind: b.RelationKind, BasisClauseVersionID: b.BasisClauseVersionID, TargetClauseVersionID: v.target,
		})
		if err != nil {
			return issue, none, nil, err
		}
		description := issue.Description.String
		if description != "" {
			description += "\n\n"
		}
		description += "Baseline · " + note
		if err = fieldlimit.CheckIssueDescription(description, issue.Description.String); err != nil {
			return issue, none, nil, err
		}
		updated, err := s.q.UpdateIssue(ctx, descriptionOnlyParams(issue, description, actor.task))
		if err != nil {
			return issue, none, nil, err
		}
		if err = recordIssueDescriptionRevision(ctx, s.q, issue, updated); err != nil {
			return issue, none, nil, err
		}
		return issue, none, func() {
			h.intentIssueChanged(ctx, issue)
			h.publishIssueDescriptionUpdated(ctx, issue, updated, actor.kind, actor.id.String(), nil)
			if client := h.issueCollab(ctx); client != nil {
				h.syncIssueDescriptionCollab(r, client, issue, updated, actor.kind, actor.id.String())
			}
		}, nil
	}
	parent, err := s.q.ImpactDiscussion(ctx, db.ImpactDiscussionParams{WorkspaceID: ws, IssueID: issue.ID, ClauseID: b.ClauseID})
	if errors.Is(err, pgx.ErrNoRows) {
		return issue, none, nil, errImpactNoThread
	}
	if err != nil {
		return issue, none, nil, err
	}
	created, err := s.q.CreateComment(ctx, db.CreateCommentParams{WorkspaceID: ws, IssueID: issue.ID, AuthorType: actor.kind, AuthorID: actor.id, SourceTaskID: actor.task, ParentID: parent, Content: "Baseline changed · " + note, Type: "comment"})
	if err != nil {
		return issue, none, nil, err
	}
	return issue, created.ID, func() {
		resp := commentToResponse(created.Comment(), nil, nil)
		resp.IssueRevision = created.IssueRevision
		h.publishCreatedComment(issue, created, resp, actor.kind, actor.id.String())
	}, nil
}
