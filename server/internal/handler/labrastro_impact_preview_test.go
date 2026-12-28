package handler

import (
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/engineering/followup"
	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func (f baselineWikiFixture) preview(body map[string]any) *testutil.Response {
	f.t.Helper()
	return testutil.Call(f.t, testHandler.impactPreview, f.request("member", "POST", "/baseline/impact-preview", body, nil))
}

func TestImpactPreviewFromDraftToHistory(t *testing.T) {
	env, private := newIssueBaselineTestEnv(t, false), newIssueBaselineTestEnv(t, true)
	f := env.f
	addProjectMemberRow(t, private.f.project, f.memberUser)
	bind := func(project, status, title string) string {
		id := dbfx.Issue(t, title, testutil.Cols{"project_id": project, "status": status})
		issueBaselineTestRequest(env, "session", "POST", id, issueBaselineTestBody(env, "changes", env.basis, env.target)).Want(200)
		return id
	}
	started := createTestCustomStatus(t, "discuss_"+uuid.NewString()[:6], issuestatus.CategoryStarted)
	waiting := createTestCustomStatus(t, "queue_"+uuid.NewString()[:6], issuestatus.CategoryUnstarted)
	id := bind(private.f.project, started.Key, "Private discussion")
	bind(f.project, waiting.Key, "Queued")
	bind(f.project, "blocked", "Blocked")
	bind(f.project, "done", "Delivered")
	bind(f.project, "cancelled", "Closed")
	f.create("session", "Caller", "caller", nil, nil, "## Use\n[[rules#BR-1]]")
	f.create("session", "Indirect", "indirect", nil, nil, "## Client\n[[caller#Use]]")
	const model = "```c4\nspecification { element system tag contract }\n" + `model {
		payments = system 'Payments' {
			#contract
			metadata { path 'api/payments' test 'payments_test.go' clause 'rules#BR-1' }
		}
		ledger = system 'Ledger' { metadata { path 'api/ledger' } }
		payments -> ledger 'Writes'
	}` + "\n```"
	f.create("session", "Map", "map", nil, nil, model)
	read := func(body map[string]any) traceability.ImpactPreviewResult {
		t.Helper()
		var result traceability.ImpactPreviewResult
		f.preview(body).Want(200).JSON(&result)
		return result
	}
	const draft = "## [BR-1] One\nNew rule"
	req := map[string]any{"page_slug": "rules", "base_revision_number": 3, "draft_markdown": draft}
	got := read(req)
	if got.Outcome != "affected" || len(got.InFlight) != 3 || len(got.Historical) != 2 || len(got.Implementations) != 1 || len(got.Tests) != 1 ||
		len(got.Paths) != 2 || got.Paths[1][1] != "caller#Use" || got.SourceRevisionID != "" {
		t.Fatalf("%+v", got)
	}
	if got = read(map[string]any{"page_slug": "rules", "from_revision": 1, "to_revision": 2}); got.Outcome != "confirmed_no_impact" || len(got.InFlight) != 0 || got.Changes[0].Edit != "editorial" {
		t.Fatal(got)
	}
	if got = read(map[string]any{"page_slug": "rules", "content_markdown": "## [BR-1] Renamed\nnew", "base_revision": 3}); got.Outcome != "affected" {
		t.Fatal(got)
	}
	f.fullWrite("session", "rules", 3, draft)
	f.preview(req).Want(409)
	if got = read(map[string]any{"page_slug": "rules", "from_revision": 3, "to_revision": 4}); got.SourceRevisionID == "" || len(got.InFlight) != 3 || len(got.Paths) != 2 {
		t.Fatal(got)
	}
	fromIssue := map[string]any{"page_slug": "rules", "issue_id": id}
	if got = read(fromIssue); got.From != 1 || got.To != 3 || got.Changes[0].ClauseID != env.clause {
		t.Fatal(got)
	}
	edge := map[string]any{"page_slug": "map", "edge_source": "payments", "edge_target": "ledger"}
	if got = read(edge); len(got.Implementations) != 2 || len(got.InFlight) != 3 || got.Changes[0].Kind != "edge" ||
		len(got.Paths) != 2 || strings.Join(got.Paths[1], "/") != "payments → ledger/map#payments/rules#BR-1/caller#Use/indirect#Client" {
		t.Fatal(got)
	}
	f.preview(map[string]any{"page_slug": "map", "from_revision": 1, "to_revision": 1, "component_fqn": "missing"}).Want(404)
	if got = read(map[string]any{"page_slug": "map", "from_revision": 1, "to_revision": 1, "component_fqn": "ledger"}); got.Outcome != "confirmed_no_impact" {
		t.Fatal(got)
	}
	unmapped := strings.Replace(model, "path 'api/ledger'", "test 'ledger_test.go'", 1)
	if got = read(map[string]any{"page_slug": "map", "base_revision_number": 1, "draft_markdown": unmapped}); got.Outcome != "insufficient_coverage" || len(got.Uncertainties.Unmapped) != 1 || got.Uncertainties.Unmapped[0] != "map#ledger" {
		t.Fatal(got)
	}
	changed := strings.NewReplacer("api/payments", "api/updated", "payments_test.go", "new_test.go", "Writes", "Reads").Replace(model)
	got = read(map[string]any{"page_slug": "map", "draft_markdown": changed, "base_revision_number": 1})
	if len(got.Changes) != 3 || len(got.InFlight) != 3 || got.Tests[0].Entry != "payments_test.go" || got.Changes[0].Element.After.Metadata["path"] != "api/updated" ||
		!slices.Equal(got.Tests[0].Path, []string{"map#payments"}) {
		t.Fatal(got)
	}
	removeProjectMemberRow(t, private.f.project, f.memberUser)
	f.preview(fromIssue).Want(404)
	var limited traceability.ImpactPreviewResult
	text := f.preview(map[string]any{"page_slug": "rules", "section": "BR-1"}).Want(200).JSON(&limited).Text()
	if limited.Uncertainties.Restricted != 1 || limited.Outcome != "insufficient_coverage" || strings.Contains(text, id) || strings.Contains(text, "Private discussion") || strings.Contains(text, private.f.project) {
		t.Fatal(text)
	}
}

// Start a real transaction, but let another writer commit before it takes
// the project lock. Keep the shared test handler untouched.
func beforeEngineeringProjectLock(write func()) *Handler {
	h := newEngineeringTestHandler()
	h.TxStarter = labrastroQueryHookStarter{h.TxStarter, func(sql string) {
		if strings.Contains(sql, "LabrastroLockEngineeringProject") {
			write()
		}
	}, new(int)}
	return h
}

func TestImpactPreviewReusedVersionAfterDraftRetirement(t *testing.T) {
	const rule = "## [BR-4] Window\n"
	// A distinct implicit key shares the draft's title and hash.
	const sibling = "\n## Window\n**21 days**"
	const plain, bold = rule + "21 days" + sibling, rule + "**21 days**" + sibling
	afterActivation := func(t *testing.T, order string, drafts ...string) issueBaselineTestEnv {
		t.Helper()
		f := newBaselineWikiFixture(t)
		f.enable()
		f.create("admin", "Rules", "rules", nil, nil, rule+"7 days")
		f.fullWrite("admin", "rules", 1, rule+"14 days"+sibling)
		f.tryWrite("admin", "rules", map[string]any{"base_revision_number": 2, "content_markdown": plain, "draft_clause_keys": []string{"BR-4"}}).Want(200)
		env := issueBaselineTestEnv{f: f}
		dbfx.QueryRow(t, "SELECT id,effective_version_id FROM project_baseline_clause WHERE project_id=$1 AND clause_key='BR-4'", f.project).Scan(&env.clause, &env.basis)
		dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND version_state='draft'", env.clause).Scan(&env.target)
		dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE clause_id=$1", env.clause)
		issue := dbfx.Issue(t, "Extend window", testutil.Cols{"project_id": f.project})
		env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{issue}})
		env.change(issue)
		follower := dbfx.Issue(t, "Follow window", testutil.Cols{"project_id": f.project, "status": "in_progress"})
		issueBaselineTestRequest(env, "member", "POST", follower, issueBaselineTestBody(env, "follows", "", env.basis)).Want(200)

		// Writes always commit in the same order. Only BEGIN moves.
		last := len(drafts) - 1
		// Request fresh semantics even for drafts with identical rendered prose.
		writeDraft := func(i int) {
			f.tryWrite("admin", "rules", map[string]any{"base_revision_number": 3 + i, "content_markdown": drafts[i], "edit_kind_hint": "contract_change"}).Want(200)
		}
		for i := range last {
			writeDraft(i)
		}
		writeLast := func() { writeDraft(last) }
		complete := func() { env.complete(env.target, issue) }
		writer := testHandler
		switch order {
		case "early_activation":
			h := beforeEngineeringProjectLock(writeLast)
			req := newRequest("PUT", "/api/issues/"+issue, map[string]string{"status": "done"})
			testutil.Call(t, h.UpdateIssue, withURLParam(req, "id", issue)).Want(200)
		case "early_save":
			writeLast()
			writer = beforeEngineeringProjectLock(complete)
		default:
			writeLast()
			complete()
		}
		restored := 4 + len(drafts)
		save := func(h *Handler, base int, content string) {
			body := map[string]any{"base_revision_number": base, "content_markdown": content, "edit_kind_hint": "editorial"}
			testutil.Call(t, h.LabrastroWriteWikiPageContent, f.request("admin", "PUT", "/baseline/pages/rules/content", body, map[string]string{"page": "rules"})).Want(200)
		}
		save(writer, restored-1, plain)
		actions := f.impactPlan(2, restored).Actions
		if len(actions) != 1 || actions[0].Kind != followup.Notify || actions[0].IssueID != follower {
			t.Errorf("r2 -> r%d: expected one notification for %s, got %+v", restored, follower, actions)
		}
		save(testHandler, restored, bold)
		save(testHandler, restored+1, plain)
		return env
	}
	check := func(env issueBaselineTestEnv, from, to int, edit, outcome string) {
		t := env.f.t
		t.Helper()
		var got traceability.ImpactPreviewResult
		env.f.preview(map[string]any{"page_slug": "rules", "from_revision": from, "to_revision": to}).Want(200).JSON(&got)
		if len(got.Changes) != 1 || got.Changes[0].ClauseID != env.clause || got.Changes[0].Edit != edit || got.Outcome != outcome {
			t.Errorf("r%d -> r%d: %v, %s", from, to, got.Changes, got.Outcome)
		}
	}
	// r5 reuses r3. The retired r4 and the editorial r6 share text only.
	env := afterActivation(t, "serial", bold)
	for _, pair := range [][2]int{{3, 6}, {5, 6}, {6, 7}} {
		check(env, pair[0], pair[1], "editorial", "confirmed_no_impact")
		check(env, pair[1], pair[0], "editorial", "confirmed_no_impact")
	}
	check(env, 3, 4, "contract_change", "affected")
	check(env, 4, 5, "contract_change", "affected")
	check(env, 2, 5, "contract_change", "affected")

	// r5 withdrew the bold draft before activation. Only r6 reuses r3.
	for _, order := range []string{"serial", "early_activation", "early_save"} {
		t.Run(order, func(t *testing.T) {
			withdrawn := afterActivation(t, order, bold, plain)
			check(withdrawn, 3, 7, "editorial", "confirmed_no_impact")
			check(withdrawn, 5, 7, "contract_change", "affected")
			check(withdrawn, 6, 7, "editorial", "confirmed_no_impact")
			check(withdrawn, 7, 6, "editorial", "confirmed_no_impact")
		})
	}

	// Identical saves on either side of activation inherit different versions.
	carried := afterActivation(t, "serial", bold, plain, plain)
	check(carried, 6, 8, "contract_change", "affected")
	check(carried, 7, 8, "editorial", "confirmed_no_impact")

	// r5 now has its own draft row with the same hash as r3 and r7.
	repeated := afterActivation(t, "serial", bold, plain, bold)
	check(repeated, 5, 8, "contract_change", "affected")
	check(repeated, 7, 8, "editorial", "confirmed_no_impact")
}

