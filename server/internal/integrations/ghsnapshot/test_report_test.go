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
			switch tc.name {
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
			got := newTestClient(t, srv.URL).testReport(t.Context(), 1, "/repos/o/r", 2, pull, check)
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
	apply(1, 2, "queued", "check_not_passed", applyDiscarded)
	apply(1, 3, "queued", "check_not_passed", applyChanged)
	if r := apply(1, 2, "completed", "", applyDiscarded); r.Attempt != 3 || len(r.Cases) != 0 {
		t.Fatal(r)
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
