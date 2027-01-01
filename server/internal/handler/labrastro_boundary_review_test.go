package handler

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/multica-ai/multica/server/internal/engineering/releasegate"
	"github.com/multica-ai/multica/server/internal/testutil"
)

const reviewBoundaryModel = "## [AR-1] Architecture\n```c4\nspecification { element system }\n" + `model {
	root = system 'Root' { metadata { path '.' clause 'BR-4' } }
	api = system 'API' { metadata { path 'api' clauses ['rules#BR-4', 'BR-7', 'rules#BR-7'] } }
	db = system 'Database' { metadata { path 'db' clause 'BR-4' } }
}` + "\n```\n"

func (f baselineWikiFixture) boundaryReport(issue string) boundaryResponse {
	f.t.Helper()
	var result boundaryResponse
	testutil.Call(f.t, testHandler.prBoundaryChecks, f.request("member", "GET", "/boundary-checks", nil, map[string]string{"id": issue})).Want(200).JSON(&result)
	return result
}

func TestReviewBoundaryScopeFollowsTarget(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("session", "Rules", "rules", nil, nil, "## [BR-4] Orders\nOne")
	f.create("session", "Architecture", "map", nil, nil, strings.Replace(reviewBoundaryModel, "path '.'",
		"boundaryRepositories 'github.com/acme/managed' boundaryRoots 'api'", 1))
	issue := dbfx.Issue(t, "Scope", testutil.Cols{"project_id": f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_pr_boundary_check WHERE issue_id=$1", issue)
	dbfx.Cleanup(t, "DELETE FROM project_engineering_release_audit WHERE issue_id=$1", issue)
	linkMergedGitHubPRForTest(t, issue, "outside")
	pr := githubPRIDForTest(t, "outside", 1)
	head, base := strings.Repeat("a", 40), strings.Repeat("b", 40)
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1,base_sha=$2,state='open',installation_id=0,changed_files=1 WHERE id=$3", head, base, pr)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "--- /dev/null\n+++ b/api/notes.md\n@@ -0,0 +1 @@\n+Orders\n")
	}))
	defer srv.Close()
	old := githubAPIBase
	githubAPIBase = srv.URL
	defer func() { githubAPIBase = old }()
	updateIssueForTest(t, issue, map[string]any{"status": "in_review"}).Want(200)
	first := f.boundaryReport(issue)
	if first.Status != "not_applicable" || first.Scope == nil || first.Scope.Reason != "repository_out_of_scope" || len(first.ChangedPaths) != 1 || len(first.Candidates) != 0 {
		t.Fatal(first)
	}
	body := map[string]any{"head_sha": head, "base_sha": base, "pull_request_id": pr,
		"changed_files": []any{map[string]any{"path": "api/notes.md", "imports": []any{}}}}
	post := func() *testutil.Response {
		return testutil.Call(t, testHandler.prBoundaryChecks, f.request("member", "POST", "/boundary-checks", body, map[string]string{"id": issue}))
	}
	var supplied boundaryResponse
	post().Want(200).JSON(&supplied)
	if supplied.Status != first.Status || supplied.Scope.Repository != first.Scope.Repository || supplied.InputSha256 == first.InputSha256 {
		t.Fatal(supplied)
	}
	// A pre-upgrade check can share the comparison, input digest and revision.
	dbfx.Exec(t, "UPDATE issue_pr_boundary_check SET boundary_scope=NULL,status='passed' WHERE id=$1", supplied.ID)
	testHandler.broadcastPRSnapshotApplied(t.Context(), parseUUID(pr))
	latest := f.boundaryReport(issue)
	if latest.ID == supplied.ID || latest.Status != "not_applicable" || latest.StalePatch {
		t.Fatal(latest)
	}
	f.setRelease("enforce")
	gate := func() releasegate.Result {
		var result releasegate.Result
		f.checkRelease(issue, map[string]any{"pull_request_id": pr, "expected_head_sha": head, "expected_base_sha": base}).JSON(&result)
		return result
	}
	if r := gate(); r.Allowed || len(r.Missing) != 3 || len(r.Patches) != 1 || r.Patches[0].CheckID != latest.ID.String() ||
		r.Patches[0].Boundary != latest.Status || r.Patches[0].BoundaryScope.Repository != "github.com/acme/outside" {
		t.Fatal(r)
	}
	dbfx.Exec(t, "UPDATE github_pull_request SET repo_name='managed' WHERE id=$1", pr)
	if v := f.boundaryReport(issue); !v.StalePatch || v.StaleModel {
		t.Fatal(v)
	}
	if r := gate(); len(r.Missing) != 4 || r.Missing[3].Code != "boundary_stale" {
		t.Fatal(r)
	}
	testHandler.broadcastPRSnapshotApplied(t.Context(), parseUUID(pr))
	if v := f.boundaryReport(issue); v.StalePatch || v.Status != "passed_with_unknowns" || v.UncoveredCount != 1 || len(v.Candidates) != 1 {
		t.Fatal(v)
	}
	body["repository"] = "github.com/acme/outside"
	post().Want(400)
	delete(body, "repository")
	var managed boundaryResponse
	post().Want(200).JSON(&managed)
	if managed.Status != "passed" || managed.Scope.Repository != "github.com/acme/managed" {
		t.Fatal(managed)
	}
}

