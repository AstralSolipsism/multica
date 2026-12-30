package handler

import (
	"context"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// applyIssueWorkflow resolves assignment before the write. Its release check
// belongs inside the write transaction so the patch stays pinned through commit.
type issueWorkflowWrite struct {
	hidden  projectaccess.Hidden
	assign  bool
	moveTo  *pgtype.UUID // nil keeps the project from the locked row
	warning *releaseDecision
}

func (flow *issueWorkflowWrite) lock(ctx context.Context, q *db.Queries, ws, id pgtype.UUID, status string) (db.Issue, error) {
	check, err := releaseStatus(ctx, q, ws, status)
	if err != nil {
		return db.Issue{}, err
	}
	if !check {
		return q.LockIssueForDescriptionUpdate(ctx, db.LockIssueForDescriptionUpdateParams{ID: id, WorkspaceID: ws})
	}
	lock := db.LockReleaseProjectsParams{WorkspaceID: ws, ID: id}
	if flow.moveTo != nil {
		lock.TargetProjectID = *flow.moveTo
	}
	issue, err := lockReleaseIssue(ctx, q, lock)
	if err != nil || issue.Status == status {
		return issue, err
	}
	return issue, flow.check(ctx, q, issue, status)
}

func (flow *issueWorkflowWrite) check(ctx context.Context, q *db.Queries, issue db.Issue, status string) error {
	target := releaseTarget{Status: status}
	if flow.moveTo != nil && *flow.moveTo != issue.ProjectID {
		// The locked source can have changed since the request loaded it.
		if !flow.hidden.CanSeeProject(issue.ProjectID) {
			return pgx.ErrNoRows
		}
		target.bindingProject = issue.ProjectID
		issue.ProjectID = *flow.moveTo
	}
	if !issue.ProjectID.Valid {
		return nil
	}
	if !flow.hidden.CanSeeProject(issue.ProjectID) {
		return pgx.ErrNoRows
	}
	d, err := evaluateRelease(ctx, q, issue, flow.hidden, target)
	if err != nil {
		return err
	}
	if !d.Allowed {
		return d
	}
	if d.Mode == "warn" && len(d.Missing) > 0 {
		flow.warning = d
	}
	_, err = d.record(ctx, q)
	return err
}

// Roll back before recording a rejection outside the locked transaction.
func (h *Handler) allowPRAutoComplete(ctx context.Context, tx pgx.Tx, issue db.Issue, target string) bool {
	if !issue.ProjectID.Valid {
		return true
	}
	var flow issueWorkflowWrite
	current, err := flow.lock(ctx, h.Queries.WithTx(tx), issue.WorkspaceID, issue.ID, target)
	if err != nil {
		tx.Rollback(ctx)
		if h.rejectedRelease(ctx, err) == nil {
			slog.Warn("pr auto-complete: release check failed", "err", err)
		}
		return false
	}
	return current.Status == issue.Status && current.ProjectID == issue.ProjectID
}