func TestImpactPreviewHeadingIdentity(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	const implicit, explicit = "## Window\n21 days", "## [BR-4] Window\n21 days"
	f.create("admin", "Rules", "rules", nil, nil, "## Period\n21 days")
	f.fullWrite("admin", "rules", 1, implicit)
	var got traceability.ImpactPreviewResult
	f.preview(map[string]any{"page_slug": "rules", "from_revision": 1, "to_revision": 2}).Want(200).JSON(&got)
	if len(got.Changes) != 1 || got.Changes[0].ClauseID == "" || got.Changes[0].Operation != "modified" ||
		got.Changes[0].Edit != "contract_change" || !slices.Equal(got.Changes[0].Lineage, []string{"renamed"}) {
		t.Fatal(got.Changes)
	}
	f.fullWrite("admin", "rules", 2, implicit+"\n"+explicit)
	f.fullWrite("admin", "rules", 3, implicit)
	f.preview(map[string]any{"page_slug": "rules", "from_revision": 3, "to_revision": 4}).Want(200).JSON(&got)
	if len(got.Changes) != 1 || got.Changes[0].Ref != "BR-4" || got.Changes[0].Operation != "removed" {
		t.Fatal(got.Changes)
	}

	// Check both collision directions independently of the order of clause IDs.
	a, b := newImpactRevision("page", implicit), newImpactRevision("page", explicit)
	if a.sectionKey(c4Clause{Key: "BR-4", Anchor: "BR-4"}, b.sections[0].Hash) != "" ||
		b.sectionKey(c4Clause{Key: "page#Window", Anchor: "Window"}, a.sections[0].Hash) != "" {
		t.Fatal("identical text rebound a missing key")
	}
}