func TestReviewBoundarySnapshotAndRetarget(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("session", "Rules", "rules", nil, nil, "## [BR-4] Orders\nOne\n## [BR-7] Refunds\nTwo")
	f.create("session", "Architecture", "map", nil, nil, reviewBoundaryModel)
	issue := dbfx.Issue(t, "Review", testutil.Cols{"project_id": f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_pr_boundary_check WHERE issue_id=$1", issue)
	dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE issue_id=$1", issue)
	bind := func(key string) {
		env := issueBaselineTestEnv{f: f}
		dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause WHERE project_id=$1 AND clause_key=$2", f.project, key).Scan(&env.clause)
		issueBaselineTestRequest(env, "member", "POST", issue, issueBaselineTestBody(env, "follows", "", "")).Want(200)
	}
	bind("BR-4")
	linkMergedGitHubPRForTest(t, issue, "review-boundary")
	pr := githubPRIDForTest(t, "review-boundary", 1)
	head, base := strings.Repeat("a", 40), strings.Repeat("b", 40)
	set := func(h, b string) {
		dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1,base_sha=$2,state='open',installation_id=0 WHERE id=$3", h, b, pr)
	}
	refresh := func() { testHandler.broadcastPRSnapshotApplied(t.Context(), parseUUID(pr)) }
	var requests atomic.Int32
	started, release := make(chan struct{}), make(chan struct{})
	deferRelease := sync.OnceFunc(func() { close(release) })
	modelStarted, modelRelease := make(chan struct{}), make(chan struct{})
	releaseModel := sync.OnceFunc(func() { close(modelRelease) })
	const patch = "--- /dev/null\n+++ b/go.mod\n@@ -0,0 +1 @@\n+module shop\n--- /dev/null\n+++ b/api/orders.go\n@@ -0,0 +1,2 @@\n+package api\n+import \"time\"\n"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("Accept") != "application/vnd.github.diff" {
			t.Error("missing diff media type")
		}
		switch r.URL.Path {
		case "/repos/acme/review-boundary/compare/" + base + "..." + head:
			io.WriteString(w, patch+"--- /dev/null\n+++ b/api/notes.md\n@@ -0,0 +1 @@\n+Orders\n")
		case "/repos/acme/review-boundary/compare/" + base + "..." + strings.Repeat("c", 40):
			close(started)
			<-release
			io.WriteString(w, patch)
		case "/repos/acme/review-boundary/compare/" + base + "..." + strings.Repeat("e", 40):
			io.WriteString(w, "--- /dev/null\n+++ b/db/notes.md\n@@ -0,0 +1 @@\n+Notes\n")
		case "/repos/acme/review-boundary/compare/" + base + "..." + strings.Repeat("f", 40):
			close(modelStarted)
			<-modelRelease
			io.WriteString(w, patch)
		default:
			io.WriteString(w, strings.Replace(patch, "time", "shop/db", 1))
		}
	}))
	defer srv.Close()
	defer deferRelease()
	defer releaseModel()
	old := githubAPIBase
	githubAPIBase = srv.URL
	defer func() { githubAPIBase = old }()
	set(head, base)
	refresh()
	if requests.Load() != 0 {
		t.Fatal("checked before review")
	}
	updateIssueForTest(t, issue, map[string]any{"status": "in_review"}).Want(200)
	first := f.boundaryReport(issue)
	if first.Status != "passed_with_unknowns" || first.UncoveredCount != 1 ||
		len(first.Candidates) != 1 || first.Candidates[0].Key != "BR-7" || len(first.Candidates[0].Hits) != 2 || first.Candidates[0].Hits[1].Path != "api/notes.md" || first.Candidates[0].Hits[0].Component != "api" || first.Candidates[0].Revision != 1 {
		t.Fatalf("%+v", first)
	}
	set(head, strings.Repeat("d", 40))
	if v := f.boundaryReport(issue); v.ID != first.ID || !v.StalePatch || v.StaleModel || len(v.Candidates) != 0 {
		t.Fatal("retargeting must hide the previous comparison's candidates", v)
	}
	set(head, base)
	var group sync.WaitGroup
	for range 3 {
		group.Go(refresh)
	}
	group.Wait()
	if requests.Load() != 1 || f.boundaryReport(issue).ID != first.ID {
		t.Fatal("duplicate review reran the check")
	}
	f.disable()
	set(strings.Repeat("e", 40), base)
	refresh()
	if requests.Load() != 1 {
		t.Fatal("disabled project fetched a new comparison")
	}
	f.enable()
	group.Go(refresh)
	group.Go(refresh)
	group.Wait()
	if v := f.boundaryReport(issue); len(v.Candidates) != 0 || requests.Load() != 2 {
		t.Fatal("changed scope or concurrent replay", v, requests.Load())
	}
	set(head, base)
	if f.boundaryReport(issue).ID != first.ID {
		t.Fatal("retargeting back lost the applicable result")
	}
	bind("BR-7")
	if len(f.boundaryReport(issue).Candidates) != 0 {
		t.Fatal("binding was not applied on read")
	}
	newHead := strings.Repeat("c", 40)
	set(newHead, base)
	done := make(chan struct{})
	go func() { defer close(done); refresh() }()
	select {
	case <-started:
	case <-done:
		t.Fatal("head did not trigger comparison")
	}
	set(newHead, strings.Repeat("d", 40))
	refresh()
	deferRelease()
	<-done
	if latest := f.boundaryReport(issue); latest.Status != "violated" || latest.HeadSha != newHead || latest.BaseSha == base || latest.StalePatch {
		t.Fatal(latest)
	}
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM issue_pr_boundary_check WHERE issue_id=$1", issue).Scan(&count)
	if count != 3 {
		t.Fatal("late result was published", count)
	}
	// Publish a worktree result for a newly effective model while the
	// automatic comparison for the previous model is still in flight.
	modelHead := strings.Repeat("f", 40)
	set(modelHead, base)
	done = make(chan struct{})
	go func() { defer close(done); refresh() }()
	select {
	case <-modelStarted:
	case <-done:
		t.Fatal("model comparison never started")
	}
	f.fullWrite("session", "map", 1, strings.Replace(reviewBoundaryModel, "api' clauses", "api/v2' clauses", 1))
	testutil.Call(t, testHandler.prBoundaryChecks, f.request("member", "POST", "/boundary-checks", map[string]any{
		"pull_request_id": pr, "head_sha": modelHead, "base_sha": base,
		"changed_files": []any{map[string]any{"path": "api/v2/item.md"}},
	}, map[string]string{"id": issue})).Want(200)
	releaseModel()
	<-done
	if v := f.boundaryReport(issue); v.StaleModel || v.C4RevisionNumber != 2 || len(v.ChangedPaths) != 1 || v.ChangedPaths[0] != "api/v2/item.md" {
		t.Fatal("late result superseded the current model", v)
	}
	set(modelHead, "")
	if v := f.boundaryReport(issue); !v.StalePatch || v.MissingBasis != "comparison" || v.RecoveryAction == "" {
		t.Fatal(v)
	}
}

