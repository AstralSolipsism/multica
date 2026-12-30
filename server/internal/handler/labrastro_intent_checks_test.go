package handler

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	replay "github.com/multica-ai/multica/server/internal/engineering/intentreplay"
	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func intentCleanup(t *testing.T, project string) {
	dbfx.Cleanup(t, "DELETE FROM project_intent_check WHERE project_id=$1", project)
	dbfx.Cleanup(t, "DELETE FROM project_intent_result WHERE project_id=$1", project)
}

func TestIntentProposalHandoff(t *testing.T) {
	a := newWikiAgentFixture(t)
	request := map[string]any{"page_slug": "rules", "section": "BR-4", "to_revision": 1, "question": "Share this change", "intent_proposal": map[string]any{"binding_epoch": 1, "content_markdown": "New policy", "reason": "Reviewed"}}
	var queued struct {
		Task string `json:"task_id"`
	}
	a.call("session", "POST", "/sessions", request).Want(202).JSON(&queued)
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='running' WHERE id=$1", queued.Task)
	a.token = inboxTaskCredential(t, queued.Task, a.agent, testWorkspaceID, testUserID)
	proposal := map[string]any{"edit_kind": "contract_change", "page_slug": "rules", "section": "BR-4", "base_revision_number": 1, "content_markdown": "Private notes", "reason": "Reviewed"}
	a.call("member", "POST", "/proposals", proposal).Want(403)
	a.call("agent", "POST", "/proposals", proposal).Want(422)
	proposal["content_markdown"] = "New policy"
	var saved struct{ ID string }
	a.call("agent", "POST", "/proposals", proposal).Want(201).JSON(&saved)
	a.call("agent", "POST", "/proposals", proposal).Want(409)
	var preview traceability.ImpactPreviewResult
	a.preview(map[string]any{"page_slug": "rules", "proposal_id": saved.ID, "section": "BR-4"}).Want(400)
	a.preview(map[string]any{"page_slug": "rules", "proposal_id": saved.ID}).Want(200).JSON(&preview)
	if len(preview.Changes) != 1 || !strings.Contains(preview.Changes[0].Ref, "BR-4") || preview.SourceRevisionID != "" {
		t.Fatal(preview)
	}
	a.fullWrite("session", "rules", 1, "## [BR-4] Delivery\nAnother change")
	a.preview(map[string]any{"page_slug": "rules", "proposal_id": saved.ID}).Want(409)
}

func serveIntentVerifier(t *testing.T, verifier http.Handler) {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	socket := filepath.Join(dir, "v")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: verifier}
	go server.Serve(listener)
	t.Cleanup(func() { server.Close() })
	t.Setenv(replay.SocketEnv, socket)
}

func waitIntent(t *testing.T, project string, count int) {
	t.Helper()
	for dbfx.Count(t, "SELECT count(*) FROM project_intent_result WHERE project_id=$1", project) < count {
		if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE project_id=$1 AND phase IN ('queued','running')", project) == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if n := dbfx.Count(t, "SELECT count(*) FROM project_intent_result WHERE project_id=$1", project); n != count {
		t.Fatalf("want %d reports, got %d", count, n)
	}
}

func TestIntentInvestigation(t *testing.T) {
	a := newWikiAgentFixture(t)
	intentCleanup(t, a.project)
	testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
	a.call("session", "POST", "/permissions", map[string]any{"binding_epoch": 1, "base_revision": 0, "can_decide": true, "can_execute": true}).Want(200)
	a.start()
	t.Setenv("VDMJ_JAR", "")
	req := map[string]any{"schema": "intent.v1", "request_id": "one", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "candidate_markdown": localActivation(t), "lanes": []string{"design"}}
	a.call("member", "POST", "/intent-checks", req).Want(403)
	wantBaselineWikiCode(t, a.call("agent", "POST", "/proposals", map[string]any{
		"edit_kind": "contract_change", "page_slug": "rules", "section": "BR-4",
		"base_revision_number": 1, "reason": "Private", "content_markdown": localActivation(t),
	}), 403, "intent_proposal_required")
	req["expected"] = 1
	a.call("agent", "POST", "/intent-checks", req).Want(422)
	delete(req, "expected")
	var receipt struct {
		ID     string `json:"check_id"`
		Phase  string
		Digest string `json:"input_sha256"`
	}
	a.call("agent", "POST", "/intent-checks", req).Want(202).JSON(&receipt)
	if receipt.Phase != "queued" {
		t.Fatal(receipt)
	}
	waitIntent(t, a.project, 1)
	call := func(as, method, path string, body any) *testutil.Response {
		return testutil.Call(t, a.route.ServeHTTP, a.request(as, method, "/baseline/intent-checks/"+receipt.ID+path, body, nil))
	}
	call("member", "GET", "", nil).Want(404)
	if !strings.Contains(call("session", "GET", "", nil).Want(200).Body.String(), "unverified") {
		t.Fatal("missing tool must not pass")
	}
	first := receipt
	req["requested"] = map[string]int{"wall_ms": 120001, "cpu_ms": 10000, "memory_mib": 256}
	if retry := a.call("agent", "POST", "/intent-checks", req).Want(202).Map(); retry["check_id"] != first.ID || retry["budget"] != nil || retry["can_confirm"] != nil {
		t.Fatal(retry)
	}
	req["request_id"] = "two"
	a.call("agent", "POST", "/intent-checks", req).Want(202).JSON(&receipt)
	if receipt.Phase != "queued" || receipt.Digest != first.Digest || receipt.ID == first.ID {
		t.Fatal(receipt)
	}
	list := func(query string) []any {
		r := a.request("session", "GET", "/baseline/intent-checks?"+query, nil, nil)
		return testutil.Call(t, a.route.ServeHTTP, r).Want(200).Map()["items"].([]any)
	}
	if items := list("cursor=" + receipt.ID); len(items) != 1 || items[0].(map[string]any)["check_id"] != first.ID || len(list("issue_id="+a.task)) != 0 {
		t.Fatal(items)
	}
	call("session", "POST", "/confirm", map[string]any{"action": "approve", "input_sha256": receipt.Digest}).Want(404)
	waitIntent(t, a.project, 2)
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": nil}).Want(200)
	wantBaselineWikiCode(t, a.call("agent", "POST", "/intent-checks", req), 403, "wiki_agent_epoch_stale")
	waitIntent(t, a.project, 0)
}

func intentDeliveryFixture(t *testing.T) (baselineWikiFixture, string) {
	t.Helper()
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	intentCleanup(t, f.project)
	a := bindWikiAgent(t, f)
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": nil}).Want(200)
	issue := dbfx.Issue(t, "Intent delivery", testutil.Cols{"project_id": f.project, "status": "todo"})
	linkMergedGitHubPRForTest(t, issue, "intent-delivery")
	var pr string
	dbfx.QueryRow(t, "SELECT pull_request_id FROM issue_pull_request WHERE issue_id=$1", issue).Scan(&pr)
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1,base_sha=$3 WHERE id=$2", strings.Repeat("a", 40), pr, strings.Repeat("b", 40))
	issueBaselineTestRequest(env, "session", "POST", issue, issueBaselineTestBody(env, "follows", "", env.target)).Want(200)
	waitIntent(t, f.project, 0)
	return f, pr
}

