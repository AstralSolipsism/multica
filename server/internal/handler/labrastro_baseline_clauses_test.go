package handler

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestClauseMixedSave(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("admin", "Rules", "rules", nil, nil, "## [BR-1] One\nold\n## [BR-2] Two\nold")
	f.tryWrite("admin", "rules", map[string]any{"base_revision_number": 1, "content_markdown": "## [BR-1] One\nnew\n## [BR-2] Two\nnew", "draft_clause_keys": []string{"BR-1"}}).Want(200)
	type version struct {
		ApprovedBy      string `json:"approved_by"`
		ActivatedBy     string `json:"activated_by"`
		ActivatedByType string `json:"activated_by_type"`
		ID              string
		Number          int `json:"revision_number"`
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
	post("admin", "pending-versions", map[string]any{"clause_version_id": target, "activation_rule": "manual_decider", "applies_to_scope": map[string]string{"kind": "milestone", "milestone": "M0"}}).Want(422)
	body["activation_rule"] = "invalid"
	post("admin", "pending-versions", body).Want(422)
	body["activation_rule"] = "manual_decider"
	var got clause
	post("admin", "pending-versions", body).Want(200).JSON(&got)
	if got.Effective.Number != 1 || got.Pending.ID != target {
		t.Fatal(got)
	}
	post("session", "activate", map[string]string{"clause_version_id": target}).Want(200).JSON(&got)
	if got.Effective.ID != target || got.Effective.ApprovedBy != f.adminUser || got.Effective.ActivatedBy != testUserID || got.Effective.ActivatedByType != "member" {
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
	f.tryWrite("admin", "source", map[string]any{"base_revision_number": 1, "content_markdown": "## [BR-4] Rule\n**old**", "edit_kind_hint": "editorial"}).Want(200)
	if got := read(first.ID); got.Effective.Semantic == "" || got.Effective.Semantic != first.Effective.Semantic {
		t.Fatal(got)
	}
	f.fullWrite("admin", "source", 2, "moved")
	f.create("admin", "Destination", "destination", nil, nil, "## [BR-4] Renamed\n**old**")
	got := read(first.ID)
	if len(got.Lineage) != 3 || got.Lineage[1].Relation != "moved" || got.Lineage[2].Relation != "renamed" || got.Effective.Semantic == first.Effective.Semantic {
		t.Fatal(got)
	}
	f.tryWrite("admin", "destination", map[string]any{"base_revision_number": 1, "content_markdown": "## [BR-5] A\n## [BR-6] B", "lineage_hints": map[string][]string{"BR-4": {"BR-5", "BR-6"}}}).Want(200)
	got = read(first.ID)
	if len(got.Lineage) != 5 || got.Lineage[3].Relation != "split" || got.Lineage[3].To == got.Lineage[4].To {
		t.Fatal(got)
	}
}

func newClauseDraft(t *testing.T) issueBaselineTestEnv {
	t.Helper()
	env := newIssueBaselineTestEnv(t, false)
	env.f.tryWrite("admin", "rules", map[string]any{"base_revision_number": 3, "content_markdown": "## [BR-1] One\nProposed", "draft_clause_keys": []string{"BR-1"}}).Want(200)
	env.basis = env.target
	dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND version_state='draft'", env.clause).Scan(&env.target)
	return env
}

func (env issueBaselineTestEnv) approve(scope map[string]any) {
	env.f.t.Helper()
	body := map[string]any{"clause_version_id": env.target, "activation_rule": "on_bound_issues_done", "applies_to_scope": scope}
	testutil.Call(env.f.t, testHandler.baselineClauses, env.f.request("admin", "POST", "/pending-versions", body, map[string]string{"clauseId": env.clause})).Want(200)
}

func (env issueBaselineTestEnv) change(issue string) {
	env.f.t.Helper()
	issueBaselineTestRequest(env, "member", "POST", issue, issueBaselineTestBody(env, "changes", env.basis, env.target)).Want(200)
}

func (env issueBaselineTestEnv) milestone(issue string, n int) {
	env.f.t.Helper()
	testutil.Call(env.f.t, testHandler.LabrastroPatchEngineeringIssueMilestones, env.f.request("member", "PATCH", "/engineering/issue-milestones",
		map[string]any{"issue_ids": []string{issue}, "milestone": n}, nil)).Want(200)
}

func (env issueBaselineTestEnv) complete(wantEffective string, ids ...string) {
	t := env.f.t
	t.Helper()
	h := newEngineeringTestHandler()
	status := map[string]string{"status": "done"}
	if len(ids) == 1 {
		testutil.Call(t, h.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+ids[0], status), "id", ids[0])).Want(200)
	} else {
		var batch struct{ Updated int }
		testutil.Call(t, h.BatchUpdateIssues, newRequest("POST", "/api/issues/batch-update", map[string]any{"issue_ids": ids, "updates": status})).Want(200).JSON(&batch)
		if batch.Updated != len(ids) {
			t.Fatalf("updated %d of %d", batch.Updated, len(ids))
		}
	}
	var got struct{ Effective struct{ ID string } }
	testutil.Call(t, h.baselineClauses, env.f.request("member", "GET", "/baseline/clauses/"+env.clause, nil, map[string]string{"clauseId": env.clause})).Want(200).JSON(&got)
	if got.Effective.ID != wantEffective {
		t.Fatalf("after completing %v effective=%s, want %s", ids, got.Effective.ID, wantEffective)
	}
}

