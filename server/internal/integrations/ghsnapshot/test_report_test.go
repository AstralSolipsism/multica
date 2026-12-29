package ghsnapshot

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestCollectorProvenance(t *testing.T) {
	sha := strings.Repeat("a", 40)
	var pr restPullRequest
	pr.Head.SHA, pr.Base.SHA, pr.Base.Ref, pr.MergeCommit = "h", "b", "main", sha
	check := restCheckRun{ID: 7, Status: "completed", Conclusion: "success"}
	check.CheckSuite.ID = 3
	var buf bytes.Buffer
	z := zip.NewWriter(&buf)
	f, err := z.Create("cases.json")
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(f, `{"pr":"2","run_id":"9","attempt":"1","commit_sha":%q,"head_sha":"h","base_sha":"b","environment":{"GOVERSION":"go","GOOS":"linux","GOARCH":"amd64"},"cases":[{"test":"x.go::TestX","case_id":"p::TestX"}]}`, sha)
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, want string }{
		{"trusted", ""},
		{"no actions", "actions_read_unavailable"},
		{"no contents", "contents_read_unavailable"},
		{"other branch", "unverified_workflow"},
		{"rate limited", "rate_limit"},
		{"job forbidden", "report_access_denied"},
		{"other check", "unverified_workflow"},
		{"missing run", "unverified_workflow"},
		{"wrong attempt", "unverified_workflow"},
		{"wrong base parent", "unverified_checkout"},
		{"collector changed", "untrusted_collector"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			perms := map[string]string{"actions": "read", "contents": "read"}
			pull := pr
			runID, checkID, attempt, parent := 9, 7, 1, "b"
			jobStatus := http.StatusOK
			switch tc.name {
			case "rate limited":
				jobStatus = http.StatusTooManyRequests
			case "job forbidden":
				jobStatus = http.StatusForbidden
			case "no actions":
				delete(perms, "actions")
			case "no contents":
				delete(perms, "contents")
			case "other branch":
				pull.Base.Ref = "release"
			case "other check":
				checkID = 8
			case "missing run":
				runID = 0
			case "wrong attempt":
				attempt++
			case "wrong base parent":
				parent = "old"
			}
			srv := snapshotServerWithPermissions(t, perms, func(w http.ResponseWriter, r *http.Request) {
				if len(perms) != 2 {
					t.Errorf("request without report permissions: %s", r.URL.Path)
					w.WriteHeader(http.StatusForbidden)
					return
				}
				switch path := strings.TrimPrefix(r.URL.Path, "/repos/o/r"); path {
				case "/actions/jobs/7":
					if jobStatus != http.StatusOK {
						w.WriteHeader(jobStatus)
						return
					}
					fmt.Fprintf(w, `{"run_id":%d,"run_attempt":1,"check_run_url":"https://api.github.com/repos/o/r/check-runs/%d"}`, runID, checkID)
				case "/actions/runs/9":
					fmt.Fprintf(w, `{"id":9,"run_attempt":%d,"head_sha":"h","event":"pull_request","check_suite_id":3,"path":%q,"pull_requests":[]}`, attempt, collectorWorkflow)
				case "/actions/runs/9/artifacts":
					fmt.Fprint(w, `{"total_count":1,"artifacts":[{"id":42,"name":"labrastro-go-9-1"}]}`)
				case "/actions/artifacts/42/zip":
					w.Write(buf.Bytes())
				case "/git/commits/" + sha:
					fmt.Fprintf(w, `{"sha":%q,"parents":[{"sha":%q},{"sha":"h"}]}`, sha, parent)
				case "/contents/" + collectorWorkflow, "/contents/scripts/test-go-evidence.go", "/contents/.github/workflows/actions.lock":
					if tc.name == "collector changed" && r.URL.Query().Get("ref") == sha {
						fmt.Fprint(w, `{"sha":"changed"}`)
						return
					}
					fmt.Fprint(w, `{"sha":"trusted"}`)
				default:
					t.Errorf("unexpected %s", path)
				}
			})
			defer srv.Close()
			got, err := newTestClient(t, srv.URL).testReport(t.Context(), 1, "/repos/o/r", 2, pull, check)
			if tc.want == "rate_limit" {
				if _, ok := err.(*RateLimitError); !ok {
					t.Fatalf("expected installation backoff, got %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got.Reason != tc.want || (tc.want == "") != (got.ReportRef != "" && len(got.Cases) == 1) {
				t.Fatal(got)
			}
		})
	}
}