func TestIntentDeliveryAfterCommit(t *testing.T) {
	t.Setenv(replay.SocketEnv, "")
	f, pr := intentDeliveryFixture(t)
	body := "## [BR-1] One\nPolicy" + localActivation(t)
	f.fullWrite("session", "rules", 3, body)
	waitIntent(t, f.project, 1)
	f.tryWrite("session", "rules", map[string]any{"base_revision_number": 2, "content_markdown": "conflict"}).Want(409)
	f.tryWrite("session", "rules", map[string]any{"base_revision_number": 4, "content_markdown": strings.Replace(body, "Policy", "Different policy", 1), "edit_kind_hint": "fact_sync"}).Want(200)
	waitIntent(t, f.project, 2)
	f.tryRollback("session", "rules", map[string]any{"base_revision_number": 5, "revision_number": 4, "content_only": true}).Want(201)
	waitIntent(t, f.project, 3)
	dbfx.Exec(t, "UPDATE github_pull_request SET base_sha=$1 WHERE id=$2", strings.Repeat("c", 40), pr)
	for range 2 {
		testHandler.checkReviewSnapshot(t.Context(), parseUUID(testWorkspaceID), parseUUID(pr))
	}
	waitIntent(t, f.project, 4)
	var first string
	dbfx.QueryRow(t, "SELECT id FROM project_intent_check WHERE project_id=$1 ORDER BY created_at LIMIT 1", f.project).Scan(&first)
	response := testutil.Call(t, testHandler.wikiAgent(testHandler.readIntent), f.request("member", "GET", "/baseline/intent-checks/"+first, nil, map[string]string{"checkId": first})).Want(200)
	if !strings.Contains(response.Body.String(), `"validity":["stale_patch","stale_contract"]`) {
		t.Fatal(response.Body)
	}

	// The recovery probe must not hold the project write lock.
	probed := make(chan error, 1)
	serveIntentVerifier(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, err := testPool.Exec(r.Context(), "SELECT id FROM project WHERE id=$1 FOR UPDATE NOWAIT", f.project)
		probed <- err
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	testHandler.checkReviewSnapshot(t.Context(), parseUUID(testWorkspaceID), parseUUID(pr))
	select {
	case err := <-probed:
		if err != nil {
			t.Fatal(err)
		}
	default:
		t.Fatal("no recovery probe")
	}
}

func renamedIntent(t *testing.T) replay.Input {
	t.Helper()
	in, _ := freezeIntent(strings.ReplaceAll(activationSection(t), `"APB"`, `"schedule-4"`))
	return in
}

func intentSample(t *testing.T) (replay.Input, []replay.Evaluation, replay.Readings) {
	t.Helper()
	in := renamedIntent(t)
	in.Lanes = []string{"implementation"}
	in.Policies = []string{*in.Policy}
	r := replay.Readings{Versions: map[string]replay.Versions{}}
	var evals []replay.Evaluation
	for _, trace := range in.Scenario.Traces {
		id, order := trace.ID, strings.Join(trace.Events, "")
		r.Versions[id] = replay.Versions{Basis: "old", Target: "new"}
		e := replay.Evaluation{Policy: *in.Policy, Trace: id}
		for j, event := range order {
			value := 0
			version := "old"
			if strings.Contains(order[:j+1], "A") && strings.IndexByte(order, 'P') < strings.IndexByte(order, 'A') {
				value = 1
				version = "new"
			}
			e.Steps = append(e.Steps, replay.Step{Step: j + 1, Event: string(event), Expected: []int{value}})
			r.Observations = append(r.Observations, replay.Observation{Trace: id, Step: j + 1, Version: version})
		}
		evals = append(evals, e)
	}
	return in, evals, r
}

func checkIntentReadings(t *testing.T, in replay.Input, e []replay.Evaluation, r replay.Readings) {
	t.Helper()
	got := replay.Compare(in, e, r, true)
	if len(got) != 6 {
		t.Fatal(got)
	}
	for _, f := range got {
		if f.Status != "in_scope_pass" {
			t.Fatal(f)
		}
	}
	negative, ok := replay.ActivationControl(in, e)
	if !ok || negative.Trace != "schedule-4" || negative.Source != "injected" || negative.Diff.Step != 3 || negative.Diff.Event != "B" {
		t.Fatal(negative)
	}
	r.Observations[11].Version = r.Versions[negative.Trace].Target
	got = replay.Compare(in, e, r, true)
	if got[3].Status != "mismatch" || !reflect.DeepEqual(*got[3].Diff, replay.Diff{Step: 3, Event: "B", Expected: []int{0}, Actual: 1}) {
		t.Fatal(got)
	}
	r.Observations = r.Observations[:17]
	if replay.Compare(in, e, r, true)[0].Status != "unverified" {
		t.Fatal("partial observations passed")
	}
}

func TestIntentCompare(t *testing.T) {
	in, e, r := intentSample(t)
	if replay.Collection(replay.Patch{}, in.Manifest, "test") == "" {
		t.Fatal("renamed trace lost collection key")
	}
	traces := in.Scenario.Traces
	original := traces[3]
	for _, bad := range []replay.Trace{
		{Events: original.Events},
		{ID: traces[0].ID, Events: original.Events},
		{ID: original.ID, Events: traces[0].Events},
	} {
		traces[3] = bad
		if replay.Collection(replay.Patch{}, in.Manifest, "test") != "" {
			t.Fatal("accepted missing ID, duplicate ID or duplicate order", bad)
		}
		traces[3] = original
	}
	if replay.Compare(in, e, r, false)[0].Status != "unverified" {
		t.Fatal("broken controls passed")
	}
	if replay.Compare(in, e[:5], r, true)[0].Status != "unverified" {
		t.Fatal("missing evaluation passed")
	}
	in.Lanes = []string{"design"}
	e[3].Counterexample = json.RawMessage(`["A","P","B"]`)
	e[3].Diff = &replay.Diff{Step: 3, Event: "B", Expected: []int{0}, Actual: 1}
	if got := replay.Compare(in, e, r, true); len(got) != 6 || got[3].Status != "counterexample" {
		t.Fatal(got)
	}
	in.Lanes = []string{"implementation"}
	e[3].Counterexample = nil
	e[3].Diff = nil
	in.Scenario.Defs["B"] = []byte(`{"kind":"done","issue":"B","expected":1}`)
	if err := replay.Prepare(t.TempDir(), "", "", in.Manifest); err == nil {
		t.Fatal("expected values reached adapter")
	}
	checkIntentReadings(t, in, e, r)
}

// Run only against a trusted source tree and an explicit disposable test
// cluster. The production collector never launches product code on the host.
func TestIntentIsolatedReplay(t *testing.T) {
	dsn := os.Getenv("INTENT_TEST_POSTGRES")
	if dsn == "" {
		t.Skip("set INTENT_TEST_POSTGRES for the isolated overlay test")
	}
	root := os.Getenv("INTENT_TEST_SERVER")
	if root == "" {
		root = filepath.Join("..", "..")
	}
	root, err := filepath.Abs(root)
	if err != nil {
		t.Fatal(err)
	}
	in, e, _ := intentSample(t)
	t.Chdir(root)
	pool := testutil.IsolatedDB(t, dsn)
	dir := t.TempDir()
	if err = replay.Prepare(dir, root, dir, in.Manifest); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(dir, "result.json")
	cmd := exec.CommandContext(t.Context(), "go", "test", "-vet=off", "-overlay="+filepath.Join(dir, "overlay.json"), "-count=1", "-run", "TestIntentObservation", "./internal/handler")
	cmd.Env = append(os.Environ(), "DATABASE_URL="+pool.Config().ConnString(), "INTENT_INPUT="+filepath.Join(dir, "events.json"), "INTENT_OUTPUT="+out)
	if data, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%s: %v", data, err)
	}
	raw, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	var r replay.Readings
	if json.Unmarshal(raw, &r) != nil {
		t.Fatal("malformed observations")
	}
	values, ok := r.Values(in.Scenario.Traces)
	if !ok {
		t.Fatal("invalid readings")
	}
	t.Log(values)
	checkIntentReadings(t, in, e, r)
}