func TestClauseScopedActivation(t *testing.T) {
	t.Run("missing stored scope never promotes a bound change", func(t *testing.T) {
		env := newClauseDraft(t)
		issue := dbfx.Issue(t, "Change", testutil.Cols{"project_id": env.f.project})
		env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{issue}})
		env.change(issue)
		dbfx.Exec(t, "UPDATE project_baseline_clause_version SET applies_to_scope=NULL WHERE id=$1", env.target)
		env.complete(env.basis, issue)
	})
	t.Run("only eligible bindings count", func(t *testing.T) {
		env := newClauseDraft(t)
		cols := testutil.Cols{"project_id": env.f.project}
		a, b, c := dbfx.Issue(t, "First", cols), dbfx.Issue(t, "Outside", cols), dbfx.Issue(t, "Second", cols)
		env.change(b)
		env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{a, c}})
		if view, _ := readContractContext(env.f, b, "member"); view.Preview.Text != "" {
			t.Fatal("a pre-approval binding bypassed the approved issue list")
		}
		env.complete(env.basis, b)
		env.change(a)
		env.change(c)
		env.change(dbfx.Issue(t, "Outside and open", cols))
		env.complete(env.basis, a)
		env.complete(env.target, c, dbfx.Issue(t, "Unrelated", cols))
	})
	t.Run("outside completion cannot trigger an already satisfied rule", func(t *testing.T) {
		env := newClauseDraft(t)
		cols := testutil.Cols{"project_id": env.f.project}
		a, b := dbfx.Issue(t, "First", cols), dbfx.Issue(t, "Outside", cols)
		env.change(a)
		env.complete(env.basis, a)
		env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{a}})
		env.change(b)
		env.complete(env.basis, b, dbfx.Issue(t, "Unrelated", cols))
	})
	t.Run("new issues use creation time", func(t *testing.T) {
		env := newClauseDraft(t)
		cols := testutil.Cols{"project_id": env.f.project}
		old := dbfx.Issue(t, "Before", cols)
		env.approve(map[string]any{"kind": "new_issues"})
		env.change(old)
		if view, _ := readContractContext(env.f, old, "member"); view.Preview.Text != "" {
			t.Fatal("a new binding was mistaken for a new issue")
		}
		env.complete(env.basis, old)
		fresh := dbfx.Issue(t, "After", cols)
		env.change(fresh)
		if view, _ := readContractContext(env.f, fresh, "member"); len(view.Preview.AssembledClauses) != 1 || view.Preview.AssembledClauses[0].TargetClauseVersionID != env.target {
			t.Fatal(view)
		}
		env.complete(env.target, fresh)
	})
}