func TestSnapshotAttemptPins(t *testing.T) {
	pool := testDBPool(t)
	q := db.New(pool)
	pr := seedPR(t, pool, q, "h")
	ctx := t.Context()
	defer pool.Exec(ctx, "DELETE FROM github_pull_request WHERE id=$1", pr.ID)
	defer pool.Exec(ctx, "DELETE FROM github_pull_request_check_run WHERE pr_id=$1", pr.ID)
	m := NewManager(enabledClient(t), q, pool, nil)
	base, digest := "old", "d"
	m.TestPins = func(ctx context.Context, tx *db.Queries, _ pgtype.UUID, id pgtype.UUID) ([]clauses.TestPin, error) {
		row, err := tx.GetGitHubPullRequestByID(ctx, id)
		return []clauses.TestPin{{Base: row.BaseSha, Head: row.HeadSha, Digest: digest}}, err
	}
	store := func(check CheckContext, want applyOutcome) clauses.TestRun {
		t.Helper()
		snap := &PRSnapshot{HeadSHA: "h", BaseSHA: base, Contexts: []CheckContext{check}}
		if got, err := m.applySnapshot(ctx, pr.ID, snap); err != nil || got != want {
			t.Fatalf("apply %v, want %v, err %v", got, want, err)
		}
		rows, err := q.ListGitHubPRCheckRunsForCompare(ctx, pr.ID)
		var result clauses.TestRun
		if err != nil || len(rows) != 1 || json.Unmarshal([]byte(rows[0].Execution), &result) != nil {
			t.Fatal(rows, err)
		}
		return result
	}
	apply := func(runID, attempt int64, status, reason string, want applyOutcome) clauses.TestRun {
		t.Helper()
		run := &clauses.TestRun{RunIdentity: clauses.RunIdentity{RunID: runID, Attempt: attempt, CheckID: 10*runID + attempt, Commit: "merge"}, Reason: reason}
		check := CheckContext{Name: collectorJob, Status: status, report: run}
		if status == "completed" {
			check.Conclusion = "success"
		}
		if reason == "" {
			run.Cases = []clauses.TestCase{{Test: "x.go::TestX"}}
		}
		return store(check, want)
	}
	if r := apply(1, 1, "completed", "", applyChanged); r.Reason != "missing_or_stale_scope" {
		t.Fatal(r)
	}
	// The check arrives before the webhook advancing the base.
	base = "b"
	pending := apply(1, 2, "queued", "check_not_passed", applyChanged)
	if len(pending.Pins) != 1 || pending.Pins[0].Base != base {
		t.Fatalf("queued on new base: %+v", pending)
	}
	apply(1, 2, "completed", "report_unavailable", applyChanged)
	ready := apply(1, 2, "completed", "", applyChanged)
	if ready.FrozenAt.IsZero() || !ready.FrozenAt.Equal(pending.FrozenAt) || len(ready.Pins) != 1 || ready.Pins[0] != pending.Pins[0] || ready.Reason != "" || len(ready.Cases) != 1 {
		t.Fatal(ready)
	}
	apply(1, 2, "completed", "", applyUnchanged)

	// A transient job lookup failure must hide the result without losing
	// the pre-execution scope needed to verify a later retry.
	srv := snapshotServerWithPermissions(t, map[string]string{"actions": "read", "contents": "read"}, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != fmt.Sprintf("/repos/o/r/actions/jobs/%d", ready.CheckID) {
			t.Errorf("unexpected lookup %s", r.URL.Path)
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	})
	defer srv.Close()
	var pull restPullRequest
	pull.Base.Ref = "main"
	failed, err := newTestClient(t, srv.URL).testReport(ctx, 1, "/repos/o/r", 2, pull, restCheckRun{ID: ready.CheckID, Status: "completed", Conclusion: "success"})
	if err != nil {
		t.Fatal(err)
	}
	retry := CheckContext{Name: collectorJob, Status: "completed", Conclusion: "success", report: failed}
	lost := store(retry, applyChanged)
	if lost.Reason != "report_unavailable" || len(lost.Cases) != 0 {
		t.Fatal("unverified result retained", lost)
	}
	recovered := apply(1, 2, "completed", "", applyChanged)
	if recovered.Reason != "" || !recovered.FrozenAt.Equal(pending.FrozenAt) ||
		len(recovered.Pins) != 1 || recovered.Pins[0] != pending.Pins[0] || len(recovered.Cases) != 1 {
		t.Fatal("retry lost original scope", recovered)
	}
	apply(1, 2, "queued", "check_not_passed", applyDiscarded)
	store(retry, applyChanged)
	other := retry
	other.report = &clauses.TestRun{RunIdentity: ready.RunIdentity}
	other.report.Commit = "different"
	if r := store(other, applyChanged); r.Reason != "unverified_checkout" {
		t.Fatal("retry changed the original checkout", r)
	}
	newer := apply(1, 3, "queued", "check_not_passed", applyChanged)
	if r := apply(1, 2, "completed", "", applyDiscarded); r.Attempt != 3 || len(r.Cases) != 0 {
		t.Fatal(r)
	}
	failed.CheckID = newer.CheckID
	if r := store(retry, applyChanged); !r.FrozenAt.Equal(newer.FrozenAt) || len(r.Pins) != 1 {
		t.Fatal("retry lost newer attempt", r)
	}
	digest = "changed"
	if r := apply(1, 3, "completed", "", applyChanged); r.Reason != "missing_or_stale_scope" {
		t.Fatal(r)
	}
	apply(2, 1, "queued", "check_not_passed", applyChanged)
	if r := apply(1, 3, "completed", "", applyDiscarded); r.RunID != 2 || len(r.Cases) != 0 {
		t.Fatal("late completion replaced a newer run", r)
	}
	// A later base change must invalidate the frozen comparison.
	base = "c"
	if r := apply(2, 1, "completed", "", applyChanged); r.Reason != "missing_or_stale_scope" || len(r.Pins) != 0 {
		t.Fatal("old execution acquired the new base", r)
	}
}