func TestIntentRebindAfterCommit(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	intentCleanup(t, f.project)
	dbfx.Cleanup(t, "DELETE FROM project_baseline_impact_action WHERE project_id=$1", f.project)
	id := dbfx.Issue(t, "Implement policy", testutil.Cols{"project_id": f.project, "status": "todo"})
	linkMergedGitHubPRForTest(t, id, "intent-pending")
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1,base_sha=$2 WHERE id IN (SELECT pull_request_id FROM issue_pull_request WHERE issue_id=$3)", strings.Repeat("c", 40), strings.Repeat("d", 40), id)
	issueBaselineTestRequest(env, "session", "POST", id, issueBaselineTestBody(env, "follows", "", env.target)).Want(200)
	f.tryWrite("admin", "rules", map[string]any{"base_revision_number": 3, "content_markdown": "## [BR-1] One\nProposed" + localActivation(t), "draft_clause_keys": []string{"BR-1"}}).Want(200)
	dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND version_state='draft'", env.clause).Scan(&env.target)
	env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{id}})
	plan := f.impactPlan(3, 4)
	if len(plan.Actions) != 1 {
		t.Fatal(plan)
	}
	waitIntent(t, f.project, 0)
	for range 2 {
		f.apply(plan).Want(200)
	}
	waitIntent(t, f.project, 1)
	if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE issue_id=$1 AND contract->'origin'->>'clause_version_id'=$2", id, env.target) != 1 {
		t.Fatal("wrong pending version")
	}
}

func TestIntentConcurrentRetry(t *testing.T) {
	a := newWikiAgentFixture(t)
	intentCleanup(t, a.project)
	testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
	a.start()
	req := map[string]any{"schema": "intent.v1", "request_id": "retry", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "lanes": []string{"design"}}
	responses := make(chan *testutil.Response, 2)
	for range 2 {
		go func() { responses <- a.call("agent", "POST", "/intent-checks", req) }()
	}
	first, second := (<-responses).Want(202).Map(), (<-responses).Want(202).Map()
	if first["check_id"] != second["check_id"] {
		t.Fatal(first, second)
	}
	if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE project_id=$1", a.project) != 1 {
		t.Fatal("duplicate check")
	}
	waitIntent(t, a.project, 1)
	a.disable()
	id := first["check_id"].(string)
	reqRead := a.request("session", "GET", "/baseline/intent-checks/"+id, nil, map[string]string{"checkId": id})
	if got := testutil.Call(t, testHandler.wikiAgent(testHandler.readIntent), reqRead).Want(200).Text(); !strings.Contains(got, `"validity":["engineering_disabled"]`) || strings.Contains(got, "recompare") {
		t.Fatal(got)
	}
}

func checkIntentValidity(t *testing.T, f baselineWikiFixture, id string, stale bool) {
	t.Helper()
	var out struct {
		Validity []string
		Recovery string `json:"recovery_action"`
	}
	req := f.request("session", "GET", "/baseline/intent-checks/"+id, nil, map[string]string{"checkId": id})
	testutil.Call(t, testHandler.wikiAgent(testHandler.readIntent), req).Want(200).JSON(&out)
	if stale {
		if len(out.Validity) != 1 || out.Validity[0] != "stale_contract" || out.Recovery != "recompare" {
			t.Fatal(out)
		}
	} else if out.Validity == nil || len(out.Validity) != 0 || out.Recovery != "" {
		t.Fatal(out)
	}
}

func TestIntentTerminalBinding(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	intentCleanup(t, f.project)
	f.fullWrite("session", "rules", 3, "## [BR-1] One\nPolicy"+localActivation(t))
	dbfx.QueryRow(t, "SELECT effective_version_id FROM project_baseline_clause WHERE id=$1", env.clause).Scan(&env.target)
	issue := dbfx.Issue(t, "Closed delivery", testutil.Cols{"project_id": f.project, "status": "todo"})
	linkMergedGitHubPRForTest(t, issue, "intent-closed")
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1,base_sha=$2 WHERE id IN (SELECT pull_request_id FROM issue_pull_request WHERE issue_id=$3)", strings.Repeat("a", 40), strings.Repeat("b", 40), issue)
	issueBaselineTestRequest(env, "session", "POST", issue, issueBaselineTestBody(env, "follows", "", env.target)).Want(200)
	waitIntent(t, f.project, 1)
	var id string
	dbfx.QueryRow(t, "SELECT id FROM project_intent_check WHERE issue_id=$1", issue).Scan(&id)
	for _, status := range []string{"done", "cancelled"} {
		dbfx.Exec(t, "UPDATE issue SET status=$1 WHERE id=$2", status, issue)
		checkIntentValidity(t, f, id, false)
	}
	f.fullWrite("session", "rules", 4, "## [BR-1] One\nNext policy"+localActivation(t))
	checkIntentValidity(t, f, id, false)
	waitIntent(t, f.project, 1)
}