func TestClauseActivationWithLaterDraft(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	effective := env.target
	f.tryWrite("admin", "rules", map[string]any{"base_revision_number": 3, "content_markdown": "## [BR-1] One\nUpdated facts", "draft_clause_keys": []string{"BR-1"}, "edit_kind_hint": "fact_sync"}).Want(200)
	dbfx.QueryRow(t, `SELECT d.id FROM project_baseline_clause_version d JOIN project_baseline_clause_version e ON e.id=$1
 WHERE d.clause_id=$2 AND d.version_state='draft' AND d.edit_kind='contract_change' AND d.semantic_version_id<>e.semantic_version_id`, effective, env.clause).Scan(&env.target)
	cols := testutil.Cols{"project_id": f.project}
	a, b := dbfx.Issue(t, "First", cols), dbfx.Issue(t, "Second", cols)
	env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{a, b}})
	env.change(a)
	env.change(b)
	f.fullWrite("admin", "rules", 4, "## [BR-1] One\nlater draft")
	env.complete(effective, a)
	env.complete(env.target, b)
	const body = "## [BR-1] One\n**later draft**"
	var preview, history traceability.ImpactPreviewResult
	f.preview(map[string]any{"page_slug": "rules", "base_revision_number": 5, "content_markdown": body}).Want(200).JSON(&preview)
	f.fullWrite("admin", "rules", 5, body)
	f.preview(map[string]any{"page_slug": "rules", "from_revision": 5, "to_revision": 6}).Want(200).JSON(&history)
	for _, result := range []traceability.ImpactPreviewResult{preview, history} {
		if result.Outcome != "affected" || len(result.Changes) != 1 || result.Changes[0].Edit != "contract_change" || result.Changes[0].Reason == "" {
			t.Errorf("r%d -> r%d: %s %+v", result.From, result.To, result.Outcome, result.Changes)
		}
	}
	var row clauseView
	testutil.Call(t, testHandler.baselineClauses, f.request("member", "GET", "/baseline/clauses/"+env.clause, nil, map[string]string{"clauseId": env.clause})).Want(200).JSON(&row)
	if v := row.Effective; v.RevisionNumber != 6 || v.EditKind != "contract_change" || v.SemanticVersionID != v.ID {
		t.Fatal(v)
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

func TestClauseApprovalHidesPrivateScope(t *testing.T) {
	env := newClauseDraft(t)
	private := dbfx.Project(t, "Private", testutil.Cols{"visibility": "private"})
	hidden := dbfx.Issue(t, "Private issue", testutil.Cols{"project_id": private})
	visible := dbfx.Issue(t, "Visible issue", testutil.Cols{"project_id": env.f.project})
	env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{hidden, visible}})
	var row clauseView
	response := testutil.Call(t, testHandler.baselineClauses, env.f.request("member", "GET", "/baseline/clauses/"+env.clause, nil, map[string]string{"clauseId": env.clause})).Want(200).JSON(&row)
	v := row.Pending
	if strings.Contains(response.Text(), hidden) || v.Restricted != 1 || len(v.IssueIdentifiers) != 1 || v.Scope.IssueIDs[0].String() != visible {
		t.Fatal("expected one visible issue and a restricted count in both pending and history")
	}
}

