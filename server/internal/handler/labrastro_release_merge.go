package handler

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/releasegate"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// A PR can deliver several issues. Resolve them on the server, never from a
// caller-selected issue or the PR number alone.
func (h *Handler) managedMerge(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	actor, err := engineeringActor(r)
	if err != nil || !actor.task.Valid {
		writeEngineeringError(w, baselineError(403, "task_required"))
		return
	}
	ws, ok := parseUUIDOrBadRequest(w, h.resolveWorkspaceID(r), "workspace_id")
	if !ok {
		return
	}
	var req struct {
		URL string `json:"url"`
		releasegate.Patch
		Attempts []pgtype.UUID `json:"attempts"`
	}
	if !decodeEngineering(w, r, &req) {
		return
	}
	u, err := url.Parse(req.URL)
	if err != nil || u.Host == "" || req.Head == "" || req.Base == "" {
		writeEngineeringError(w, baselineError(422, "release_patch_required"))
		return
	}
	// A receipt may predate the local PR. Keep its identity without URL
	// credentials, query parameters or fragments.
	prURL := strings.ToLower(strings.TrimRight(u.Scheme+"://"+u.Host+u.EscapedPath(), "/"))
	q := h.Queries
	var tx pgx.Tx
	if len(req.Attempts) > 0 {
		tx, err = h.TxStarter.Begin(ctx)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		defer tx.Rollback(ctx)
		q = q.WithTx(tx)
		if err = q.LockReleaseAttempts(ctx, db.LockReleaseAttemptsParams{WorkspaceID: ws, Attempts: req.Attempts}); err != nil {
			writeEngineeringError(w, err)
			return
		}
	}
	// Look up the mirror after any concurrent webhook releases the issue.
	pr, err := q.FindGitHubPullRequestByURL(ctx, db.FindGitHubPullRequestByURLParams{WorkspaceID: ws, HtmlUrl: prURL})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		writeEngineeringError(w, err)
		return
	}
	if tx != nil {
		err = q.ConfirmManagedMerge(ctx, db.ConfirmManagedMergeParams{
			WorkspaceID: ws, PullRequestID: pr.ID, PullRequestUrl: prURL, HeadSha: req.Head, BaseSha: req.Base, Attempts: req.Attempts,
		})
		if err == nil {
			err = tx.Commit(ctx)
		}
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	ids, err := h.Queries.ListIssueIDsForPullRequest(ctx, pr.ID)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	hidden, err := issueBaselineHiddenProjects(ctx, r, h.Queries, ws)
	if err != nil {
		writeEngineeringError(w, err)
		return
	}
	var attempts []pgtype.UUID
	var warnings []releasegate.MissingItem
	target := releaseTarget{PR: pr.ID, url: prURL, Head: req.Head, Base: req.Base}
	checked := false
	check := func(id pgtype.UUID) bool {
		d, attempt, err := h.checkMerge(ctx, ws, id, target, hidden, false)
		if err != nil {
			writeEngineeringError(w, err)
			return false
		}
		if d == nil {
			return true
		}
		checked = true
		if !d.Allowed {
			d.respond(w)
			return false
		}
		if d.Mode == "warn" {
			warnings = append(warnings, d.Missing...)
		}
		if attempt.Valid {
			attempts = append(attempts, attempt)
		}
		return true
	}
	for _, id := range ids {
		if !check(id) {
			return
		}
	}
	// References to closed issues do not establish an active delivery.
	if !checked {
		task, err := h.Queries.GetAgentTask(ctx, actor.task)
		if err != nil {
			writeEngineeringError(w, err)
			return
		}
		if task.IssueID.Valid && !slices.Contains(ids, task.IssueID) && !check(task.IssueID) {
			return
		}
	}
	writeJSON(w, 200, map[string]any{"allowed": true, "attempts": attempts, "missing_items": warnings})
}

func (h *Handler) checkMerge(ctx context.Context, ws, id pgtype.UUID, target releaseTarget, hidden projectaccess.Hidden, external bool) (*releaseDecision, pgtype.UUID, error) {
	var empty pgtype.UUID
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return nil, empty, err
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	issue, err := lockReleaseIssue(ctx, q, db.LockReleaseProjectsParams{WorkspaceID: ws, ID: id})
	if err != nil {
		return nil, empty, err
	}
	terminal, err := issueBaselineBindingTerminal(ctx, q, ws, issue.Status)
	if err != nil || terminal {
		return nil, empty, err
	}
	if !hidden.CanSeeProject(issue.ProjectID) {
		return nil, empty, pgx.ErrNoRows
	}
	if external {
		seen, err := q.ReconcileObservedMerge(ctx, db.ReconcileObservedMergeParams{WorkspaceID: ws, IssueID: id, PullRequestID: target.PR, HeadSha: target.Head, BaseSha: target.Base})
		if err != nil {
			return nil, empty, err
		}
		if seen {
			return nil, empty, tx.Commit(ctx)
		}
	}
	target.Status = "merge"
	d, err := evaluateRelease(ctx, q, issue, hidden, target)
	if err != nil {
		return nil, empty, err
	}
	d.audit.Operation = "gh_preflight"
	if external {
		d.audit.Operation = "external_merge_unverified"
	} else if !target.PR.Valid {
		d.audit.PullRequestUrl = target.url
	}
	attempt, err := d.record(ctx, q)
	if err != nil {
		return nil, empty, err
	}
	return d, attempt, tx.Commit(ctx)
}

func (h *Handler) auditObservedMerge(ctx context.Context, ws, issue, pr pgtype.UUID, head, base string) {
	_, _, err := h.checkMerge(ctx, ws, issue, releaseTarget{PR: pr, Head: head, Base: base}, projectaccess.Hidden{}, true)
	if err != nil {
		slog.Warn("release: audit merged PR", "issue_id", issue, "error", err)
	}
}