type reportScope []pgtype.UUID

func (s reportScope) EngineeringPRIssues(context.Context, db.EngineeringPRIssuesParams) ([]pgtype.UUID, error) {
	return s, nil
}

func TestSnapshotReportScope(t *testing.T) {
	calls := 0
	srv := snapshotServerWithPermissions(t, map[string]string{"actions": "read", "contents": "read", "checks": "read", "statuses": "read", "pull_requests": "read"}, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/o/r/pulls/5":
			fmt.Fprint(w, `{"base":{"sha":"target","ref":"main"},"head":{"sha":"sha1"},"mergeable":true,"mergeable_state":"clean"}`)
		case "/repos/o/r/commits/sha1/check-runs":
			fmt.Fprintf(w, `{"total_count":1,"check_runs":[{"id":7,"head_sha":"sha1","name":%q,"app":{"slug":%q},"status":"completed","conclusion":"success"}]}`, collectorJob, actionsAppSlug)
		case "/repos/o/r/commits/sha1/status":
			fmt.Fprint(w, `{"total_count":0,"statuses":[]}`)
		case "/repos/o/r/actions/jobs/7":
			calls++
			w.WriteHeader(403)
		default:
			t.Errorf("unexpected %s", r.URL.Path)
		}
	})
	defer srv.Close()
	client := newTestClient(t, srv.URL)
	var id pgtype.UUID
	for n, scope := range []reportScope{nil, {id}} {
		snap, err := fetchPRSnapshot(t.Context(), client, 1, "o", "r", 5, scope)
		if err != nil || calls != n || len(snap.Contexts) != 1 || (snap.Contexts[0].report != nil) != (n == 1) {
			t.Fatal(err, calls, snap)
		}
		m := Manager{TestPins: func(context.Context, *db.Queries, pgtype.UUID, pgtype.UUID) ([]clauses.TestPin, error) {
			return nil, nil
		}}
		if ok, err := m.pinReports(t.Context(), nil, id, id, nil, snap); err != nil || !ok || snap.Contexts[0].execution != "" {
			t.Fatal(err, snap)
		}
	}
}