func TestImpactPreviewAggregatedEdge(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	id := dbfx.Issue(t, "API change", testutil.Cols{"project_id": f.project, "status": "todo"})
	issueBaselineTestRequest(env, "session", "POST", id, issueBaselineTestBody(env, "changes", env.basis, env.target)).Want(200)
	const model = "```c4\nspecification { element system element container }\n" + `model {
		web = system 'Web' { metadata { path 'web' } }
		app = system 'App' {
			api = container 'API' { metadata { path 'api' test 'api_test.go' clause 'rules#BR-1' } }
			jobs = container 'Jobs' { metadata { path 'jobs' clause 'missing' } }
		}
		web -> app.api 'Calls'
		web -> app.jobs 'Schedules'
	}
	views { view index { include * } view inside of app { include * } }` + "\n```"
	f.create("session", "Map", "map", nil, nil, model)
	q := map[string]any{"page_slug": "map", "edge_source": "web", "edge_target": "app", "to_revision": 1}
	var got traceability.ImpactPreviewResult
	f.preview(q).Want(200).JSON(&got)
	if len(got.Changes) != 2 || len(got.Implementations) != 3 || len(got.Tests) != 1 ||
		got.Tests[0].FQN != "app.api" || got.Tests[0].Entry != "api_test.go" || len(got.InFlight) != 1 || got.InFlight[0].ID != id {
		t.Fatal(got)
	}
	q["from_revision"] = 1
	f.preview(q).Want(200).JSON(&got)
	if got.Outcome != "confirmed_no_impact" {
		t.Fatal(got)
	}
	f.fullWrite("session", "map", 1, strings.Replace(model, "Schedules", "Queues", 1))
	q["to_revision"] = 2
	f.preview(q).Want(200).JSON(&got)
	if len(got.Changes) != 2 || !slices.Equal(got.Uncertainties.Unmapped, []string{"missing"}) || len(got.InFlight) != 0 {
		t.Fatal(got)
	}
}