func TestReviewBoundaryWorktreeRecovery(t *testing.T) {
	f := newBaselineWikiFixture(t)
	issue := dbfx.Issue(t, "Recovery", testutil.Cols{"project_id": f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_pr_boundary_check WHERE issue_id=$1", issue)
	linkMergedGitHubPRForTest(t, issue, "recover")
	pr := githubPRIDForTest(t, "recover", 1)
	head, base := strings.Repeat("f", 40), strings.Repeat("b", 40)
	set := func(id string) {
		dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1,base_sha=$2 WHERE id=$3", head, base, id)
	}
	set(pr)
	call := func(method string, body any) *testutil.Response {
		return testutil.Call(t, testHandler.prBoundaryChecks, f.request("member", method, "/boundary-checks", body, map[string]string{"id": issue}))
	}
	updateIssueForTest(t, issue, map[string]any{"status": "in_review"}).Want(200)
	if got := strings.TrimSpace(call("GET", nil).Want(200).Text()); got != "null" {
		t.Fatal("disabled project ran a check", got)
	}
	f.enable()
	if f.boundaryReport(issue).Status != "no_model" {
		t.Fatal("expected no_model")
	}
	call("POST", map[string]any{"pull_request_id": pr, "head_sha": head, "base_sha": base}).Want(200)
	stored := f.boundaryReport(issue)
	if !stored.ID.Valid || stored.Status != "no_model" || stored.RecoveryAction != "" {
		t.Fatal("expected a stored model-less comparison", stored)
	}
	target := newIssueBaselineTestEnv(t, true)
	addProjectMemberRow(t, target.f.project, f.memberUser)
	model := strings.Replace(reviewBoundaryModel, "'BR-7'", "'"+target.clause+"'", 1)
	f.create("session", "Architecture", "map", nil, nil, model)
	if v := f.boundaryReport(issue); v.ID != stored.ID || !v.StaleModel || v.Status != "missing" || v.MissingBasis != "patch" || !strings.Contains(v.RecoveryAction, "--worktree") {
		t.Fatal(v)
	}
	view := map[string]any{"path": "api/view.md"}
	body := map[string]any{"pull_request_id": pr, "head_sha": head, "base_sha": base, "changed_files": []any{
		view, map[string]any{"path": "api/context.go", "context_only": true},
	}}
	var result boundaryResponse
	call("POST", body).Want(200).JSON(&result)
	if result.Status != "passed_with_unknowns" || len(result.Candidates) != 1 || result.Candidates[0].Project.String() != target.f.project || len(result.Candidates[0].Hits) != 1 {
		t.Fatal(result)
	}
	linkMergedGitHubPRForTest(t, issue, "second-review")
	second := githubPRIDForTest(t, "second-review", 1)
	set(second)
	body["pull_request_id"] = second
	call("POST", body).Want(200)
	body["pull_request_id"] = pr
	if v := f.boundaryReport(issue); len(v.Additional) != 1 || len(v.Candidates) != 1 || len(v.Candidates[0].Hits) != 2 {
		t.Fatal("expected one clause across two comparisons", v)
	}
	original := result.ID
	call("POST", body).Want(200).JSON(&result)
	if result.ID != original {
		t.Fatal("replayed input appended a report")
	}
	view["imports"] = []any{}
	call("POST", body).Want(200).JSON(&result)
	if result.ID == original || result.Status != "passed" {
		t.Fatal("expected a new passing report after supplying imports", result)
	}
	body["base_sha"] = "stale"
	wantBaselineWikiCode(t, call("POST", body), 409, "stale_patch")
	// Change the revision while preserving path ownership and the visible, unbound reference.
	f.fullWrite("session", "map", 1, strings.Replace(model, "'API'", "'Orders API'", 1))
	body["base_sha"], body["c4_revision_id"] = base, "1"
	wantBaselineWikiCode(t, call("POST", body), 409, "stale_model")
	if v := f.boundaryReport(issue); v.StalePatch || !v.StaleModel || len(v.Candidates) != 0 {
		t.Fatal("a stale model contributed candidates", v)
	}
	delete(body, "c4_revision_id")
	call("POST", body).Want(200)
	if v := f.boundaryReport(issue); len(v.Candidates) != 1 || len(v.Candidates[0].Hits) != 1 || v.Candidates[0].Hits[0].Revision != 2 {
		t.Fatal("only the refreshed comparison should contribute a hit", v)
	}
	removeProjectMemberRow(t, target.f.project, f.memberUser)
	if len(f.boundaryReport(issue).Candidates) != 0 {
		t.Fatal("revoked target still visible")
	}
	delete(body, "pull_request_id")
	call("POST", body).Want(200)
	dbfx.Exec(t, "DELETE FROM issue_pull_request WHERE issue_id=$1", issue)
	if v := f.boundaryReport(issue); v.Status != "missing" || v.MissingBasis != "comparison" || v.RecoveryAction == "" {
		t.Fatal("local check replaced an unlinked comparison", v)
	}
}

func TestReviewBoundaryIncompleteDiffAndRetry(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("session", "Architecture", "map", nil, nil, reviewBoundaryModel)
	issue := dbfx.Issue(t, "Retry comparison", testutil.Cols{"project_id": f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_pr_boundary_check WHERE issue_id=$1", issue)
	linkMergedGitHubPRForTest(t, issue, "retry-boundary")
	pr := githubPRIDForTest(t, "retry-boundary", 1)
	head, base := strings.Repeat("a", 40), strings.Repeat("b", 40)
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1,base_sha=$2,state='open',installation_id=0 WHERE id=$3", head, base, pr)
	// The first snapshot may not yet know the file count.
	replay := func() *testutil.Response {
		body := map[string]any{"pull_request_id": pr, "head_sha": head, "base_sha": base,
			"changed_files": []any{map[string]any{"path": "api/a.md"}}}
		return testutil.Call(t, testHandler.prBoundaryChecks, f.request("member", "POST", "/boundary-checks", body, map[string]string{"id": issue}))
	}
	replay().Want(200)
	dbfx.Exec(t, "UPDATE github_pull_request SET changed_files=2 WHERE id=$1", pr)
	wantBaselineWikiCode(t, replay(), 422, "incomplete_patch")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var attempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		const first = "--- /dev/null\n+++ b/api/a.md\n@@ -0,0 +1 @@\n+One\n"
		if attempts.Add(1) == 1 {
			io.WriteString(w, first)
			return
		}
		// The event source disconnects while the shared comparison is running.
		cancel()
		io.WriteString(w, first+"--- /dev/null\n+++ b/api/b.md\n@@ -0,0 +1 @@\n+Two\n")
	}))
	defer srv.Close()
	old := githubAPIBase
	githubAPIBase = srv.URL
	defer func() { githubAPIBase = old }()

	updateIssueForTest(t, issue, map[string]any{"status": "in_review"}).Want(200)
	if v := f.boundaryReport(issue); v.ID.Valid || v.MissingBasis != "patch" || v.RecoveryAction == "" {
		t.Fatal("an incomplete diff must remain recoverable", v)
	}
	testHandler.broadcastPRSnapshotApplied(ctx, parseUUID(pr))
	if v := f.boundaryReport(issue); v.Status != "passed_with_unknowns" || v.UncoveredCount != 2 || len(v.ChangedPaths) != 2 {
		t.Fatal("caller cancellation lost the complete comparison", v)
	}
	f.create("session", "Other architecture", "other", nil, nil, strings.Replace(reviewBoundaryModel, "AR-1", "AR-2", 1))
	if v := f.boundaryReport(issue); !v.StaleModel || v.MissingBasis != "ambiguous_c4_revision" || v.RecoveryAction == "" {
		t.Fatal("ambiguous model must offer recovery", v)
	}
}