func TestClauseSemanticInheritance(t *testing.T) {
	const rule = "## [BR-4] Refund\nRefund deadline is 30 minutes."
	const list = "## [BR-4] Refund\n- 30 minutes."
	const spec = "\n\n```vdmsl\nvalues limit : nat = 30;\n```"
	textChange := strings.Replace(rule, "30", "60", 1) + spec
	specChange := rule + strings.Replace(spec, "30", "60", 1)
	for _, tc := range []struct{ name, original, body, hint, edit string }{
		{"list format", list + spec, strings.Replace(list, "30", "**30**", 1) + spec, "", "editorial"},
		{"direct", rule + spec, textChange, "", "contract_change"},
		{"editorial", rule + spec, textChange, "editorial", "contract_change"},
		{"fact", rule + spec, textChange, "fact_sync", "contract_change"},
		{"spec editorial", rule + spec, specChange, "editorial", "contract_change"},
		{"spec fact", rule + spec, specChange, "fact_sync", "contract_change"},
		{"pasted receipt", rule + spec, strings.Replace(rule, "Refund deadline", "> Delivery · Issue issue · merged PR #12 (pr)\n\nRefund deadline", 1) + spec, "fact_sync", "contract_change"},
		{"format", rule + spec, strings.Replace(rule, "30", "**30**", 1) + spec, "", "editorial"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newBaselineWikiFixture(t)
			f.enable()
			f.create("admin", "Rules", "rules", nil, nil, tc.original)
			read := func() clauseView {
				var rows []clauseView
				testutil.Call(t, testHandler.baselineClauses, f.request("admin", "GET", "/baseline/clauses", nil, nil)).Want(200).JSON(&rows)
				return rows[0]
			}
			first := read()
			env := issueBaselineTestEnv{f: f, clause: first.ID.String()}
			dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE clause_id=$1", env.clause)
			issue := dbfx.Issue(t, "Refund", testutil.Cols{"project_id": f.project})
			bind := func(v *clauseVersionView) string {
				issueBaselineTestRequest(env, "member", "POST", issue, issueBaselineTestBody(env, "follows", "", v.ID.String())).Want(200)
				c, _ := readContractContext(f, issue, "member")
				return c.Preview.SnapshotSHA256
			}
			before := bind(first.Effective)
			_, post := traceDelivery(t, &f, issue)
			post("member", "primary_review", "").Want(201)
			preview := func(req map[string]any) {
				var result traceability.ImpactPreviewResult
				f.preview(req).Want(200).JSON(&result)
				if len(result.Changes) != 1 || result.Changes[0].Edit != tc.edit || (tc.edit == "contract_change" && result.Changes[0].Reason == "") {
					t.Errorf("preview: %+v", result.Changes)
				}
			}
			req := map[string]any{"page_slug": "rules", "base_revision_number": 1, "content_markdown": tc.body}
			if tc.hint != "" {
				req["edit_kind_hint"] = tc.hint
			}
			preview(req)
			delete(req, "page_slug")
			f.tryWrite("task", "rules", req).Want(200)
			preview(map[string]any{"page_slug": "rules", "from_revision": 1, "to_revision": 2})
			next := read().Effective
			changed := tc.edit == "contract_change"
			if next.ID == first.Effective.ID || !next.SemanticVersionID.Valid || next.EditKind != tc.edit || (next.SemanticVersionID != first.Effective.SemanticVersionID) != changed {
				t.Errorf("effective v%d: %s, semantic %s", next.RevisionNumber, next.EditKind, next.SemanticVersionID)
			}
			pinned, _ := readContractContext(f, issue, "member")
			if pinned.Preview.SnapshotSHA256 != before {
				t.Fatal("save rewrote a pinned binding")
			}
			if after := bind(next); before == "" || after == "" || (before != after) != changed {
				t.Errorf("snapshot %s -> %s", before, after)
			}
			var matrix struct{ Items []traceRow }
			f.matrix("issue=" + issue).Want(200).JSON(&matrix)
			verdict := matrix.Items[0].Bindings[0].Verdicts[0]
			want := "valid"
			if changed {
				want = "stale_contract"
			}
			if verdict.Validity != want || verdict.Clause.TargetClauseVersionID != first.Effective.ID.String() {
				t.Errorf("original review: %+v", verdict)
			}
		})
	}
}

