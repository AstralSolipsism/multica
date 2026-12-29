package handler

import (
	"context"
	"encoding/json"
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

const incompleteManifest = `{"schema":"intent.v1","policy":"replay","policies":["replay"],"required_lanes":["design"],"scenario":{"traces":[{"trace_id":"APB","events":["A","P","B"]}]}}`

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
	req := map[string]any{"schema": "intent.v1", "request_id": "one", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "candidate_markdown": localActivation(t), "lanes": []string{"design"}, "requested": map[string]int{"wall_ms": 8000, "cpu_ms": 10000, "memory_mib": 256}}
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
	a.call("agent", "POST", "/intent-checks", req).Want(202)
	call := func(as, method, path string, body any) *testutil.Response {
		return testutil.Call(t, a.route.ServeHTTP, a.request(as, method, "/baseline/intent-checks/"+receipt.ID+path, body, nil))
	}
	call("member", "GET", "", nil).Want(404)
	if !strings.Contains(call("session", "GET", "", nil).Want(200).Body.String(), "unverified") {
		t.Fatal("missing tool must not pass")
	}
	first := receipt.ID
	req["requested"] = map[string]int{"wall_ms": 120001, "cpu_ms": 10000, "memory_mib": 256}
	a.call("agent", "POST", "/intent-checks", req).Want(409)
	req["request_id"] = "two"
	a.call("agent", "POST", "/intent-checks", req).Want(202).JSON(&receipt)
	if receipt.Phase != "pending_confirmation" {
		t.Fatal(receipt)
	}
	list := func(query string) []any {
		r := a.request("session", "GET", "/baseline/intent-checks?"+query, nil, nil)
		return testutil.Call(t, a.route.ServeHTTP, r).Want(200).Map()["items"].([]any)
	}
	if items := list("cursor=" + receipt.ID); len(items) != 1 || items[0].(map[string]any)["check_id"] != first || len(list("issue_id="+a.task)) != 0 {
		t.Fatal(items)
	}
	decision := map[string]any{"action": "approve", "input_sha256": receipt.Digest, "grant": map[string]int{"wall_ms": 8001}}
	a.execute("/api/projects/"+a.project+"/baseline/intent-checks/"+receipt.ID+"/confirm", decision).Want(http.StatusForbidden)
	call("member", "POST", "/confirm", decision).Want(http.StatusForbidden)
	call("session", "POST", "/confirm", map[string]any{"action": "approve", "input_sha256": "wrong"}).Want(409)
	call("session", "POST", "/confirm", map[string]any{"action": "approve", "input_sha256": receipt.Digest}).Want(422)
	call("session", "POST", "/confirm", decision).Want(202)
	call("session", "POST", "/confirm", decision).Want(200)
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
	if replay.Collection(replay.Patch{}, in.Manifest) == "" {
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
		if replay.Collection(replay.Patch{}, in.Manifest) != "" {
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

func TestIntentConcurrentReservation(t *testing.T) {
	a := newWikiAgentFixture(t)
	intentCleanup(t, a.project)
	testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
	a.start()
	// Concurrent retries share a single pending receipt and never start work.
	req := map[string]any{"schema": "intent.v1", "request_id": "retry", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "lanes": []string{"design"}, "requested": map[string]int{"wall_ms": 120001, "cpu_ms": 10000, "memory_mib": 256}}
	responses := make(chan *testutil.Response, 2)
	for range 2 {
		go func() { responses <- a.call("agent", "POST", "/intent-checks", req) }()
	}
	first, second := (<-responses).Want(202).Map(), (<-responses).Want(202).Map()
	if first["check_id"] != second["check_id"] || first["phase"] != "pending_confirmation" {
		t.Fatal(first, second)
	}
	if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE project_id=$1", a.project) != 1 {
		t.Fatal("duplicate charge")
	}
	a.disable()
	id := first["check_id"].(string)
	if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE id=$1 AND phase='cancelled'", id) != 1 {
		t.Fatal("pending confirmation survived disable")
	}
	reqRead := a.request("session", "GET", "/baseline/intent-checks/"+id, nil, map[string]string{"checkId": id})
	if got := testutil.Call(t, testHandler.wikiAgent(testHandler.readIntent), reqRead).Want(200).Text(); !strings.Contains(got, `"validity":["engineering_disabled"]`) || strings.Contains(got, "recompare") {
		t.Fatal(got)
	}
	waitIntent(t, a.project, 0)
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
	body := "## [BR-4] Delivery\nOriginal" + localActivation(t) + "\n### [BR-5] Child\nKeep"
	a.fullWrite("session", "rules", 1, body)
	req := map[string]any{"schema": "intent.v1", "request_id": "saved", "page_slug": "rules", "section": "BR-4", "revision_number": 2, "lanes": []string{"design"}, "requested": map[string]int{"wall_ms": 120001, "cpu_ms": 10000, "memory_mib": 256}}
	saved := a.call("agent", "POST", "/intent-checks", req).Want(202).Map()
	id := saved["check_id"].(string)
	req["request_id"], req["candidate_markdown"] = "draft", localActivation(t)
	draft := a.call("agent", "POST", "/intent-checks", req).Want(202).Map()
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
	decision := map[string]any{"action": "deny", "input_sha256": saved["input_sha256"]}
	data := testutil.Call(t, a.route.ServeHTTP, a.request("admin", "POST", "/baseline/intent-checks/"+id+"/confirm", decision, nil)).Want(200).Map()
	summary := data["budget"].(map[string]any)
	if data["phase"] != "denied" || summary["decision"] == nil || summary["requested"] == nil || summary["limits"] != nil || summary["used"] != nil {
		t.Fatal(data)
	}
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
	req := map[string]any{"schema": "intent.v1", "request_id": "patch", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "lanes": []string{"implementation"}, "patch_ref": patch, "candidate_markdown": localActivation(t), "requested": map[string]int{"wall_ms": 10000, "cpu_ms": 10000, "memory_mib": 256, "db_runs": 1}}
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

type intentModelResponse string

func (m intentModelResponse) EvaluateIntent(context.Context, json.RawMessage) (json.RawMessage, error) {
	return json.RawMessage(m), nil
}

func TestIntentEvidenceShape(t *testing.T) {
	var in replay.Input
	if err := json.Unmarshal([]byte(incompleteManifest), &in.Manifest); err != nil {
		t.Fatal(err)
	}
	row := db.ProjectIntentCheck{Input: intentJSON(in), Contract: []byte("{}")}
	limits := replay.Resources{Wall: 30000, CPU: 20000, Memory: 1024}
	for _, tc := range []struct {
		name      string
		evaluator replay.Evaluator
		count     int
	}{
		{"missing evaluator", nil, 0},
		{"invalid output", intentModelResponse("broken"), 0},
		{"model response", intentModelResponse(`{"evaluations":[{"policy":"replay","trace_id":"APB","steps":[{"step":1,"event":"A","expected":0},{"step":2,"event":"P","expected":0},{"step":3,"event":"B","expected":0}]}],"comparisons":[{"trace_id":"APB"}],"controls":{"passed":true},"tools":{"vdmj":"4.7.0"}}`), 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec, _ := testHandler.executeIntent(t.Context(), row, limits, tc.evaluator)
			var evidence intentEvidence
			if json.Unmarshal(rec.Evaluations, &evidence) != nil || evidence.Evaluations == nil || evidence.Comparisons == nil || len(evidence.Evaluations) != tc.count || len(evidence.Comparisons) != tc.count || evidence.Controls == nil || strings.Contains(string(rec.Evaluations), "tools") {
				t.Fatal(string(rec.Evaluations))
			}
			if tc.count > 0 && (!strings.Contains(string(rec.Tools), "vdmj") || !strings.Contains(string(rec.Findings), "in_scope_pass")) {
				t.Fatal(string(rec.Tools), string(rec.Findings))
			}
		})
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
	evaluator, _ := any(testHandler).(replay.Evaluator)
	rec, _ := testHandler.executeIntent(t.Context(), row, replay.Resources{Wall: 30000, CPU: 20000, Memory: 1024}, evaluator)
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
	req := map[string]any{"schema": "intent.v1", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "lanes": []string{"design"}, "requested": replay.Resources{Wall: 8000, CPU: 10000, Memory: 256}}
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
		t.Fatal("rejected evidence reserved budget")
	}
}

func TestIntentFailedReplayCharge(t *testing.T) {
	if _, err := os.Stat("/bin/sh"); err != nil {
		t.Skip("requires a POSIX shell")
	}
	body := activationSection(t)
	for _, tc := range []struct{ name, script string }{
		{"nonzero", `echo '{"used":{"cpu_ms":5,"memory_mib":10,"db_runs":1}}'; exit 1`},
		{"invalid output", `echo '{"used":{"cpu_ms":0,"memory_mib":0,"db_runs":0}}'`},
		{"timeout", "exec /bin/sleep 10"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newWikiAgentFixture(t)
			intentCleanup(t, a.project)
			testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
			a.start()
			issue := dbfx.Issue(t, "Replay", testutil.Cols{"project_id": a.project})
			dbfx.Insert(t, "project_resource", testutil.Cols{"project_id": a.project, "workspace_id": testWorkspaceID, "resource_type": "github_repo", "resource_ref": `{"url":"https://github.com/owner/repo"}`, "position": 0})
			dir := t.TempDir()
			for name, script := range map[string]string{"git": "exit 0", "podman": "[ \"$1\" = run ] || exit 0\necho started > \"$MULTICA_INTENT_MIRRORS/started\"\n" + tc.script} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+script+"\n"), 0700); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("PATH", dir)
			t.Setenv("MULTICA_INTENT_MIRRORS", dir)
			t.Setenv("MULTICA_INTENT_IMAGE", "fixture@sha256:"+strings.Repeat("f", 64))
			limit := replay.Resources{Wall: 500, CPU: 1000, Memory: 256, DB: 1}
			req := map[string]any{"schema": "intent.v1", "request_id": "first", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "lanes": []string{"implementation"}, "candidate_markdown": body, "patch_ref": map[string]string{"issue_id": issue, "commit_sha": strings.Repeat("b", 40)}, "requested": limit}
			got := a.call("agent", "POST", "/intent-checks", req).Want(202).Map()
			waitIntent(t, a.project, 1)
			if _, err := os.Stat(filepath.Join(dir, "started")); err != nil {
				t.Fatal(err)
			}
			var out struct {
				Receipt struct{ Budget replay.Budget }
				Results []struct {
					Findings     []replay.Finding
					Observations []replay.Observation
				}
			}
			r := a.request("session", "GET", "/baseline/intent-checks/"+got["check_id"].(string), nil, nil)
			testutil.Call(t, a.route.ServeHTTP, r).Want(200).JSON(&out)
			b := out.Receipt.Budget
			if b.Used.DB != 1 || b.Used.CPU != limit.CPU || b.Used.Memory != limit.Memory || b.Reserved != (replay.Resources{}) {
				t.Fatal(b)
			}
			if len(out.Results) != 1 || len(out.Results[0].Observations) != 0 || len(out.Results[0].Findings) != 1 || out.Results[0].Findings[0].Status != "unverified" {
				t.Fatal(out.Results)
			}
			req["request_id"] = "second"
			if next := a.call("agent", "POST", "/intent-checks", req).Want(202).Map(); next["phase"] != "pending_confirmation" {
				t.Fatal(next)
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
	body := localActivation(t)
	t.Setenv("VDMJ_JAR", "")
	f, pr := intentDeliveryFixture(t)
	f.fullWrite("session", "rules", 3, "## [BR-1] One\n"+body)
	a := newWikiAgentFixture(t)
	intentCleanup(t, a.project)
	testHandler.RegisterLabrastroIntentCheckRoutes(a.route.(chi.Router))
	a.start()
	req := map[string]any{"schema": "intent.v1", "request_id": "model", "page_slug": "rules", "section": "BR-4", "revision_number": 1, "candidate_markdown": body, "lanes": []string{"design"}, "requested": replay.Resources{Wall: 30000, CPU: 20000, Memory: 1024}}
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
}

func TestIntentWikiVersions(t *testing.T) {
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
	req := map[string]any{"request_id": "saved", "page_slug": "rules", "revision_number": 2, "section": "RF-1", "lanes": []string{"design"}, "requested": replay.Resources{Wall: 30000, CPU: 20000, Memory: 1024}}
	post := func(schema string, status int) *testutil.Response {
		req["schema"] = schema
		return a.call("agent", "POST", "/intent-checks", req).Want(status)
	}
	post("intent.v3", 422)
	req["candidate_markdown"] = strings.Replace(string(body), `"initial":`, `"observations":[], "initial":`, 1)
	post("intent.v1", 422)
	delete(req, "candidate_markdown")
	if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE project_id=$1", a.project) != 0 {
		t.Fatal("invalid input reserved resources")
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
	if dbfx.Count(t, "SELECT count(*) FROM project_intent_check WHERE id=$1 AND budget ? 'decision'", id) != 0 {
		t.Fatal("reused old grant")
	}
	dbfx.Exec(t, "UPDATE project_intent_check SET phase='running' WHERE id=$1", id)
	if _, err = intentPhase(ctx, q, old, "finished", replay.Budget{}); err != pgx.ErrNoRows {
		t.Fatal("late completion", err)
	}
}
