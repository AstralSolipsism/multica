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
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const collectorJob = "suite"
const collectorWorkflow = ".github/workflows/ci.yml"

var testSource = reportSource{Workflow: collectorWorkflow, Artifact: "cases", Format: "go", Target: "linux/amd64", Files: []string{"scripts/test-go-evidence.go", ".github/workflows/actions.lock"}, Prefixes: []string{"x_test.go::"}}

func reportArchive(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	z := zip.NewWriter(&buf)
	for name, content := range files {
		f, err := z.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fmt.Fprint(f, content); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestCollectorProvenance(t *testing.T) {
	sha := strings.Repeat("a", 40)
	var pr restPullRequest
	pr.Base.Repo.DefaultBranch = "main"
	pr.Head.SHA, pr.Base.SHA, pr.Base.Ref, pr.MergeCommit = "h", "b", "main", sha
	check := restCheckRun{Name: collectorJob, ID: 7, Status: "completed", Conclusion: "success"}
	check.CheckSuite.ID = 3
	archive := reportArchive(t, map[string]string{"cases.json": fmt.Sprintf(`{
		"pr":"2","run_id":"9","attempt":"1","commit_sha":%q,"head_sha":"h","base_sha":"b",
		"environment":{"toolchain":"go","target":"linux/amd64"},
		"cases":[
			{"test":"x_test.go::TestX","case_id":"p::TestX","started_at":"2025-12-31T23:59:59Z","finished_at":"2026-01-01T00:00:10.999Z","result":"pass"},
			{"test":"x_test.go::TestLate","case_id":"p::TestLate","started_at":"2025-12-31T23:59:59Z","finished_at":"2026-01-01T00:00:11Z","result":"pass"},
			{"test":"x.go::TestX","case_id":"p::TestX","result":"pass"}
		]}`, sha)})
	for _, tc := range []struct{ name, want string }{
		{"trusted", ""},
		{"wrong target", "invalid_report"},
		{"no actions", "actions_read_unavailable"},
		{"no contents", "contents_read_unavailable"},
		{"other branch", "unverified_workflow"},
		{"rate limited", "rate_limit"},
		{"job forbidden", "report_access_denied"},
		{"other check", "unverified_workflow"},
		{"missing run", "unverified_workflow"},
		{"wrong attempt", "unverified_workflow"},
		{"sibling retried", ""},
		{"other upload", "report_unavailable"},
		{"wrong base parent", "unverified_checkout"},
		{"collector changed", "untrusted_collector"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			perms := map[string]string{"actions": "read", "contents": "read"}
			pull := pr
			source := testSource
			runID, checkID, attempt, parent := 9, 7, 1, "b"
			jobStatus := http.StatusOK
			switch tc.name {
			case "wrong target":
				source.Target = "linux/arm64"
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
			case "wrong attempt", "sibling retried":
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
					fmt.Fprintf(w, `{"name":"suite","steps":[{"name":"Publish test evidence","conclusion":"success","started_at":"2026-01-01T00:00:00Z","completed_at":"2026-01-01T00:00:10Z"}],"run_id":%d,"run_attempt":1,"check_run_url":"https://api.github.com/repos/o/r/check-runs/%d"}`, runID, checkID)
				case "/actions/runs/9":
					fmt.Fprintf(w, `{"id":9,"run_attempt":%d,"head_sha":"h","event":"pull_request","check_suite_id":3,"path":%q,"pull_requests":[]}`, attempt, collectorWorkflow)
				case "/actions/runs/9/jobs":
					latest := 10
					if tc.name == "sibling retried" {
						latest = 7
					}
					fmt.Fprintf(w, `{"total_count":1,"jobs":[{"id":%d,"name":"suite"}]}`, latest)
				case "/actions/runs/9/artifacts":
					created := "2026-01-01T00:00:02Z"
					if tc.name == "other upload" {
						created = "2026-01-01T00:20:00Z"
					}
					fmt.Fprintf(w, `{"total_count":1,"artifacts":[{"id":42,"name":"cases-9-1","created_at":%q}]}`, created)
				case "/actions/artifacts/42/zip":
					w.Write(archive)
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
			got, err := newTestClient(t, srv.URL).testReport(t.Context(), 1, "/repos/o/r", 2, pull, check, source)
			if tc.want == "rate_limit" {
				if _, ok := err.(*RateLimitError); !ok {
					t.Fatalf("expected installation backoff, got %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got.Reason != tc.want || (tc.want == "") != (got.ReportRef != "") {
				t.Fatal(got)
			}
			if tc.want == "" && (len(got.Cases) != 3 || got.Cases[0].CaseID != "p::TestX" || got.Cases[0].Result != "pass" ||
				got.Cases[1].Result != "invalid" || got.Cases[2].CaseID != "") {
				t.Fatal(got.Cases)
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
		// An independent job with a higher check ID must not prevent
		// this job from freezing, retrying, or publishing its own scope.
		sibling := CheckContext{Name: "independent", Status: "queued", report: &clauses.TestRun{
			RunIdentity: clauses.RunIdentity{RunID: 10, Attempt: 1, CheckID: 101, Commit: "merge"}, Reason: "check_not_passed",
		}}
		snap := &PRSnapshot{HeadSHA: "h", BaseSHA: base, Contexts: []CheckContext{check, sibling}}
		if got, err := m.applySnapshot(ctx, pr.ID, snap); err != nil || got != want {
			t.Fatalf("apply %v, want %v, err %v", got, want, err)
		}
		rows, err := q.ListGitHubPRCheckRunsForCompare(ctx, pr.ID)
		var result clauses.TestRun
		if len(rows) == 2 && rows[0].Name != collectorJob {
			rows[0], rows[1] = rows[1], rows[0]
		}
		if err != nil || len(rows) != 2 || json.Unmarshal([]byte(rows[0].Execution), &result) != nil {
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
			run.Cases = []clauses.TestCase{{Test: "x_test.go::TestX"}}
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
	pull.Base.Repo.DefaultBranch = "main"
	failed, err := newTestClient(t, srv.URL).testReport(ctx, 1, "/repos/o/r", 2, pull, restCheckRun{ID: ready.CheckID, Status: "completed", Conclusion: "success"}, testSource)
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
	var id pgtype.UUID
	for _, tc := range []struct {
		name   string
		scope  reportScope
		reason string
	}{
		{"unlinked", nil, ""},
		{"linked", reportScope{id}, "report_access_denied"},
		{"other workflow", reportScope{id}, ""},
		{"other event", reportScope{id}, ""},
		{"missing workflow", reportScope{id}, "unverified_workflow"},
		{"temporary outage", reportScope{id}, "report_unavailable"},
		{"no config", reportScope{id}, ""},
		{"invalid config", reportScope{id}, ""},
		{"no contents", reportScope{id}, "contents_read_unavailable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			perms := map[string]string{"actions": "read", "contents": "read", "checks": "read", "statuses": "read", "pull_requests": "read"}
			if tc.name == "no contents" {
				delete(perms, "contents")
			}
			srv := snapshotServerWithPermissions(t, perms, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/repos/o/r/pulls/5":
					fmt.Fprint(w, `{"base":{"sha":"target","ref":"main","repo":{"default_branch":"main"}},"head":{"sha":"sha1"},"mergeable":true,"mergeable_state":"clean"}`)
				case "/repos/o/r/commits/sha1/check-runs":
					fmt.Fprintf(w, `{"total_count":1,"check_runs":[{"id":7,"head_sha":"sha1","check_suite":{"id":3},"name":%q,"app":{"slug":%q},"status":"completed","conclusion":"success"}]}`, collectorJob, actionsAppSlug)
				case "/repos/o/r/commits/sha1/status":
					fmt.Fprint(w, `{"total_count":0,"statuses":[]}`)
				case "/repos/o/r/contents/.github/test-evidence.json":
					if r.URL.Query().Get("ref") != "target" || tc.scope == nil || tc.name == "no contents" {
						t.Error("unexpected configuration request", r.URL)
					}
					source := testSource
					switch tc.name {
					case "temporary outage":
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					case "no config":
						w.WriteHeader(http.StatusNotFound)
						return
					case "invalid config":
						source.Format = "unsupported"
					}
					content, _ := json.Marshal(map[string]reportSource{collectorJob: source})
					json.NewEncoder(w).Encode(map[string]any{"type": "file", "content": content})
				case "/repos/o/r/actions/jobs/7":
					if tc.name == "linked" {
						w.WriteHeader(http.StatusForbidden)
						return
					}
					fmt.Fprint(w, `{"name":"suite","run_id":9,"run_attempt":1,"check_run_url":"https://api.github.com/repos/o/r/check-runs/7"}`)
				case "/repos/o/r/actions/runs/9":
					path, event := collectorWorkflow, "pull_request"
					switch tc.name {
					case "other workflow":
						path = ".github/workflows/other.yml"
					case "other event":
						event = "push"
					case "missing workflow":
						path = ""
					default:
						t.Error("unexpected run request")
					}
					fmt.Fprintf(w, `{"id":9,"run_attempt":1,"head_sha":"sha1","check_suite_id":3,"path":%q,"event":%q}`, path, event)
				default:
					t.Errorf("unexpected %s", r.URL.Path)
				}
			})
			defer srv.Close()
			client := newTestClient(t, srv.URL)
			snap, err := fetchPRSnapshot(t.Context(), client, 1, "o", "r", 5, tc.scope)
			if err != nil || len(snap.Contexts) != 1 || snap.Contexts[0].Conclusion != "success" {
				t.Fatal(err, snap)
			}
			if r := snap.Contexts[0].report; (r == nil) != (tc.reason == "") || r != nil && r.Reason != tc.reason {
				t.Fatal(r)
			}
			m := Manager{TestPins: func(context.Context, *db.Queries, pgtype.UUID, pgtype.UUID) ([]clauses.TestPin, error) {
				return nil, nil
			}}
			if ok, err := m.pinReports(t.Context(), nil, id, id, nil, snap); err != nil || !ok || snap.Contexts[0].execution != "" {
				t.Fatal(err, snap)
			}
			if tc.name == "temporary outage" || tc.name == "other workflow" {
				checkStoredScope(t, snap)
			}
		})
	}
}

func checkStoredScope(t *testing.T, snap *PRSnapshot) {
	t.Helper()
	var id pgtype.UUID
	m := Manager{TestPins: func(context.Context, *db.Queries, pgtype.UUID, pgtype.UUID) ([]clauses.TestPin, error) {
		return []clauses.TestPin{{Digest: "current"}}, nil
	}}
	apply := func(previous string) {
		t.Helper()
		rows := []db.ListGitHubPRCheckRunsForCompareRow{{Name: collectorJob, HeadSha: snap.HeadSHA, Execution: previous}}
		if ok, err := m.pinReports(t.Context(), nil, id, id, rows, snap); err != nil || !ok {
			t.Fatal(ok, err)
		}
	}
	if snap.Contexts[0].report == nil {
		// Resolving check 7 as unrelated must not make check 6 look stale.
		snap.Contexts = append(snap.Contexts, CheckContext{Name: collectorJob, Status: "completed", report: &clauses.TestRun{
			RunIdentity: clauses.RunIdentity{RunID: 8, Attempt: 1, CheckID: 6}, Reason: "check_not_passed",
		}})
		apply(`{"check_run_id":7,"reason":"unverified_workflow"}`)
		if snap.Contexts[0].execution != "" || snap.Contexts[1].execution == "" {
			t.Fatal(snap.Contexts)
		}
		return
	}
	// During a configuration outage, a different check cannot supply a pin.
	apply(`{"check_run_id":6,"run_id":9,"attempt":1,"commit_sha":"merge"}`)
	if snap.Contexts[0].execution != "" {
		t.Fatal("registered an unknown check", snap.Contexts)
	}
	apply(`{"check_run_id":7,"run_id":9,"attempt":1,"commit_sha":"merge","frozen_at":"2026-01-01T00:00:00Z",
		"pins":[{"contract_snapshot_sha256":"original"}],"report_ref":"artifact","cases":[{"result":"pass"}]}`)
	var saved clauses.TestRun
	if err := json.Unmarshal([]byte(snap.Contexts[0].execution), &saved); err != nil || saved.RunID != 9 || saved.Attempt != 1 ||
		saved.Reason != "report_unavailable" || saved.ReportRef != "" || len(saved.Cases) != 0 || saved.FrozenAt.IsZero() ||
		len(saved.Pins) != 1 || saved.Pins[0].Digest != "original" {
		t.Fatal(saved, err)
	}
}

func TestNextestCases(t *testing.T) {
	archive := reportArchive(t, map[string]string{
		"cases.json": `{"cases":[{"test":"forged","case_id":"forged","result":"pass"}]}`,
		"junit.xml": `<testsuites>
 <testsuite name="shop::orders">
  <testcase name="invoice::window" classname="shop::orders" timestamp="2026-01-02T03:04:05Z" time="0.125"/>
  <testcase name="refund::window" classname="shop::orders"><skipped/></testcase>
 </testsuite>
 <testsuite name="shop"><testcase name="invoice::window" classname="shop"><failure/></testcase>
  <testcase name="wrong::binary" classname="shop::orders"/>
 </testsuite>
 </testsuites>`,
	})
	report, err := decodeReport(archive, "nextest")
	cases := report.Cases
	if err != nil || len(cases) != 4 || cases[0].CaseID != cases[0].Test || cases[0].Test != "shop::orders/invoice::window" || cases[0].Result != "pass" ||
		cases[0].Finished.Sub(cases[0].Started).Milliseconds() != 125 || cases[1].Result != "skip" || cases[2].Test != "shop/invoice::window" || cases[2].Result != "fail" || cases[3].CaseID != "" {
		t.Fatal(err, cases)
	}
}

func TestRetryWithCoexistingRuns(t *testing.T) {
	m := Manager{now: time.Now, TestPins: func(context.Context, *db.Queries, pgtype.UUID, pgtype.UUID) ([]clauses.TestPin, error) {
		return []clauses.TestPin{{Head: "h", Digest: "current"}}, nil
	}}
	var id pgtype.UUID
	job := func(run, attempt, check int64) CheckContext {
		return CheckContext{Name: collectorJob, Status: "queued", report: &clauses.TestRun{
			RunIdentity: clauses.RunIdentity{RunID: run, Attempt: attempt, CheckID: check, Commit: "merge"}, Reason: "check_not_passed",
		}}
	}
	failed := job(100, 1, 10)
	failed.Status, failed.Conclusion = "completed", "failure"
	sibling := job(102, 1, 50)
	sibling.Name = "other"
	for _, older := range []CheckContext{failed, job(101, 1, 11)} {
		previous := []db.ListGitHubPRCheckRunsForCompareRow{}
		for _, c := range []CheckContext{older, job(101, 2, 20)} {
			data, err := json.Marshal(c.report)
			if err != nil {
				t.Fatal(err)
			}
			previous = append(previous, db.ListGitHubPRCheckRunsForCompareRow{Name: c.Name, Status: c.Status, HeadSha: "h", Execution: string(data)})
		}
		snap := &PRSnapshot{HeadSHA: "h", BaseSHA: "b", Contexts: []CheckContext{older, sibling}}
		if ok, err := m.pinReports(t.Context(), nil, id, id, previous, snap); err != nil || ok {
			t.Fatal("unrelated job hid a regression", ok, err)
		}
		snap.Contexts = append(snap.Contexts, job(101, 3, 30))
		if ok, err := m.pinReports(t.Context(), nil, id, id, previous, snap); err != nil || !ok {
			t.Fatalf("retry dropped alongside run %d: %v", older.report.RunID, err)
		}
		var retry clauses.TestRun
		if err := json.Unmarshal([]byte(snap.Contexts[2].execution), &retry); err != nil || retry.Attempt != 3 || retry.FrozenAt.IsZero() || len(retry.Pins) != 1 || retry.Pins[0].Digest != "current" {
			t.Fatal(retry, err)
		}
	}
}

func TestSnapshotSameAttemptRefresh(t *testing.T) {
	frozen := time.Unix(100, 0).UTC()
	pin := clauses.TestPin{Head: "h", Base: "b", Digest: "original"}
	m := Manager{now: func() time.Time { return frozen.Add(time.Minute) }, TestPins: func(context.Context, *db.Queries, pgtype.UUID, pgtype.UUID) ([]clauses.TestPin, error) {
		return []clauses.TestPin{pin, {Digest: "added later"}}, nil
	}}
	identity := clauses.RunIdentity{RunID: 9, Attempt: 2, CheckID: 7, Commit: "merge"}
	old := clauses.TestRun{RunIdentity: identity, Pins: []clauses.TestPin{pin}, Reason: "check_not_passed"}
	old.FrozenAt = frozen
	raw, err := json.Marshal(old)
	if err != nil {
		t.Fatal(err)
	}
	rows := []db.ListGitHubPRCheckRunsForCompareRow{{Name: collectorJob, HeadSha: "h", Status: "queued", Execution: string(raw)}}
	snap := &PRSnapshot{HeadSHA: "h", BaseSHA: "b", Contexts: []CheckContext{{
		Name: collectorJob, Status: "completed", report: &clauses.TestRun{RunIdentity: identity, Cases: []clauses.TestCase{{Result: "pass"}}},
	}}}
	var id pgtype.UUID
	local, err := m.workspaceSnapshot(t.Context(), nil, id, id, rows, snap)
	if err != nil || local == nil || snap.Contexts[0].execution != "" {
		t.Fatal("expected a workspace-local completion", local, err)
	}
	var got clauses.TestRun
	if err := json.Unmarshal(local.Contexts[0].testExecution(), &got); err != nil || !got.FrozenAt.Equal(frozen) ||
		len(got.Pins) != 1 || got.Pins[0] != pin || got.Reason != "" || len(got.Cases) != 1 || got.Cases[0].Result != "pass" {
		t.Fatal("completion must retain only the original scope", got, err)
	}
	rows[0].Status, rows[0].Execution = "completed", local.Contexts[0].execution
	snap.Contexts[0].Status = "in_progress"
	if late, err := m.workspaceSnapshot(t.Context(), nil, id, id, rows, snap); err != nil || late != nil {
		t.Fatal("late update replaced completed attempt", late, err)
	}
}
