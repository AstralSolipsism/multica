package ghsnapshot

import (
	"context"
	"fmt"
	"net/http"
	"slices"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type restStatusError int

func (e restStatusError) Error() string {
	return fmt.Sprintf("github REST: unexpected status %d", e)
}

type reportQueries interface {
	EngineeringPRIssues(context.Context, db.EngineeringPRIssuesParams) ([]pgtype.UUID, error)
}

func fetchWithReports(q *db.Queries) func(context.Context, *Client, int64, string, string, int32) (*PRSnapshot, error) {
	return func(ctx context.Context, c *Client, installation int64, owner, repo string, number int32) (*PRSnapshot, error) {
		return fetchPRSnapshot(ctx, c, installation, owner, repo, number, q)
	}
}

type snapshotReports struct {
	client  *Client
	addr    address
	base    string
	pr      *restPullRequest
	sources map[string]reportSource
	routes  map[string][]string
	gap     string
}

func (c *Client) snapshotReports(ctx context.Context, q reportQueries, addr address, base string, pr *restPullRequest, runs []restCheckRun) (snapshotReports, error) {
	reports := snapshotReports{client: c, addr: addr, base: base, pr: pr}
	if q == nil || !slices.ContainsFunc(runs, func(run restCheckRun) bool { return run.App.Slug == actionsAppSlug }) {
		return reports, nil
	}
	ids, err := q.EngineeringPRIssues(ctx, db.EngineeringPRIssuesParams{InstallationID: addr.InstallationID, RepoOwner: addr.Owner, RepoName: addr.Repo, PrNumber: addr.Number})
	if err != nil || len(ids) == 0 {
		return reports, nil
	}
	reports.sources, err = c.reportSources(ctx, addr.InstallationID, base, *pr)
	if _, limited := err.(*RateLimitError); limited {
		return reports, err
	}
	if err == restStatusError(http.StatusForbidden) || err == restStatusError(http.StatusUnauthorized) {
		reports.gap = "contents_read_unavailable"
	} else if status, ok := err.(restStatusError); err != nil && (!ok || status >= http.StatusInternalServerError) {
		reports.gap = "report_unavailable"
	}
	reports.routes = make(map[string][]string, len(reports.sources))
	for name, source := range reports.sources {
		reports.routes[name] = source.Prefixes
	}
	return reports, nil
}

func (r *snapshotReports) attach(ctx context.Context, run restCheckRun, check *CheckContext) error {
	if run.App.Slug != actionsAppSlug {
		return nil
	}
	if source, ok := r.sources[run.Name]; ok {
		report, err := r.client.testReport(ctx, r.addr.InstallationID, r.base, r.addr.Number, *r.pr, run, source)
		if err != nil {
			return err
		}
		check.report = report
		if report != nil {
			report.Jobs = r.routes
		}
	} else if r.gap != "" {
		check.report = &clauses.TestRun{Reason: r.gap}
		if r.gap == "report_unavailable" {
			// Retry each check against its own previously frozen scope.
			check.report.CheckID = run.ID
		} else {
			// Store the installation-level permission gap once.
			r.gap = ""
		}
	}
	return nil
}

func (snap *PRSnapshot) updateComparison(pr, latest *restPullRequest) {
	if latest.Base.SHA != pr.Base.SHA || latest.Base.Ref != pr.Base.Ref || latest.Base.Repo.DefaultBranch != pr.Base.Repo.DefaultBranch || latest.MergeCommit != pr.MergeCommit {
		for i := range snap.Contexts {
			snap.Contexts[i].report = nil
		}
	}
	snap.BaseSHA, snap.UpdatedAt = latest.Base.SHA, latest.UpdatedAt
}
