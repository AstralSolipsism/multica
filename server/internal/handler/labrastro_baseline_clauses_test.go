package handler

import (
	"context"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestClauseMixedSave(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("admin", "Rules", "rules", nil, nil, "## [BR-1] One\nold\n## [BR-2] Two\nold")
	f.tryWrite("admin", "rules", map[string]any{"base_revision_number": 1, "content_markdown": "## [BR-1] One\nnew\n## [BR-2] Two\nnew", "draft_clause_keys": []string{"BR-1"}}).Want(200)
	type version struct {
		ID     string
		Number int `json:"revision_number"`
	}
	type clause struct {
		ID        string
		Effective version
		Pending   version `json:"approved_pending"`
		Versions  []version
	}
	var list []clause
	testutil.Call(t, testHandler.baselineClauses, f.request("admin", "GET", "/baseline/clauses", nil, nil)).Want(200).JSON(&list)
	if len(list) != 2 || list[0].Effective.Number != 1 || list[1].Effective.Number != 2 {
		t.Fatal(list)
	}
	target := list[0].Versions[0].ID
	post := func(actor, action string, body any) *testutil.Response {
		return testutil.Call(t, testHandler.baselineClauses, f.request(actor, "POST", "/baseline/clauses/"+list[0].ID+"/"+action, body, map[string]string{"clauseId": list[0].ID}))
	}
	body := map[string]any{"clause_version_id": target, "activation_rule": "manual_decider", "applies_to_scope": map[string]string{"kind": "new_issues"}}
	post("member", "pending-versions", body).Want(403)
	post("task", "pending-versions", body).Want(403)
	post("admin", "pending-versions", map[string]any{"clause_version_id": target, "activation_rule": "manual_decider", "applies_to_scope": map[string]any{"kind": "bound_issues", "issue_ids": []any{nil}}}).Want(422)
	body["activation_rule"] = "invalid"
	post("admin", "pending-versions", body).Want(422)
	body["activation_rule"] = "manual_decider"
	var got clause
	post("admin", "pending-versions", body).Want(200).JSON(&got)
	if got.Effective.Number != 1 || got.Pending.ID != target {
		t.Fatal(got)
	}
	post("admin", "activate", map[string]string{"clause_version_id": target}).Want(200).JSON(&got)
	if got.Effective.ID != target {
		t.Fatal(got)
	}
	f.tryWrite("admin", "rules", map[string]any{"base_revision_number": 2, "content_markdown": "## [BR-1] One\nnext", "draft_clause_keys": []string{"BR-1"}}).Want(200)
	f.fullWrite("admin", "rules", 3, "removed")
	f.fullWrite("admin", "rules", 4, "## [BR-1] One\nnext")
	var restored []clause
	testutil.Call(t, testHandler.baselineClauses, f.request("admin", "GET", "/baseline/clauses", nil, nil)).Want(200).JSON(&restored)
	if len(restored) != 1 || restored[0].ID != list[0].ID || restored[0].Effective.ID != "" || len(restored[0].Versions) != 1 {
		t.Fatal(restored)
	}
}

func TestClauseMoveAndSplit(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("admin", "Source", "source", nil, nil, "## [BR-4] Rule\nold")
	type snapshot struct {
		ID        string
		Effective struct {
			Semantic string `json:"semantic_version_id"`
		}
		Lineage []struct {
			Relation string `json:"relation_kind"`
			To       string `json:"to_clause_id"`
		}
	}
	read := func(id string) snapshot {
		var out snapshot
		if id == "" {
			var list []snapshot
			testutil.Call(t, testHandler.baselineClauses, f.request("admin", "GET", "/baseline/clauses", nil, nil)).Want(200).JSON(&list)
			return list[0]
		}
		testutil.Call(t, testHandler.baselineClauses, f.request("admin", "GET", "/baseline/clauses/"+id, nil, map[string]string{"clauseId": id})).Want(200).JSON(&out)
		return out
	}
	first := read("")
	f.tryWrite("admin", "source", map[string]any{"base_revision_number": 1, "content_markdown": "## [BR-4] Rule\ncorrected", "edit_kind_hint": "editorial"}).Want(200)
	if got := read(first.ID); got.Effective.Semantic == "" || got.Effective.Semantic != first.Effective.Semantic {
		t.Fatal(got)
	}
	f.fullWrite("admin", "source", 2, "moved")
	f.create("admin", "Destination", "destination", nil, nil, "## [BR-4] Renamed\ncorrected")
	got := read(first.ID)
	if len(got.Lineage) != 3 || got.Lineage[1].Relation != "moved" || got.Lineage[2].Relation != "renamed" || got.Effective.Semantic != first.Effective.Semantic {
		t.Fatal(got)
	}
	f.tryWrite("admin", "destination", map[string]any{"base_revision_number": 1, "content_markdown": "## [BR-5] A\n## [BR-6] B", "lineage_hints": map[string][]string{"BR-4": {"BR-5", "BR-6"}}}).Want(200)
	got = read(first.ID)
	if len(got.Lineage) != 5 || got.Lineage[3].Relation != "split" || got.Lineage[3].To == got.Lineage[4].To {
		t.Fatal(got)
	}
}

func TestClauseActivationWithLaterDraft(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("admin", "Rules", "rules", nil, nil, "## [BR-1] One\nold")
	f.tryWrite("admin", "rules", map[string]any{"base_revision_number": 1, "content_markdown": "## [BR-1] One\nnew", "draft_clause_keys": []string{"BR-1"}, "edit_kind_hint": "fact_sync"}).Want(200)
	ctx := t.Context()
	var cid, target string
	err := testPool.QueryRow(ctx, `SELECT c.id,d.id FROM project_baseline_clause c JOIN project_baseline_clause_version e ON e.id=c.effective_version_id JOIN project_baseline_clause_version d ON d.clause_id=c.id WHERE c.project_id=$1 AND d.version_state='draft' AND d.edit_kind='fact_sync' AND d.semantic_version_id=e.semantic_version_id`, f.project).Scan(&cid, &target)
	if err != nil {
		t.Fatal(err)
	}
	a := dbfx.Issue(t, "First", testutil.Cols{"status": "done"})
	b := dbfx.Issue(t, "Second")
	testutil.Call(t, testHandler.baselineClauses, f.request("admin", "POST", "/baseline/clauses/"+cid+"/pending-versions", map[string]any{"clause_version_id": target, "activation_rule": "on_bound_issues_done", "applies_to_scope": map[string]any{"kind": "bound_issues", "issue_ids": []string{a, b}}}, map[string]string{"clauseId": cid})).Want(200)
	f.fullWrite("admin", "rules", 2, "## [BR-1] One\nlater draft")
	tx, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := tx.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	// Transaction-local binding table isolates this test from the next migration.
	exec("CREATE TEMP TABLE issue_baseline_clause_binding(workspace_id uuid,target_project_id uuid,issue_id uuid,clause_id uuid,target_clause_version_id uuid,relation_kind text) ON COMMIT DROP")
	for _, id := range []string{a, b} {
		exec("INSERT INTO issue_baseline_clause_binding VALUES($1,$2,$3,$4,$5,'changes')", testWorkspaceID, f.project, id, cid, target)
	}
	h := Handler{TxStarter: tx, Queries: db.New(tx), Bus: events.New()}
	h.RegisterLabrastroBaselineClauseRoutes(chi.NewRouter())
	check := func(id string, want bool) {
		t.Helper()
		h.Bus.Publish(events.Event{Type: protocol.EventIssueUpdated, WorkspaceID: testWorkspaceID, Payload: map[string]any{"status_changed": true, "issue": IssueResponse{ID: id, StatusCategory: "done"}}})
		var active bool
		if err := tx.QueryRow(ctx, "SELECT effective_version_id=$1 FROM project_baseline_clause WHERE id=$2", target, cid).Scan(&active); err != nil || active != want {
			t.Fatal(active, err)
		}
	}
	check(a, false)
	exec("UPDATE issue SET status='done' WHERE id=$1", b)
	check(b, true)
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	f.fullWrite("admin", "rules", 3, "## [BR-1] One\ndirect")
	var number int
	if err = testPool.QueryRow(ctx, "SELECT r.revision_number FROM project_baseline_clause c JOIN project_baseline_clause_version v ON v.id=c.effective_version_id JOIN project_baseline_revision r ON r.id=v.revision_id WHERE c.id=$1", cid).Scan(&number); err != nil || number != 4 {
		t.Fatal(number, err)
	}
}

func TestClauseReadWithoutProjectLock(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("admin", "Plain", "plain", nil, nil, "no headings")
	f.create("admin", "Rules", "rules", nil, nil, "## [BR-1] One")
	ctx := t.Context()
	tx, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "SELECT id FROM project WHERE id=$1 FOR UPDATE", f.project); err != nil {
		t.Fatal(err)
	}
	req := f.request("admin", "GET", "/baseline/clauses", nil, nil)
	limited, cancel := context.WithTimeout(req.Context(), time.Second)
	defer cancel()
	testutil.Call(t, testHandler.baselineClauses, req.WithContext(limited)).Want(200)
}

func TestClauseActiveIdentitySurvivesHistoricalNamesake(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("admin", "Rules", "rules", nil, nil, "## [BR-1] One")
	ctx := t.Context()
	var active string
	if err := testPool.QueryRow(ctx, "SELECT id FROM project_baseline_clause WHERE project_id=$1", f.project).Scan(&active); err != nil {
		t.Fatal(err)
	}
	if _, err := testPool.Exec(ctx, `INSERT INTO project_baseline_clause(workspace_id,project_id,page_id,clause_kind,clause_key,title,retired)
 SELECT workspace_id,project_id,page_id,clause_kind,clause_key,title,true FROM project_baseline_clause WHERE id=$1`, active); err != nil {
		t.Fatal(err)
	}
	f.fullWrite("admin", "rules", 1, "## [BR-1] Updated")
	var title string
	if err := testPool.QueryRow(ctx, "SELECT title FROM project_baseline_clause WHERE id=$1 AND NOT retired", active).Scan(&title); err != nil || title != "Updated" {
		t.Fatal(title, err)
	}
}
