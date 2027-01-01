package handler

import (
	"context"
	"encoding/hex"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"golang.org/x/sync/singleflight"
)

func (h *Handler) checkReviewEntry(ctx context.Context, prev, issue db.Issue) {
	if issue.ProjectID.Valid && prev.Status != issue.Status && issue.Status == issuestatus.InReview {
		h.checkReviewBoundaries(ctx, db.ListBoundaryPRsParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID})
	}
}

func (h *Handler) checkReviewSnapshot(ctx context.Context, ws, pr pgtype.UUID) {
	h.checkReviewBoundaries(ctx, db.ListBoundaryPRsParams{WorkspaceID: ws, Pr: pr})
}

var boundaryFlight singleflight.Group

// Both hooks run after the originating write commits. Missing inputs are
// derived on read, never saved as a passing check or a workflow failure.
func (h *Handler) checkReviewBoundaries(ctx context.Context, params db.ListBoundaryPRsParams) {
	h.intentDelivery(ctx, params)
	params.ReviewOnly = true
	prs, err := h.Queries.ListBoundaryPRs(ctx, params)
	if err != nil {
		slog.WarnContext(ctx, "load review comparisons", "err", err)
		return
	}
	if len(prs) > 0 && params.IssueID.Valid {
		defer h.publishIssuePullRequestsChanged(params.WorkspaceID.String(), params.IssueID)
	}
	legacy := legacyBoundaryModels{}
	var selectedFor pgtype.UUID
	var row db.BoundaryWikiRevisionsRow
	for _, pr := range prs {
		if !validComparisonSHA(pr.HeadSha) || !validComparisonSHA(pr.BaseSha) || pr.InstallationID != 0 && !pr.Connected {
			continue
		}
		issue := db.Issue{WorkspaceID: params.WorkspaceID, ProjectID: pr.ProjectID, ID: pr.IssueID, CreatedAt: pr.CreatedAt}
		if selectedFor != issue.ID {
			row, err = boundaryRevision(ctx, h.Queries, issue, "")
			if err != nil {
				continue
			}
			selectedFor = issue.ID
		}
		model := row.ProjectBaselineRevision.ID
		repo := boundaryRepository(pr.InstanceUrl, pr.RepoOwner, pr.RepoName)
		if !model.Valid || pr.CheckID.Valid && pr.C4RevisionID == model && legacy.matches(ctx, row, pr.C4RevisionID, savedBoundaryScope(pr.BoundaryScope), repo) {
			continue
		}
		req := boundaryRequest{PR: pr.ID, Head: pr.HeadSha, Base: pr.BaseSha, kind: pr.Kind, repository: repo}
		_, err, _ = boundaryFlight.Do(boundaryKey(issue, req, model), func() (any, error) {
			// A disconnect by the first caller must not cancel a shared comparison.
			flightCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer cancel()
			if err := requireEngineering(flightCtx, h.Queries, issue.WorkspaceID, issue.ProjectID); err != nil {
				return nil, err
			}
			patch, err := reviewPatchText(flightCtx, pr)
			if err != nil || patch == "" {
				return nil, err
			}
			req.Patch = patch
			return h.runBoundaryCheck(flightCtx, nil, issue, row, req)
		})
		if err != nil {
			slog.WarnContext(ctx, "review boundary check unavailable", "issue_id", issue.ID, "pr_id", pr.ID, "err", err)
		}
	}
}

func validComparisonSHA(sha string) bool {
	_, err := hex.DecodeString(sha)
	return err == nil && len(sha) == 40
}

// Compare immutable commits, never the tip of a mutable PR URL. A local
// mirror can supply a public diff. Private inputs require the workspace's
// installation or a worktree submission from an authorized principal.
func reviewPatchText(ctx context.Context, pr db.ListBoundaryPRsRow) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	endpoint := fmt.Sprintf("%s/repos/%s/%s/compare/%s...%s", strings.TrimRight(githubAPIBase, "/"), url.PathEscape(pr.RepoOwner), url.PathEscape(pr.RepoName), pr.BaseSha, pr.HeadSha)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", err
	}
	if pr.Connected {
		jwt, err := signGitHubAppJWT(time.Now())
		if err != nil || jwt == "" {
			return "", err
		}
		token, err := requestRepositoryInstallationToken(ctx, jwt, pr.InstallationID, pr.RepoOwner, pr.RepoName, map[string]string{"contents": "read"})
		if err != nil {
			return "", err
		}
		defer revokeGitHubInstallationToken(http.DefaultClient, token)
		setGitHubAPIHeaders(req, token)
	}
	req.Header.Set("Accept", "application/vnd.github.diff")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("GitHub comparison status %d", res.StatusCode)
	}
	const limit = 4 << 20
	raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || len(raw) > limit {
		return "", fmt.Errorf("incomplete PR diff")
	}
	return string(raw), nil
}