func TestIntentSavedClauseValidity(t *testing.T) {
	a := newWikiAgentFixture(t)
	intentCleanup(t, a.project)
	testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
	a.start()
	t.Setenv("VDMJ_JAR", "")
	body := "## [BR-4] Delivery\nOriginal" + localActivation(t) + "\n### [BR-5] Child\nKeep"
	a.fullWrite("session", "rules", 1, body)
	req := map[string]any{"schema": "intent.v1", "request_id": "saved", "page_slug": "rules", "section": "BR-4", "revision_number": 2, "lanes": []string{"design"}}
	saved := a.call("agent", "POST", "/intent-checks", req).Want(202).Map()
	id := saved["check_id"].(string)
	req["request_id"], req["candidate_markdown"] = "draft", localActivation(t)
	draft := a.call("agent", "POST", "/intent-checks", req).Want(202).Map()
	waitIntent(t, a.project, 2)
	body = strings.Replace(body, "Keep", "Updated child", 1)
	a.fullWrite("session", "rules", 2, body)
	checkIntentValidity(t, a.baselineWikiFixture, id, false)
	checkIntentValidity(t, a.baselineWikiFixture, draft["check_id"].(string), true)
	req["revision_number"] = 3
	wantBaselineWikiCode(t, a.call("agent", "POST", "/intent-checks", req), 409, "intent_request_conflict")
	delete(req, "candidate_markdown")
	req["request_id"] = "saved"
	if got := a.call("agent", "POST", "/intent-checks", req).Want(202).Map(); got["check_id"] != id {
		t.Fatal("unchanged saved clause lost its receipt", got)
	}
	body = strings.Replace(body, "Original", "**Original**", 1)
	a.tryWrite("session", "rules", map[string]any{"base_revision_number": 3, "content_markdown": body, "edit_kind_hint": "editorial"}).Want(200)
	checkIntentValidity(t, a.baselineWikiFixture, id, false)
	a.fullWrite("session", "rules", 4, strings.Replace(body, "**Original**", "New obligation", 1))
	checkIntentValidity(t, a.baselineWikiFixture, id, true)
}

func TestIntentInvestigationPatch(t *testing.T) {
	a := newWikiAgentFixture(t)
	intentCleanup(t, a.project)
	testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
	a.start()
	other := dbfx.Project(t, "Other project")
	foreign := dbfx.Issue(t, "Foreign", testutil.Cols{"project_id": other})
	issue := dbfx.Issue(t, "Local", testutil.Cols{"project_id": a.project})
	head := strings.Repeat("b", 40)
	patch := map[string]any{"issue_id": foreign, "commit_sha": head}
	req := map[string]any{"schema": "intent.v1", "request_id": "patch", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "lanes": []string{"implementation"}, "patch_ref": patch, "candidate_markdown": localActivation(t)}
	dbfx.Insert(t, "project_resource", testutil.Cols{"project_id": a.project, "workspace_id": testWorkspaceID, "resource_type": "github_repo", "resource_ref": `{"url":"https://github.com/owner/repo"}`, "position": 0})
	a.call("agent", "POST", "/intent-checks", req).Want(404)
	linkMergedGitHubPRForTest(t, issue, "intent-patch")
	var pr string
	dbfx.QueryRow(t, "SELECT pull_request_id FROM issue_pull_request WHERE issue_id=$1", issue).Scan(&pr)
	dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1 WHERE id=$2", strings.Repeat("a", 40), pr)
	patch["issue_id"], patch["pull_request_id"] = issue, pr
	wantBaselineWikiCode(t, a.call("agent", "POST", "/intent-checks", req), 409, "stale_patch")
	delete(patch, "pull_request_id")
	got := a.call("agent", "POST", "/intent-checks", req).Want(202).Map()
	waitIntent(t, a.project, 1)
	var raw []byte
	dbfx.QueryRow(t, "SELECT patch FROM project_intent_check WHERE id=$1", got["check_id"]).Scan(&raw)
	var frozen replay.Patch
	if json.Unmarshal(raw, &frozen) != nil || frozen != (replay.Patch{Issue: issue, Repository: "owner/repo", Commit: head}) {
		t.Fatal(string(raw))
	}
	for _, path := range []string{other + "/wiki-agent/intent-checks", a.project + "/baseline/intent-checks/" + got["check_id"].(string) + "/confirm"} {
		r := newRequest("POST", "/api/projects/"+path, req)
		r.Header.Set("Authorization", "Bearer "+a.token)
		testutil.Call(t, middleware.Auth(testHandler.Queries, nil, nil)(a.route).ServeHTTP, r).Want(403)
	}
}

func TestIntentProbeRejectsSymlink(t *testing.T) {
	serveIntentVerifier(t, replay.Verifier())
	if _, err := replay.Probe(t.Context()); err != nil {
		t.Fatal(err)
	}
	socket := os.Getenv(replay.SocketEnv)
	link := socket + ".link"
	if err := os.Symlink(socket, link); err != nil {
		t.Fatal(err)
	}
	t.Setenv(replay.SocketEnv, link)
	if _, err := replay.Probe(t.Context()); err == nil {
		t.Fatal("connected via symlink")
	}
}

func TestIntentEvidenceShape(t *testing.T) {
	in, _ := freezeIntent(localActivation(t))
	row := db.ProjectIntentCheck{Input: intentJSON(in), Contract: []byte("{}")}
	t.Setenv(replay.SocketEnv, "")
	verifier := replay.Verifier()
	for _, reason := range []string{"verification_runtime_unavailable", "evaluation_failed"} {
		if reason == "evaluation_failed" {
			serveIntentVerifier(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/evaluate" {
					w.Header().Set("Intent-Request", "previous-attempt")
					w.Write([]byte(`{"controls":{"passed":true}}`))
					return
				}
				verifier.ServeHTTP(w, r)
			}))
		}
		rec := testHandler.executeIntent(t.Context(), row)
		var evidence intentEvidence
		if json.Unmarshal(rec.Evaluations, &evidence) != nil || evidence.Evaluations == nil || evidence.Comparisons == nil || evidence.Controls == nil || strings.Contains(string(rec.Evaluations), "tools") {
			t.Fatal(string(rec.Evaluations))
		}
		if !strings.Contains(string(rec.Findings), reason) || !strings.Contains(string(rec.Findings), "unverified") {
			t.Fatal(string(rec.Findings))
		}
	}
}

func activationSection(t *testing.T) string {
	t.Helper()
	body, err := os.ReadFile("../engineering/intentmodel/testdata/activation.md")
	if err != nil {
		t.Fatal(err)
	}
	// The candidate replaces a single section body, excluding its heading.
	_, section, _ := strings.Cut(string(body), "\n")
	return section
}

func TestIntentModelEvidence(t *testing.T) {
	if os.Getenv("VDMJ_JAR") == "" {
		t.Skip("set VDMJ_JAR to run the pinned model tools")
	}
	in := renamedIntent(t)
	in.Lanes = []string{"design"}
	row := db.ProjectIntentCheck{Input: intentJSON(in), Contract: intentJSON(intentContract{Policy: in.Policy, Policies: in.Policies, Spec: in.Spec, Events: in.Events})}
	serveIntentVerifier(t, replay.Verifier())
	rec := testHandler.executeIntent(t.Context(), row)
	var evidence intentEvidence
	if json.Unmarshal(rec.Evaluations, &evidence) != nil || len(evidence.Evaluations) != 12 || len(evidence.Comparisons) != 3 || !strings.Contains(string(rec.Findings), "in_scope_pass") || !strings.Contains(string(rec.Tools), "vdmj") {
		t.Fatal(string(rec.Evaluations), string(rec.Findings), string(rec.Tools))
	}
	if negative, ok := replay.ActivationControl(in, evidence.Evaluations); !ok || negative.Trace != "schedule-4" {
		t.Fatal(negative)
	}
}

