package handler

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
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
