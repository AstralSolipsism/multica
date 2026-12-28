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
	for _, want := range []string{"", "actions_read_unavailable", "unverified_workflow", "untrusted_collector"} {
		t.Run("reason="+want, func(t *testing.T) {
			perms := map[string]string{"actions": "read", "contents": "read"}
			if want == "actions_read_unavailable" {
				delete(perms, "actions")
			}
			srv := snapshotServerWithPermissions(t, perms, func(w http.ResponseWriter, r *http.Request) {
				switch path := strings.TrimPrefix(r.URL.Path, "/repos/o/r"); path {
				case "/actions/jobs/7":
					fmt.Fprint(w, `{"run_id":9,"run_attempt":1,"check_run_url":"https://api.github.com/repos/o/r/check-runs/7"}`)
				case "/actions/runs/9":
					attempt := 1
					if want == "unverified_workflow" {
						attempt++
					}
					fmt.Fprintf(w, `{"id":9,"run_attempt":%d,"head_sha":"h","event":"pull_request","check_suite_id":3,"path":%q,"pull_requests":[]}`, attempt, collectorWorkflow)
				case "/actions/runs/9/artifacts":
					fmt.Fprint(w, `{"total_count":1,"artifacts":[{"id":42,"name":"labrastro-go-9-1"}]}`)
				case "/actions/artifacts/42/zip":
					w.Write(buf.Bytes())
				case "/git/commits/" + sha:
					fmt.Fprintf(w, `{"sha":%q,"parents":[{"sha":"b"},{"sha":"h"}]}`, sha)
				case "/contents/" + collectorWorkflow, "/contents/scripts/test-go-evidence.go", "/contents/.github/workflows/actions.lock":
					if want == "untrusted_collector" && r.URL.Query().Get("ref") == sha {
						fmt.Fprint(w, `{"sha":"changed"}`)
						return
					}
					fmt.Fprint(w, `{"sha":"trusted"}`)
				default:
					t.Errorf("unexpected %s", path)
				}
			})
			defer srv.Close()
			got := newTestClient(t, srv.URL).testReport(t.Context(), 1, "/repos/o/r", 2, pr, check)
			if got.Reason != want || (want == "") != (got.ReportRef != "" && len(got.Cases) == 1) {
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
	pin := clauses.TestPin{Base: "b", Head: "h", Digest: "d"}
	m.TestPins = func(context.Context, *db.Queries, pgtype.UUID, pgtype.UUID) ([]clauses.TestPin, error) {
		return []clauses.TestPin{pin}, nil
	}
	apply := func(attempt int64, status, reason string, want applyOutcome) clauses.TestRun {
		t.Helper()
		run := &clauses.TestRun{RunIdentity: clauses.RunIdentity{RunID: 1, Attempt: attempt, CheckID: 10 + attempt, Commit: "merge"}, Reason: reason}
		check := CheckContext{Name: collectorJob, Status: status, report: run}
		if status == "completed" {
			check.Conclusion = "success"
		}
		if reason == "" {
			run.Cases = []clauses.TestCase{{Test: "x.go::TestX"}}
		}
		snap := &PRSnapshot{HeadSHA: "h", BaseSHA: "b", Contexts: []CheckContext{check}}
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
	if r := apply(1, "completed", "", applyChanged); r.Reason != "missing_or_stale_scope" {
		t.Fatal(r)
	}
	pending := apply(2, "queued", "check_not_passed", applyChanged)
	apply(2, "completed", "report_unavailable", applyChanged)
	ready := apply(2, "completed", "", applyChanged)
	if ready.FrozenAt.IsZero() || !ready.FrozenAt.Equal(pending.FrozenAt) || len(ready.Pins) != 1 || len(ready.Cases) != 1 {
		t.Fatal(ready)
	}
	apply(2, "completed", "", applyUnchanged)
	apply(3, "queued", "check_not_passed", applyChanged)
	if r := apply(2, "completed", "", applyDiscarded); r.Attempt != 3 || len(r.Cases) != 0 {
		t.Fatal(r)
	}
	pin.Digest = "changed"
	if r := apply(3, "completed", "", applyChanged); r.Reason != "missing_or_stale_scope" {
		t.Fatal(r)
	}
}
