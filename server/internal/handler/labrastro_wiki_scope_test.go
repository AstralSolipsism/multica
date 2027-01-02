package handler

import (
	"slices"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestWikiReceiptScopeLegacyPage(t *testing.T) {
	a := newWikiSettingsProject(t)
	a.create("session", "Rules", "rules", nil, nil, "## [BR-4] Delivery\nOriginal\n### [BR-5] Child\nKeep")
	for _, patch := range []map[string]any{
		{"wiki_agent_id": a.agent, "fact_sync_scope": []string{"rules#BR-4"}},
		{"binding_epoch": 1, "fact_sync_scope": []string{"rules#BR-5"}},
	} {
		// Keep the current Markdown revision as it was before clause indexing.
		dbfx.Exec(t, "DELETE FROM project_baseline_clause_version WHERE project_id=$1", a.project)
		dbfx.Exec(t, "DELETE FROM project_baseline_clause WHERE project_id=$1", a.project)
		var saved struct {
			Scope []string `json:"fact_sync_scope"`
		}
		a.call("session", "PATCH", "", patch).Want(200).JSON(&saved)
		if !slices.Equal(saved.Scope, patch["fact_sync_scope"].([]string)) || dbfx.Count(t, "SELECT count(*) FROM project_baseline_clause WHERE project_id=$1", a.project) != 2 {
			t.Fatal(saved)
		}
	}
}

func TestWikiReceiptScopeCollision(t *testing.T) {
	a := newWikiAgentFixture(t)
	a.create("session", "References", "references", nil, nil, "## rules#BR-4\nReference\n## Orders\n### Notes\nFirst\n## Refunds\n### Notes\nSecond")
	patch := func(scope ...string) *testutil.Response {
		return a.call("session", "PATCH", "", map[string]any{"binding_epoch": 1, "fact_sync_scope": scope})
	}
	const notes = "references#Refunds / Notes"
	var saved struct {
		Scope []string `json:"fact_sync_scope"`
	}
	patch("rules#BR-4", notes).Want(200).JSON(&saved)
	if !slices.Equal(saved.Scope, []string{"rules#BR-4", notes}) {
		t.Fatal(saved)
	}
	patch(notes).Want(200)
	wantBaselineWikiCode(t, patch("rules#BR-4"), 422, "invalid_fact_sync_scope")

	a.start()
	issue := dbfx.Issue(t, "Refund", testutil.Cols{"project_id": a.project, "status": "done"})
	linkMergedGitHubPRForTest(t, issue, "wiki-refund")
	fact := func(section string) *testutil.Response {
		return a.call("agent", "POST", "/proposals", map[string]any{"edit_kind": "fact_sync", "page_slug": "references",
			"section": section, "issue_id": issue, "pull_request_id": githubPRIDForTest(t, "wiki-refund", 1), "base_revision_number": 1})
	}
	wantBaselineWikiCode(t, fact("rules#BR-4"), 403, "wiki_agent_fact_denied")
	wantBaselineWikiCode(t, fact("Orders / Notes"), 403, "wiki_agent_fact_denied")
	fact("Refunds / Notes").Want(200)
}

func TestWikiReceiptScopeConcurrency(t *testing.T) {
	a := newWikiAgentFixture(t)
	a.start()
	issue := dbfx.Issue(t, "Historical delivery", testutil.Cols{"project_id": a.project, "status": "done"})
	linkMergedGitHubPRForTest(t, issue, "wiki-history")
	fact := map[string]any{"edit_kind": "fact_sync", "page_slug": "rules", "section": "BR-4", "issue_id": issue, "pull_request_id": githubPRIDForTest(t, "wiki-history", 1), "base_revision_number": 1}
	history := func(want bool) {
		t.Helper()
		ids, err := testHandler.Queries.WikiUnregisteredDeliveries(t.Context(), db.WikiUnregisteredDeliveriesParams{
			WorkspaceID: parseUUID(testWorkspaceID), ProjectID: parseUUID(a.project), DoneKeys: []string{"done"},
		})
		if err != nil || slices.Contains(ids, parseUUID(issue)) != want {
			t.Fatal(ids, err)
		}
	}
	history(true)
	scope := []string{"rules#BR-4"}
	empty := []string{}
	patch := func(values map[string]any) *testutil.Response {
		values["binding_epoch"] = 1
		return a.call("session", "PATCH", "", values)
	}
	patch(map[string]any{"fact_sync_scope": empty}).Want(200)
	wantBaselineWikiCode(t, patch(map[string]any{"base_fact_sync_scope": empty}), 400, "invalid_request")
	stale := map[string]any{"wiki_agent_id": a.agent, "fact_sync_scope": scope, "checkin_enabled": true, "checkin_interval_seconds": 3600}
	wantBaselineWikiCode(t, patch(stale), 409, "wiki_settings_conflict")
	wantBaselineWikiCode(t, patch(map[string]any{"base_fact_sync_scope": scope, "fact_sync_scope": []string{"rules#BR-5"}}), 409, "wiki_settings_conflict")
	patch(map[string]any{"base_fact_sync_scope": empty, "fact_sync_scope": []string{"rules#missing"}}).Want(422)
	a.call("agent", "POST", "/proposals", fact).Want(403)
	patch(map[string]any{"base_fact_sync_scope": empty, "fact_sync_scope": scope}).Want(200)
	a.call("agent", "POST", "/proposals", fact).Want(200)
	history(false)
	var result struct{ Items []traceRow }
	a.matrix("clause=BR-4").Want(200).JSON(&result)
	if len(result.Items) != 1 || len(result.Items[0].Bindings) != 0 || len(result.Items[0].Sources) != 1 || result.Items[0].Current != "unregistered" {
		t.Fatal(result)
	}
}

func TestWikiLinkedDelivery(t *testing.T) {
	a := newWikiAgentFixture(t)
	a.start()
	env := issueBaselineTestEnv{f: a.baselineWikiFixture}
	dbfx.QueryRow(t, "SELECT id,effective_version_id FROM project_baseline_clause WHERE project_id=$1 AND clause_key='BR-4'", a.project).Scan(&env.clause, &env.target)
	dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE target_project_id=$1", a.project)
	issue := dbfx.Issue(t, "Linked delivery", testutil.Cols{"project_id": a.project, "status": "done"})
	issueBaselineTestRequest(env, "session", "POST", issue, issueBaselineTestBody(env, "follows", "", env.target)).Want(200)
	linkMergedGitHubPRForTest(t, issue, "wiki-linked")
	pr := githubPRIDForTest(t, "wiki-linked", 1)
	other := dbfx.Issue(t, "Different delivery", testutil.Cols{"project_id": a.project, "status": "done"})
	linkMergedGitHubPRForTest(t, other, "wiki-other")
	trace := func(sources int) {
		t.Helper()
		var r struct{ Items []traceRow }
		a.matrix("clause=BR-4").Want(200).JSON(&r)
		if len(r.Items) != 1 || len(r.Items[0].Bindings) != 1 || len(r.Items[0].Sources) != sources {
			t.Fatal(r)
		}
		b := r.Items[0].Bindings[0]
		if len(b.Patches) != 1 || b.Patches[0].ID != pr || b.Patches[0].State != "merged" || b.Current == "verified" || b.Target.RevisionNumber != 1 {
			t.Fatal(b)
		}
	}
	trace(0)
	keys := []string{"BR-*", "unknown#gone", "rules#BR-4", "abc,def", " BR-4 "}
	dbfx.Exec(t, "UPDATE project_wiki_agent_config SET fact_sync_scope=to_jsonb($1::text[]) WHERE project_id=$2", keys, a.project)
	a.call("session", "PATCH", "", map[string]any{"binding_epoch": 1, "checkin_interval_seconds": 3600}).Want(200)
	var saved struct {
		Scope []string `json:"fact_sync_scope"`
	}
	a.call("session", "GET", "", nil).Want(200).JSON(&saved)
	if !slices.Equal(saved.Scope, keys) {
		t.Fatal(saved)
	}
	fact := func(section, id string, base, status int) {
		t.Helper()
		a.call("agent", "POST", "/proposals", map[string]any{"edit_kind": "fact_sync", "page_slug": "rules", "section": section, "base_revision_number": base, "issue_id": issue, "pull_request_id": id}).Want(status)
	}
	fact("BR-5", pr, 1, 422)
	fact("BR-4", githubPRIDForTest(t, "wiki-other", 1), 1, 422)
	trace(0)
	fact("BR-4", pr, 1, 200)
	fact("BR-4", pr, 1, 409)
	fact("BR-4", pr, 2, 200)
	trace(1)
	var content string
	dbfx.QueryRow(t, "SELECT content_markdown FROM project_baseline_revision WHERE project_id=$1 AND revision_number=2", a.project).Scan(&content)
	if strings.Count(content, pr) != 1 || !strings.Contains(content, "Original") || !strings.Contains(content, "Keep") {
		t.Fatal(content)
	}
}