func TestClausePreviewPendingTarget(t *testing.T) {
	env := newClauseDraft(t)
	env.approve(map[string]any{"kind": "new_issues"})
	env.f.fullWrite("admin", "rules", 4, "## [BR-1] One\nProposed\n\n## [BR-2] Two\nOther")
	preview := func(from int, key string) []approvalReceipt {
		t.Helper()
		var result struct{ Approvals []approvalReceipt }
		env.f.preview(map[string]any{"page_slug": "rules", "from_revision": from, "to_revision": 5, "clause_id": key}).Want(200).JSON(&result)
		return result.Approvals
	}
	if got := preview(3, ""); len(got) != 1 || got[0].ID != env.target {
		t.Fatal(got)
	}
	if got := preview(3, "BR-2"); len(got) != 0 {
		t.Fatal(got)
	}
	if got := preview(0, "BR-1"); len(got) != 1 || got[0].ID != env.target {
		t.Fatal(got)
	}
}

func TestClauseRequiredChanges(t *testing.T) {
	for _, rule := range []string{"manual_decider", "on_bound_issues_done"} {
		t.Run(rule, func(t *testing.T) {
			env := newClauseDraft(t)
			cols := testutil.Cols{"project_id": env.f.project}
			a, b, c := dbfx.Issue(t, "First", cols), dbfx.Issue(t, "Outside", cols), dbfx.Issue(t, "Second", cols)
			ids := []string{a, c}
			scope := map[string]any{"kind": "bound_issues", "issue_ids": ids, "required_issue_ids": ids}
			call := func(path string, body any) *testutil.Response {
				return testutil.Call(t, testHandler.baselineClauses, env.f.request("admin", "POST", path, body, map[string]string{"clauseId": env.clause}))
			}
			activate := func() *testutil.Response {
				return call("/activate", map[string]string{"clause_version_id": env.target})
			}
			call("/pending-versions", map[string]any{"clause_version_id": env.target, "activation_rule": rule, "applies_to_scope": scope}).Want(200)
			env.change(a)
			issueBaselineTestRequest(env, "member", "POST", c, issueBaselineTestBody(env, "verifies", "", env.target)).Want(200)
			env.complete(env.basis, a)
			activate().Want(409)
			progress := func() approvalReceipt {
				var result struct{ Approvals []approvalReceipt }
				env.f.preview(map[string]any{"page_slug": "rules", "from_revision": 3, "to_revision": 4}).Want(200).JSON(&result)
				return result.Approvals[0]
			}
			if p := progress().Progress; p.Changes != 1 || p.Done != 1 || p.Missing != 1 || !p.Bound[a] || p.CanActivate || p.Recovery != "bind_changes" {
				t.Fatal(p)
			}
			env.change(c)
			if p := progress().Progress; p.Waiting != 1 || p.Missing != 0 || p.CanActivate || p.Recovery != "complete_changes" {
				t.Fatal(p)
			}
			activate().Want(409)
			issueBaselineTestRequest(env, "member", "POST", c, issueBaselineTestBody(env, "changes", env.basisSemanticSame, env.basis)).Want(200)
			env.change(b)
			env.complete(env.basis, b)
			if p := progress().Progress; p.Missing != 1 || p.Changes != 1 || p.CanActivate {
				t.Fatal(p)
			}
			env.change(c)
			if rule == "manual_decider" {
				env.complete(env.basis, c)
				if !progress().Progress.CanActivate {
					t.Fatal("manual decision blocked")
				}
				activate().Want(200)
			} else {
				env.complete(env.target, c)
			}
		})
	}
	t.Run("legacy selection remains a filter", func(t *testing.T) {
		env := newClauseDraft(t)
		cols := testutil.Cols{"project_id": env.f.project}
		a, c := dbfx.Issue(t, "First", cols), dbfx.Issue(t, "Second", cols)
		env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{a, c}})
		env.change(a)
		env.complete(env.target, a)
	})
}