func TestImpactPreviewMovedClause(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	f.fullWrite("session", "rules", 3, "Moved")
	f.create("session", "Destination", "destination", nil, nil, "## [BR-1] One\nChanged")
	var target string
	if err := testPool.QueryRow(t.Context(), "SELECT effective_version_id FROM project_baseline_clause WHERE id=$1", env.clause).Scan(&target); err != nil {
		t.Fatal(err)
	}
	id := dbfx.Issue(t, "Move", testutil.Cols{"project_id": f.project})
	issueBaselineTestRequest(env, "session", "POST", id, issueBaselineTestBody(env, "changes", env.target, target)).Want(200)
	f.fullWrite("session", "destination", 1, "## [BR-1] Later rename\nChanged")
	var got traceability.ImpactPreviewResult
	f.preview(map[string]any{"page_slug": "destination", "issue_id": id}).Want(200).JSON(&got)
	if got.From != 3 || got.To != 1 || len(got.Changes) != 1 || !slices.Equal(got.Changes[0].Lineage, []string{"moved"}) {
		t.Fatal(got)
	}
}

func TestImpactPreviewSectionAndLineage(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	const first = "## [BR-4] Rule\nOld\n## [BR-5] Other\nOld"
	f.create("session", "Rules", "rules", nil, nil, first)
	f.create("session", "Caller", "caller", nil, nil, "## Use\n[[rules#BR-4]]\n## Future\n[[rules#BR-6]]")
	var got traceability.ImpactPreviewResult
	f.preview(map[string]any{"page_slug": "rules", "base_revision_number": 1, "draft_markdown": first + "\n## [BR-6] Future rule\nNew"}).Want(200).JSON(&got)
	if len(got.Paths) != 1 || got.Paths[0][1] != "caller#Future" {
		t.Fatal(got)
	}
	f.preview(map[string]any{"page_slug": "rules", "section": "BR-4", "base_revision_number": 1, "draft_markdown": "Revised", "edit_kind_hint": "fact_sync"}).Want(200).JSON(&got)
	if len(got.Changes) != 1 || got.Changes[0].Ref != "BR-4" || got.Changes[0].Edit != "contract_change" || len(got.Paths) != 1 {
		t.Fatal(got)
	}
	f.tryWrite("session", "rules", map[string]any{
		"base_revision_number": 1, "content_markdown": "## [BR-6] First\nOne\n## [BR-7] Second\nTwo\n## [BR-5] Other\nOld",
		"lineage_hints": map[string][]string{"BR-4": {"BR-6", "BR-7"}},
	}).Want(200)
	f.preview(map[string]any{"page_slug": "rules", "from_revision": 1, "to_revision": 2, "clause_id": "BR-4"}).Want(200).JSON(&got)
	if len(got.Changes) != 1 || got.Changes[0].Operation != "removed" || len(got.Changes[0].Lineage) != 2 || len(got.Paths) != 1 {
		t.Fatal(got)
	}
}