func TestIntentRejectClientEvidence(t *testing.T) {
	a := newWikiAgentFixture(t)
	intentCleanup(t, a.project)
	testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
	a.start()
	req := map[string]any{"schema": "intent.v1", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "lanes": []string{"design"}}
	for _, tc := range []struct{ key, before, extra string }{
		{"trace", `"events":`, `"expected":[0,0,1],`},
		{"scenario", `"traces":`, `"observations":[],`},
		{"manifest", `"schema":`, `"spec_sha256":"signed",`},
		{"fixture", `"initial":{`, `"expected":1,`},
		{"event", `"kind":"done"`, `"expected":1,`},
		{"control", `"positive":`, `"passed":true,`},
		{"sampling", `"traces":`, `"quint":{"status":"in_scope_pass"},`},
	} {
		req["request_id"] = tc.key
		req["candidate_markdown"] = strings.Replace(localActivation(t), tc.before, tc.extra+tc.before, 1)
		wantBaselineWikiCode(t, a.call("agent", "POST", "/intent-checks", req), 422, "invalid_intent_request")
	}
	if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE project_id=$1", a.project) != 0 {
		t.Fatal("rejected evidence queued a check")
	}
}

func intentReplayFixture(t *testing.T, project, output string) (dir, head, tree string) {
	t.Helper()
	if _, err := os.Stat("/bin/sh"); err != nil {
		t.Skip("requires a POSIX shell")
	}
	dir = t.TempDir()
	repo := filepath.Join(dir, testWorkspaceID, project, replay.Digest([]byte("owner/repo")))
	if err := os.MkdirAll(filepath.Dir(repo), 0755); err != nil {
		t.Fatal(err)
	}
	git := func(args ...string) string {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), "git", args...)
		cmd.Dir = dir
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatal(err, string(out))
		}
		return strings.TrimSpace(string(out))
	}
	git("init", "--separate-git-dir", repo)
	if err := os.WriteFile(filepath.Join(dir, "server"), []byte("test"), 0644); err != nil {
		t.Fatal(err)
	}
	git("add", "server")
	tree = git("write-tree")
	head = git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit-tree", tree, "-m", "test")
	script := `#!/bin/sh
echo "$1" >> "$MULTICA_INTENT_MIRRORS/actions"
[ "$1" = run ] || exit 0
` + output
	if err := os.WriteFile(filepath.Join(dir, "podman"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	t.Setenv("VDMJ_JAR", "")
	serveIntentVerifier(t, replay.Verifier())
	t.Setenv("MULTICA_INTENT_MIRRORS", dir)
	t.Setenv("MULTICA_INTENT_IMAGE", "fixture@sha256:"+strings.Repeat("f", 64))
	return dir, head, tree
}

func TestIntentArchiveCommit(t *testing.T) {
	in, _, readings := intentSample(t)
	output := intentJSON(replay.Capture{Readings: readings, Used: replay.Resources{DB: 1}})
	_, head, tree := intentReplayFixture(t, testWorkspaceID, "echo '"+string(output)+"'")
	rt, err := replay.Probe(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	attempt := replay.Attempt{Runtime: rt, Token: "test"}
	collect := func(sha string) (replay.Capture, error) {
		return attempt.Collect(t.Context(), testWorkspaceID, testWorkspaceID, replay.Patch{Repository: "owner/repo", Commit: sha}, in.Manifest)
	}
	if _, err := collect(tree); err == nil || err.Error() != "unexpected_archive_commit" {
		t.Fatal("tree accepted as commit", err)
	}
	if got, err := collect(head); err != nil || got.Commit != head || !reflect.DeepEqual(got.Readings, readings) {
		t.Fatal(got, err)
	}
}

func TestIntentFailedReplayRetry(t *testing.T) {
	body := activationSection(t)
	for _, tc := range []struct{ name, script, failure string }{
		{"nonzero", `echo '{"used":{"cpu_ms":5,"memory_mib":10,"db_runs":1}}'; exit 1`, "isolated_replay_failed"},
		{"invalid output", `echo '{"used":{"cpu_ms":0,"memory_mib":0,"db_runs":0}}'`, "invalid_fixture_output"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newWikiAgentFixture(t)
			intentCleanup(t, a.project)
			testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
			a.start()
			issue := dbfx.Issue(t, "Replay", testutil.Cols{"project_id": a.project})
			dbfx.Insert(t, "project_resource", testutil.Cols{"project_id": a.project, "workspace_id": testWorkspaceID, "resource_type": "github_repo", "resource_ref": `{"url":"https://github.com/owner/repo"}`, "position": 0})
			dir, head, _ := intentReplayFixture(t, a.project, tc.script)
			legacyRequest := replay.Resources{Wall: 1, CPU: 1, Memory: 1, DB: 8}
			req := map[string]any{"schema": "intent.v1", "request_id": "first", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "lanes": []string{"implementation"}, "candidate_markdown": body, "patch_ref": map[string]string{"issue_id": issue, "commit_sha": head}, "requested": legacyRequest}
			a.call("agent", "POST", "/intent-checks", req).Want(202)
			waitIntent(t, a.project, 1)
			req["request_id"] = "second"
			delete(req, "requested")
			got := a.call("agent", "POST", "/intent-checks", req).Want(202).Map()
			waitIntent(t, a.project, 2)
			if log, err := os.ReadFile(filepath.Join(dir, "actions")); err != nil || string(log) != "run\nrm\nrun\nrm\n" {
				t.Fatal(err, string(log))
			}
			var out struct {
				Results []struct {
					Tools        map[string]any
					Findings     []replay.Finding
					Observations []replay.Observation
				}
			}
			r := a.request("session", "GET", "/baseline/intent-checks/"+got["check_id"].(string), nil, nil)
			testutil.Call(t, a.route.ServeHTTP, r).Want(200).JSON(&out)
			if len(out.Results) != 1 || len(out.Results[0].Observations) != 0 || len(out.Results[0].Findings) != 1 || out.Results[0].Findings[0].Status != "unverified" {
				t.Fatal(out.Results)
			}
			if tools := out.Results[0].Tools; tools["collection_usage"] != "unavailable" || tools["wall_ms"] == nil || tools["collection_error"] != tc.failure {
				t.Fatal(tools)
			}
		})
	}
}

func localActivation(t *testing.T) string {
	t.Helper()
	body, _, _ := strings.Cut(activationSection(t), "```quint")
	body = strings.Replace(body, ",\n    \"quint\":{\"max_steps\":3,\"max_samples\":200,\"seed\":1888}", "", 1)
	return strings.Replace(body, `["design","implementation"]`, `["design"]`, 1)
}

func TestIntentToolRecovery(t *testing.T) {
	jar := os.Getenv("VDMJ_JAR")
	if jar == "" {
		t.Skip("set VDMJ_JAR to test recovery with the pinned model tool")
	}
	serveIntentVerifier(t, replay.Verifier())
	body := strings.Replace(localActivation(t), `"traces":`, `"quint":null,"traces":`, 1)
	t.Setenv("VDMJ_JAR", "")
	f, pr := intentDeliveryFixture(t)
	f.fullWrite("session", "rules", 3, "## [BR-1] One\n"+body)
	a := newWikiAgentFixture(t)
	intentCleanup(t, a.project)
	testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
	a.start()
	// A private, PR-free alternative incorrectly lets B trigger approval.
	const done = "<DoneA> in set elems events(1,...,i)"
	candidate := strings.Replace(body, done, done+" and (events(2) <> <ApproveA> or i = 3)", 1)
	req := map[string]any{"schema": "intent.v1", "request_id": "model", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "candidate_markdown": candidate, "lanes": []string{"design"}}
	investigate := func() { a.call("agent", "POST", "/intent-checks", req).Want(202) }
	investigate()
	repeat := func() {
		investigate()
		testHandler.checkReviewSnapshot(t.Context(), parseUUID(testWorkspaceID), parseUUID(pr))
	}
	check := func(attempts int, reason string) {
		t.Helper()
		for _, project := range []string{a.project, f.project} {
			waitIntent(t, project, attempts)
			if dbfx.Count(t, `SELECT count(*) FROM project_intent_check c JOIN project_intent_result r ON r.check_id=c.id
				WHERE c.project_id=$1 AND c.phase='finished' AND r.attempt=$2
				AND COALESCE(r.evaluations->>'reason','')=$3 AND ($2=1 OR r.findings @> '[{"status":"in_scope_pass"}]')`, project, attempts, reason) != 1 {
				t.Fatalf("expected finished attempt %d with reason %q in project %s", attempts, reason, project)
			}
		}
	}
	check(1, "vdmj_4.7.0_unavailable")
	repeat()
	check(1, "vdmj_4.7.0_unavailable")
	t.Setenv("VDMJ_JAR", jar)
	repeat()
	check(2, "")
	repeat()
	check(2, "")
	if dbfx.Count(t, `SELECT count(*) FROM project_intent_check c JOIN project_intent_result r ON c.id=r.check_id
		WHERE c.project_id=$1 AND c.audience='turn' AND c.patch IS NULL
		AND r.findings @> '[{"lane":"design","status":"counterexample","trace_id":"APB","first_diff":{"step":3}}]'
		AND NOT r.findings @> '[{"lane":"implementation"}]'`, a.project) != 1 {
		t.Fatal("candidate must reproduce the third-step counterexample only in its investigation")
	}
}

func TestIntentWikiVersions(t *testing.T) {
	serveIntentVerifier(t, replay.Verifier())
	a := newWikiAgentFixture(t)
	intentCleanup(t, a.project)
	testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
	a.start()
	body, err := os.ReadFile("../engineering/intentmodel/testdata/refund.md")
	if err != nil {
		t.Fatal(err)
	}
	a.fullWrite("session", "rules", 1, "## [BR-4] Delivery\nOriginal\n## [RF-1] Refund\n"+string(body))
	model := testutil.Call(t, testHandler.readIntentModel, a.request("member", "GET", "/baseline/intent-model?page=rules&revision=2&section=RF-1", nil, nil)).Want(200)
	if model.Map()["schema"] != "intent.v2" {
		t.Fatal(model.Body)
	}
	req := map[string]any{"request_id": "saved", "page_slug": "rules", "revision_number": 2, "section": "RF-1", "lanes": []string{"design"}}
	post := func(schema string, status int) *testutil.Response {
		req["schema"] = schema
		return a.call("agent", "POST", "/intent-checks", req).Want(status)
	}
	post("intent.v3", 422)
	req["candidate_markdown"] = strings.Replace(string(body), `"initial":`, `"observations":[], "initial":`, 1)
	post("intent.v1", 422)
	delete(req, "candidate_markdown")
	if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE project_id=$1", a.project) != 0 {
		t.Fatal("invalid input queued a check")
	}
	check := func(n int, outer, actual string) {
		t.Helper()
		id := post(outer, 202).Map()["check_id"].(string)
		waitIntent(t, a.project, n)
		if post(actual, 202).Map()["check_id"] != id {
			t.Fatal("outer schema changed identity")
		}
		r := a.request("session", "GET", "/baseline/intent-checks/"+id, nil, nil)
		response := testutil.Call(t, a.route.ServeHTTP, r).Want(200)
		var report struct {
			Contract intentContract
			Results  []struct {
				Findings    []replay.Finding
				Evaluations intentEvidence
			}
		}
		response.JSON(&report)
		if report.Contract.Schema != actual || len(report.Results) != 1 {
			t.Fatal(response.Body)
		}
		if os.Getenv("VDMJ_JAR") != "" {
			result := report.Results[0]
			if result.Findings[0].Status != "in_scope_pass" || result.Findings[0].Source != "derived" {
				t.Fatal(response.Body)
			}
			if actual == "intent.v2" {
				if report.Contract.Spec != model.Map()["spec_sha256"] || report.Contract.Events != model.Map()["event_sha256"] || result.Evaluations.Evaluations[1].Steps[0].Expected[0] != 0 {
					t.Fatal(response.Body)
				}
			}
		}
	}
	check(1, "intent.v1", "intent.v2")
	req["request_id"], req["candidate_markdown"] = "draft", localActivation(t)
	check(2, "intent.v2", "intent.v1")
}