func TestClauseRequiredAccess(t *testing.T) {
	env := newClauseDraft(t)
	private := newBaselineWikiFixture(t)
	private.enable()
	dbfx.Exec(t, "UPDATE project SET visibility='private' WHERE id=$1", private.project)
	hidden := dbfx.Issue(t, "Restricted", testutil.Cols{"project_id": private.project})
	visible := dbfx.Issue(t, "Visible", testutil.Cols{"project_id": env.f.project})
	scope := map[string]any{"kind": "bound_issues", "issue_ids": []string{hidden, visible}}
	approve := func(required any) *testutil.Response {
		scope["required_issue_ids"] = required
		body := map[string]any{"activation_rule": "on_bound_issues_done", "applies_to_scope": scope, "clause_version_id": env.target}
		return testutil.Call(t, testHandler.baselineClauses, env.f.request("admin", "POST", "/pending-versions", body, map[string]string{"clauseId": env.clause}))
	}
	approve(nil).Want(400)
	approve([]string{}).Want(400)
	approve([]string{visible, visible}).Want(422)
	approve([]string{dbfx.Issue(t, "Outside", testutil.Cols{"project_id": env.f.project})}).Want(422)
	approve([]string{hidden}).Want(422)
	addProjectMemberRow(t, private.project, env.f.adminUser)
	approve([]string{hidden}).Want(200)
	issueBaselineTestRequest(env, "admin", "POST", hidden, issueBaselineTestBody(env, "changes", env.basis, env.target)).Want(200)
	env.change(visible)
	env.complete(env.basis, visible)
	var row clauseView
	response := testutil.Call(t, testHandler.baselineClauses, env.f.request("member", "GET", "/baseline/clauses/"+env.clause, nil, map[string]string{"clauseId": env.clause})).Want(200).JSON(&row)
	if strings.Contains(response.Text(), hidden) || row.Pending.Restricted != 1 || row.Pending.Progress.Waiting != 1 || row.Pending.Progress.CanActivate {
		t.Fatal("restricted change leaked or discarded")
	}
}

func TestClauseReplaceRequiredApproval(t *testing.T) {
	env := newClauseDraft(t)
	issue := dbfx.Issue(t, "Required", testutil.Cols{"project_id": env.f.project})
	ids := []string{issue}
	env.approve(map[string]any{"kind": "bound_issues", "issue_ids": ids, "required_issue_ids": ids})
	env.f.fullWrite("admin", "rules", 4, "## [BR-1] One\nReplacement")
	var draft string
	dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND version_state='draft'", env.clause).Scan(&draft)
	body := map[string]any{"clause_version_id": draft, "activation_rule": "manual_decider", "applies_to_scope": map[string]string{"kind": "new_issues"}}
	post := func() *testutil.Response {
		return testutil.Call(t, testHandler.baselineClauses, env.f.request("admin", "POST", "/pending-versions", body, map[string]string{"clauseId": env.clause}))
	}
	post().Want(409)
	body["replaces_pending_version_id"] = env.target
	var view clauseView
	post().Want(200).JSON(&view)
	if view.Pending.ID.String() != draft || view.Versions[1].VersionState != "retired" || len(view.Versions[1].Scope.Required) != 1 {
		t.Fatal("replacing an approval rewrote its history")
	}
}

func TestClauseLateRequiredBinding(t *testing.T) {
	env := newClauseDraft(t)
	cols := testutil.Cols{"project_id": env.f.project}
	a, b := dbfx.Issue(t, "Required", cols), dbfx.Issue(t, "Outside", cols)
	env.approve(map[string]any{"kind": "bound_issues", "issue_ids": []string{a}, "required_issue_ids": []string{a}})
	env.complete(env.basis, a)
	env.change(a)
	env.change(b)
	env.complete(env.basis, b)
	testutil.Call(t, testHandler.baselineClauses, env.f.request("admin", "POST", "/activate", map[string]string{"clause_version_id": env.target}, map[string]string{"clauseId": env.clause})).Want(200)
}