func TestImpactPreviewEmptyAndTruncated(t *testing.T) {
	f := newBaselineWikiFixture(t)
	q := map[string]any{"page_slug": "rules", "section": "BR-4"}
	f.preview(q).Want(409)
	f.enable()
	f.create("member", "Rules", "rules", nil, nil, "## [BR-4] Rule\nOld")
	var got traceability.ImpactPreviewResult
	f.preview(q).Want(200).JSON(&got)
	if got.Outcome != "no_links_found" || len(got.Uncertainties.Unregistered) != 1 {
		t.Fatal(got)
	}
	f.preview(map[string]any{"page_slug": "rules", "base_revision_number": 1, "draft_markdown": "## [BR-4] Rule\nOld"}).Want(200).JSON(&got)
	if got.Outcome != "confirmed_no_impact" {
		t.Fatal(got)
	}
	f.preview(map[string]any{"page_slug": "rules", "from_revision": 1}).Want(400)
	f.preview(map[string]any{"page_slug": "rules", "section": "missing"}).Want(404)
	f.create("member", "Callers", "callers", nil, nil, strings.Repeat("## Ref\n[[rules#BR-4]]\n", 101))
	f.preview(q).Want(200).JSON(&got)
	if got.Outcome != "insufficient_coverage" || !got.Uncertainties.Truncated || len(got.Paths) != 100 {
		t.Fatal(got)
	}
}