func TestIntentInterruptedDelivery(t *testing.T) {
	f, pr := intentDeliveryFixture(t)
	f.fullWrite("session", "rules", 3, "## [BR-1] One\nPolicy"+localActivation(t))
	waitIntent(t, f.project, 1)
	var id string
	dbfx.QueryRow(t, `UPDATE project_intent_check SET phase='running',budget=budget || '{"decision":{"action":"approve"}}' WHERE project_id=$1 RETURNING id`, f.project).Scan(&id)
	q, ctx := testHandler.Queries, t.Context()
	old, err := q.GetIntentCheck(ctx, db.GetIntentCheckParams{WorkspaceID: parseUUID(testWorkspaceID), ProjectID: parseUUID(f.project), ID: parseUUID(id)})
	if err != nil {
		t.Fatal(err)
	}
	f.disable()
	testHandler.checkReviewSnapshot(ctx, old.WorkspaceID, parseUUID(pr))
	waitIntent(t, f.project, 1)
	f.enable()
	// Simulate a new worker having claimed the same identity before the
	// previous attempt returns. Phase alone cannot distinguish the two.
	if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE id=$1 AND phase='cancelled'", id) != 1 {
		t.Fatal("old attempt still active")
	}
	testHandler.checkReviewSnapshot(ctx, old.WorkspaceID, parseUUID(pr))
	waitIntent(t, f.project, 2)
	if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE id=$1 AND budget ? 'decision'", id) != 1 {
		t.Fatal("rewrote historical decision")
	}
	dbfx.Exec(t, "UPDATE project_intent_check SET phase='running' WHERE id=$1", id)
	if _, err = intentPhase(ctx, q, old, "finished"); err != pgx.ErrNoRows {
		t.Fatal("late completion", err)
	}
}

// Recreate pre-upgrade identifiers independently of current digest construction.
func oldIntentReceipt(t *testing.T, project, id, phase string, requested replay.Resources) string {
	t.Helper()
	row, err := testHandler.Queries.GetIntentCheck(t.Context(), db.GetIntentCheckParams{WorkspaceID: parseUUID(testWorkspaceID), ProjectID: parseUUID(project), ID: parseUUID(id)})
	if err != nil {
		t.Fatal(err)
	}
	var c intentContract
	var in replay.Input
	if json.Unmarshal(row.Contract, &c) != nil || json.Unmarshal(row.Input, &in) != nil {
		t.Fatal("invalid fixture")
	}
	var patch []byte
	if row.Patch != nil {
		var p replay.Patch
		if err := json.Unmarshal(row.Patch, &p); err != nil {
			t.Fatal(err)
		}
		patch = intentJSON(p)
	}
	identity := []any{
		row.Scene, row.Audience, row.TaskID, row.OriginatorUserID, row.BindingEpoch,
		c.Snapshot, c.Origin.Clause, c.Origin.Semantic, c.Origin.Candidate, c.Origin.Proposal,
		c.Spec, c.Events, in.Lanes, c.Policy, patch, requested,
	}
	if c.Origin.Base != 0 {
		identity = append(identity, c.Origin.Base)
	}
	digest := replay.Hash(identity)
	history := map[string]any{"requested": requested, "scope": row.Audience, "exceeded": []string{"task.wall_ms"}}
	if phase == "denied" {
		history["decision"] = map[string]any{"action": "deny", "input_sha256": digest}
	}
	dbfx.Exec(t, "DELETE FROM project_intent_result WHERE check_id=$1", id)
	dbfx.Exec(t, `UPDATE project_intent_check SET phase=$2, budget=$3, input_sha256=$4, request_key=CASE WHEN audience='project' THEN $4 ELSE request_key END WHERE id=$1`, id, phase, intentJSON(history), digest)
	return digest
}

func TestIntentReadOnlyInvestigation(t *testing.T) {
	a := newWikiAgentFixture(t)
	intentCleanup(t, a.project)
	testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
	a.start()
	t.Setenv("VDMJ_JAR", "")
	req := map[string]any{"schema": "intent.v1", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "lanes": []string{"design"}, "request_id": "original", "candidate_markdown": localActivation(t)}
	post := func() map[string]any { return a.call("agent", "POST", "/intent-checks", req).Want(202).Map() }
	id := post()["check_id"].(string)
	waitIntent(t, a.project, 1)
	digest := oldIntentReceipt(t, a.project, id, "pending_confirmation", replay.Resources{Wall: 120001, CPU: 10000, Memory: 512})
	get := func(user, path string) *testutil.Response {
		return testutil.Call(t, a.route.ServeHTTP, a.request(user, "GET", "/baseline/intent-checks"+path, nil, nil))
	}
	get("admin", "/"+id).Want(404)
	if len(get("admin", "").Want(200).Map()["items"].([]any)) != 0 {
		t.Fatal("private request leaked to a decider")
	}
	r := get("session", "/"+id).Want(200).Map()["receipt"].(map[string]any)
	if r["reason"] != "budget_exceeded" || r["recovery_action"] != "new_request" || r["budget"] == nil || r["can_confirm"] != nil {
		t.Fatal(r)
	}
	req["requested"] = map[string]int{"wall_ms": 1}
	if got := post(); got["check_id"] != id || got["input_sha256"] != digest || got["phase"] != "pending_confirmation" {
		t.Fatal(got)
	}
	req["candidate_markdown"] = localActivation(t) + "\nNew text"
	wantBaselineWikiCode(t, a.call("agent", "POST", "/intent-checks", req), 409, "intent_request_conflict")
	req["candidate_markdown"] = localActivation(t)
	req["request_id"] = "fresh"
	if next := post(); next["check_id"] == id || next["phase"] != "queued" || next["budget"] != nil {
		t.Fatal(next)
	}
	waitIntent(t, a.project, 1)
	a.disable()
	if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE id=$1 AND phase='pending_confirmation' AND input_sha256=$2", id, digest) != 1 || dbfx.Count(t, "SELECT count(*) FROM project_intent_result WHERE check_id=$1", id) != 0 {
		t.Fatal("history changed")
	}
}

func TestIntentReadOnlyDelivery(t *testing.T) {
	for _, phase := range []string{"pending_confirmation", "denied"} {
		t.Run(phase, func(t *testing.T) {
			f, pr := intentDeliveryFixture(t)
			t.Setenv("VDMJ_JAR", "")
			f.fullWrite("session", "rules", 3, "## [BR-1] One\n"+localActivation(t))
			waitIntent(t, f.project, 1)
			var id string
			dbfx.QueryRow(t, "SELECT id FROM project_intent_check WHERE project_id=$1", f.project).Scan(&id)
			digest := oldIntentReceipt(t, f.project, id, phase, replay.Resources{Wall: 30000, CPU: 60000, Memory: 1024})
			schedule := func() { testHandler.checkReviewSnapshot(t.Context(), parseUUID(testWorkspaceID), parseUUID(pr)) }
			schedule()
			if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE project_id=$1", f.project) != 1 {
				t.Fatal("unchanged delivery created another check")
			}
			read := func(who string) map[string]any {
				r := f.request(who, "GET", "/baseline/intent-checks/"+id, nil, map[string]string{"checkId": id})
				return testutil.Call(t, testHandler.wikiAgent(testHandler.readIntent), r).Want(200).Map()["receipt"].(map[string]any)
			}
			receipt := read("session")
			if receipt["phase"] != phase || receipt["recovery_action"] != "new_delivery_event" {
				t.Fatal(receipt)
			}
			if phase == "denied" && (receipt["budget"].(map[string]any)["decision"] == nil || read("member")["budget"].(map[string]any)["decision"] != nil) {
				t.Fatal(receipt)
			}
			dbfx.Exec(t, "UPDATE github_pull_request SET head_sha=$1 WHERE id=$2", strings.Repeat("f", 40), pr)
			schedule()
			waitIntent(t, f.project, 1)
			if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE id=$1 AND phase=$3 AND request_key=$2 AND input_sha256=$2", id, digest, phase) != 1 || dbfx.Count(t, "SELECT count(*) FROM project_intent_result WHERE check_id=$1", id) != 0 {
				t.Fatal("historical delivery was changed")
			}
		})
	}
}

func TestIntentCancelledEvidence(t *testing.T) {
	in, _, _ := intentSample(t)
	in.Lanes = []string{"design"}
	row := db.ProjectIntentCheck{Input: intentJSON(in), Contract: []byte("{}")}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	expired, stop := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
	defer stop()
	for _, interrupted := range []context.Context{ctx, expired} {
		rec := testHandler.executeIntent(interrupted, row)
		var findings []replay.Finding
		if json.Unmarshal(rec.Findings, &findings) != nil || len(findings) != 1 || findings[0].Status != "unverified" || findings[0].Reason != "timeout_or_cancelled" || rec.CollectionSha256.Valid {
			t.Fatal(interrupted.Err(), string(rec.Findings))
		}
	}
}

func TestIntentMultipleRequests(t *testing.T) {
	if os.Getenv("VDMJ_JAR") == "" {
		t.Skip("requires the pinned VDMJ jar")
	}
	serveIntentVerifier(t, replay.Verifier())
	a := newWikiAgentFixture(t)
	intentCleanup(t, a.project)
	testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
	a.start()
	req := map[string]any{"schema": "intent.v1", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "lanes": []string{"design"}, "candidate_markdown": localActivation(t)}
	ids := []string{"A", "B", "C", "D", "E", "F"}
	for i, id := range ids {
		req["request_id"] = id
		if i == 1 {
			req["requested"] = replay.Resources{Wall: 1, CPU: 1, Memory: 1, DB: 8}
		}
		check := a.call("agent", "POST", "/intent-checks", req).Want(202).Map()
		if check["phase"] != "queued" || check["budget"] != nil || check["can_confirm"] != nil {
			t.Fatal(check)
		}
		delete(req, "requested")
		waitIntent(t, a.project, i+1)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM project_intent_check c JOIN project_intent_result r ON r.check_id=c.id
		WHERE c.project_id=$1 AND c.phase='finished' AND c.budget='{}' AND r.attempt=1
		AND r.findings @> '[{"status":"in_scope_pass"}]' AND r.tools ? 'wall_ms'
		AND r.tools->'model'->'used' ?& array['cpu_ms','memory_mib']`, a.project); n != len(ids) {
		t.Fatalf("got %d completed checks with diagnostics for %d requests", n, len(ids))
	}
}

func serveIntentReceipts(t *testing.T, evals []replay.Evaluation, tools map[string]string, capture replay.Capture) {
	t.Helper()
	v := replay.Verifier()
	serveIntentVerifier(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/runtime" {
			v.ServeHTTP(w, r)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		w.Header().Set("Intent-Request", replay.Digest(raw))
		if r.URL.Path == "/collect" {
			json.NewEncoder(w).Encode(capture)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"evaluations": evals, "controls": map[string]bool{"passed": true}, "tools": tools})
	}))
}

func TestIntentReceipts(t *testing.T) {
	for _, tc := range []struct{ name, reason string }{
		{"valid", ""}, {"null quint", ""},
		{"spec_sha256", "invalid_model_receipt"}, {"event_sha256", "invalid_model_receipt"},
		{"vdmj", "invalid_model_receipt"}, {"quint", "invalid_model_receipt"},
		{"commit", "invalid_collection_receipt"}, {"missing step", "incomplete_fixture_readings"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in, evals, readings := intentSample(t)
			tools := map[string]string{"spec_sha256": in.Spec, "event_sha256": in.Events, "vdmj": "4.7.0", "quint": "0.35.1"}
			patch := replay.Patch{Commit: strings.Repeat("a", 40)}
			capture := replay.Capture{Commit: patch.Commit, Readings: readings, Used: replay.Resources{DB: 1}}
			switch tc.name {
			case "commit":
				capture.Commit = strings.Repeat("b", 40)
			case "missing step":
				capture.Readings.Observations = readings.Observations[1:]
			case "null quint":
				in.Scenario.Quint = json.RawMessage("null")
				delete(tools, "quint")
			case "spec_sha256", "event_sha256":
				tools[tc.name] = "unrelated"
			case "vdmj", "quint":
				delete(tools, tc.name)
			}
			serveIntentReceipts(t, evals, tools, capture)
			row := db.ProjectIntentCheck{Input: intentJSON(in), Contract: []byte("{}"), Patch: intentJSON(patch)}
			rec := testHandler.executeIntent(t.Context(), row)
			var got []replay.Finding
			if err := json.Unmarshal(rec.Findings, &got); err != nil {
				t.Fatal(err)
			}
			if tc.reason != "" {
				if len(got) != 1 || got[0].Status != "unverified" || got[0].Reason != tc.reason {
					t.Fatal(got)
				}
				return
			}
			if len(got) != len(in.Scenario.Traces) {
				t.Fatal(got)
			}
			for _, f := range got {
				if f.Status != "in_scope_pass" {
					t.Fatal(f)
				}
			}
		})
	}
}

func TestIntentReceiptRecovery(t *testing.T) {
	sample, evals, readings := intentSample(t)
	for _, tc := range []struct {
		name, body string
		dual       bool
	}{
		{"design", strings.ReplaceAll(localActivation(t), `"APB"`, `"schedule-4"`), false},
		{"dual", sample.Markdown, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, pr := intentDeliveryFixture(t)
			in, _ := freezeIntent(strings.Replace(tc.body, `,"onApproval"`, "", 1))
			start := func(spec string) {
				tools := map[string]string{"spec_sha256": spec, "event_sha256": in.Events, "vdmj": "4.7.0"}
				if tc.dual {
					tools["quint"] = "0.35.1"
				}
				serveIntentReceipts(t, evals, tools, replay.Capture{Commit: strings.Repeat("a", 40), Readings: readings, Used: replay.Resources{DB: 1}})
			}
			repeat := func(attempt int) {
				t.Helper()
				testHandler.checkReviewSnapshot(t.Context(), parseUUID(testWorkspaceID), parseUUID(pr))
				waitIntent(t, f.project, attempt)
				if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE project_id=$1 AND phase='finished'", f.project) != 1 {
					t.Fatal("duplicate dispatch")
				}
			}
			t.Setenv("VDMJ_JAR", "")
			start("wrong")
			f.fullWrite("session", "rules", 3, "## [BR-1] One\nPolicy"+in.Markdown)
			waitIntent(t, f.project, 1)
			repeat(1)
			start(in.Spec)
			repeat(2)
			start(in.Spec)
			repeat(2)

			// Change just the evaluator installation, keeping the verifier and collection fixed.
			dir := t.TempDir()
			jar := filepath.Join(dir, "vdmj.jar")
			if err := os.WriteFile(jar, nil, 0600); err != nil {
				t.Fatal(err)
			}
			t.Setenv("VDMJ_JAR", jar)
			repeat(3)
			repeat(3)

			// Only the dual fixture opted into sampling.
			if err := os.WriteFile(filepath.Join(dir, "quint"), []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
			attempts := 3
			if tc.dual {
				attempts++
			}
			repeat(attempts)
			if dbfx.Count(t, `SELECT count(*) FROM project_intent_result WHERE project_id=$1 AND attempt=1
				AND evaluations @> '{"reason":"invalid_model_receipt","evaluations":[],"controls":null}'
				AND findings @> '[{"status":"unverified","reason":"invalid_model_receipt"}]'`, f.project) != 1 {
				t.Fatal("invalid receipt retained successful evidence")
			}
			if dbfx.Count(t, `SELECT count(*) FROM project_intent_result WHERE project_id=$1 AND attempt > 1
				AND findings @> '[{"lane":"design","status":"in_scope_pass"}]'
				AND (NOT $2 OR (reused_result_id IS NOT NULL AND findings @> '[{"lane":"implementation","status":"in_scope_pass"}]'))`, f.project, tc.dual) != attempts-1 {
				t.Fatal("expected new verdicts with no recollection")
			}
		})
	}
}
