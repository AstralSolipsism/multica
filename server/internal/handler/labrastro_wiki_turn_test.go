package handler

import (
	"net/http"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func refundConversation(t *testing.T) *wikiAgentFixture {
	f := newBaselineWikiFixture(t)
	f.enable()
	dbfx.Exec(t, "UPDATE project SET lead_type='member',lead_id=$1 WHERE id=$2", testUserID, f.project)
	f.create("session", "Refunds", "rules", nil, nil, "## [RF-1] Refund window\n30 minutes")
	a := bindWikiAgent(t, f)
	router := a.route.(chi.Router)
	testHandler.RegisterLabrastroImpactPreviewRoutes(router)
	testHandler.RegisterLabrastroImpactApplyRoutes(router)
	router.Get("/api/projects/{id}/baseline/clauses", testHandler.baselineClauses)
	router.Post("/api/projects/{id}/baseline/clauses/{clauseId}/activate", testHandler.baselineClauses)
	router.Route("/api/issues/{id}", func(r chi.Router) {
		testHandler.RegisterLabrastroIssueClauseBindingRoutes(r)
		testHandler.RegisterLabrastroReviewVerdictRoutes(r)
	})
	return a
}

func (a *wikiAgentFixture) say(question string) string {
	a.t.Helper()
	var answer struct {
		ID      string `json:"task_id"`
		Sources []string
	}
	a.call("session", "POST", "/sessions", map[string]any{"question": question}).Want(202).JSON(&answer)
	if len(answer.Sources) != 1 || answer.Sources[0] != "project:"+a.project {
		a.t.Fatal(answer)
	}
	return answer.ID
}

func (a *wikiAgentFixture) runInput(id string) {
	a.t.Helper()
	dbfx.Exec(a.t, "UPDATE agent_task_queue SET status='running' WHERE id=$1", id)
	a.token = inboxTaskCredential(a.t, id, a.agent, testWorkspaceID, testUserID)
}

func (a *wikiAgentFixture) execute(path string, body any) *testutil.Response {
	a.t.Helper()
	return a.asAgent(newRequest("POST", path, body))
}

func (a *wikiAgentFixture) proposeRefund() string {
	a.t.Helper()
	var p struct{ ID string }
	a.call("agent", "POST", "/proposals", map[string]any{"page_slug": "rules", "section": "RF-1", "edit_kind": "contract_change", "content_markdown": "60 minutes", "base_revision_number": 1, "reason": "Allow later refunds"}).Want(201).JSON(&p)
	return p.ID
}

func TestWikiIsolatedWriteRoutes(t *testing.T) {
	a := refundConversation(t)
	a.runInput(a.say("Review the refund policy."))
	issue := dbfx.Issue(t, "Refund API", testutil.Cols{"project_id": a.project})
	other := dbfx.Project(t, "Other project")
	proposal := a.proposeRefund()
	// No rejected request may reach a writer, even one with its own access checks.
	auth := middleware.Auth(testHandler.Queries, nil, nil)(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		t.Errorf("dispatched %s %s", r.Method, r.URL.Path)
	}))
	for _, req := range []*http.Request{
		newRequest("POST", "/api/issues/"+issue+"/comments", nil),
		newRequest("POST", "/api/issues/invalid/baseline-bindings", nil),
		newRequest("POST", "/api/issues/invalid/verdicts", nil),
		newRequest("POST", "/api/projects/"+a.project+"/wiki-agent/proposals/"+proposal+"/other", nil),
		newRequest("POST", "/api/projects/"+other+"/baseline/impact-apply", nil),
		newRequest("POST", "/api/projects/"+other+"/wiki-agent/permissions", nil),
		newRequest("POST", "/api/projects/"+a.project+"/baseline/clauses/"+proposal+"/pending-versions", nil),
		newRequest("POST", "/api/projects/"+other+"/baseline/clauses/"+proposal+"/activate", nil),
		newRequest("PUT", "/api/issues/"+issue+"/baseline-bindings", nil),
	} {
		req.Header.Set("Authorization", "Bearer "+a.token)
		if got := testutil.Call(t, auth.ServeHTTP, req).Want(403).Map()["error"]; got != "wiki_agent_proposal_required" {
			t.Fatalf("%s %s: %v", req.Method, req.URL.Path, got)
		}
	}
}

func (a *wikiAgentFixture) rejectInstruction(proposal, source string) {
	a.t.Helper()
	body := map[string]any{"decision": "approved_pending", "base_revision_number": 1, "decision_input_id": source}
	wantBaselineWikiCode(a.t, a.call("agent", "POST", "/proposals/"+proposal+"/decide", body), 403, "invalid_decision_source")
	if dbfx.Count(a.t, "SELECT count(*) FROM project_wiki_change_proposal WHERE id=$1 AND status='pending'", proposal) != 1 {
		a.t.Fatal("invalid instruction changed the proposal")
	}
}

func TestWikiPreviousEpochInstruction(t *testing.T) {
	a := refundConversation(t)
	dbfx.Exec(t, "UPDATE project SET lead_type='agent',lead_id=$1 WHERE id=$2", a.agent, a.project)
	old := a.say("Approve the refund change.")
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": nil}).Want(200)
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": a.agent}).Want(200)
	a.runInput(a.say("Propose a one-hour refund window."))
	a.rejectInstruction(a.proposeRefund(), old)
}

func TestWikiRestrictedTurns(t *testing.T) {
	a := refundConversation(t)
	dbfx.Exec(t, "UPDATE project SET lead_type='agent',lead_id=$1 WHERE id=$2", a.agent, a.project)
	before := a.create("session", "Ledger", "ledger", nil, nil, "## [L-1] Posting\nDaily")
	after := a.fullWrite("session", "ledger", 1, "## [L-1] Posting\nHourly [[unknown]]")
	plan := impactPlan{Basis: before.Revision.ID, Source: after.Revision.ID}
	input := a.call("session", "POST", "/sessions", map[string]any{
		"page_slug": "rules", "section": "RF-1", "to_revision": 1, "question": "Submit this proposal",
		"intent_proposal": map[string]any{"binding_epoch": 1, "content_markdown": "60 minutes", "reason": "Allow later refunds"},
	}).Want(202).Map()["task_id"].(string)
	a.runInput(input)
	proposal := a.proposeRefund()
	assertRestricted := func(task string) {
		t.Helper()
		a.permission(task, 0, true, true).Want(403)
		decision := map[string]any{"decision": "approved_pending", "base_revision_number": 1, "decision_reason": "Extend refunds"}
		wantBaselineWikiCode(t, a.call("agent", "POST", "/proposals/"+proposal+"/decide", decision), 403, "wiki_agent_proposal_required")
		wantBaselineWikiCode(t, a.execute("/api/projects/"+a.project+"/baseline/impact-apply", plan), 403, "wiki_agent_proposal_required")
		if dbfx.Count(t, "SELECT count(*) FROM project_wiki_change_proposal WHERE id=$1 AND status='pending'", proposal) != 1 {
			t.Fatal("restricted task changed the proposal")
		}
	}
	assertRestricted(input)
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", input)
	scan := a.scan()
	a.runInput(scan)
	assertRestricted(scan)
	a.finish(scan)
	page := a.call("session", "POST", "/sessions", map[string]any{
		"page_slug": "rules", "section": "RF-1", "to_revision": 1, "question": "Explain the rule.",
	}).Want(202).Map()["task_id"].(string)
	a.runInput(page)
	assertRestricted(page)
	a.finish(page)
	a.runInput(a.say("What is still pending?"))
	a.rejectInstruction(proposal, scan)
	a.rejectInstruction(proposal, input)
}

func (a *wikiAgentFixture) permission(input string, base int, decide, execute bool) *testutil.Response {
	a.t.Helper()
	return a.call("agent", "POST", "/permissions", map[string]any{"binding_epoch": 1, "base_revision": base, "input_id": input, "can_decide": decide, "can_execute": execute})
}

func (a *wikiAgentFixture) finish(input string) {
	a.t.Helper()
	dbfx.Exec(a.t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", input)
}

func (a *wikiAgentFixture) refundRecheck() (string, map[string]any) {
	a.t.Helper()
	issue := dbfx.Issue(a.t, "Refund API", testutil.Cols{"project_id": a.project})
	pr, _ := traceDelivery(a.t, &a.baselineWikiFixture, issue)
	body := qaRecheckRequest(a.baselineWikiFixture, issue, pr, "api/orders.go")
	body["summary"] = "Verify the refund window"
	return "/api/issues/" + issue + "/verdicts", body
}

func TestWikiQARecheck(t *testing.T) {
	a := refundConversation(t)
	path, body := a.refundRecheck()
	first := a.say("Grant execution only. Recheck the refund window.")
	a.runInput(first)
	a.permission(first, 0, false, true).Want(200)
	body["decision_input_id"] = first
	wantBaselineWikiCode(t, a.execute(path, body), 403, "engineering_not_decider")
	a.finish(first)
	input := a.say("Grant decision rights and request a recheck of api/orders.go. Private context.")
	a.runInput(input)
	a.permission(input, 1, true, false).Want(200)
	body["decision_input_id"] = input
	var request verdictItem
	a.execute(path, body).Want(201).JSON(&request)
	var list verdictList
	history := a.asAgent(newRequest("GET", path, nil)).Want(200).JSON(&list).Text()
	if len(list.Items) != 1 || list.Items[0].ID != request.ID || strings.Contains(history, "Private context") {
		t.Fatal(history)
	}
	v := list.Items[0]
	if v.ActorID.String() != a.agent || v.TaskID.String() != input || v.QA == nil || !v.QA.Decider || !v.QA.RequestRecheck ||
		v.QA.DecisionMember != testUserID || v.QA.DecisionInput != input || v.QA.DecisionReason != "" {
		t.Fatal(v)
	}
	delete(body, "decision_input_id")
	body["request_recheck"], body["verdict"] = false, "approved"
	wantBaselineWikiCode(t, a.execute(path, body), 403, "wiki_agent_proposal_required")
	body["recheck_of"] = request.ID
	wantBaselineWikiCode(t, a.execute(path, body), 403, "wiki_agent_proposal_required")
	delete(body, "recheck_of")
	body["request_recheck"], body["verdict"] = true, "blocked"
	wantBaselineWikiCode(t, a.execute(path, body), 422, "invalid_decision_source")
	next := a.say("You may request a second check if the ledger needs it.")
	body["decision_reason"] = "The ledger still uses the old window."
	wantBaselineWikiCode(t, a.execute(path, body), 409, "wiki_input_superseded")
	a.finish(input)
	a.runInput(next)
	var delegated verdictItem
	a.execute(path, body).Want(201).JSON(&delegated)
	if delegated.QA == nil || delegated.QA.DecisionReason != body["decision_reason"] || delegated.QA.DecisionMember != "" || delegated.QA.DecisionInput != "" {
		t.Fatal(delegated)
	}
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": nil}).Want(200)
	wantBaselineWikiCode(t, a.execute(path, body), 403, "wiki_agent_epoch_stale")
}

func TestWikiPermissionBindingEpoch(t *testing.T) {
	a := refundConversation(t)
	grant := a.say("Grant both decision and execution rights for refunds.")
	a.runInput(grant)
	a.permission(grant, 0, true, true).Want(200)
	a.finish(grant)

	rejectGrant := func(epoch any) {
		t.Helper()
		body := map[string]any{"binding_epoch": epoch, "base_revision": 1, "can_decide": true, "can_execute": true}
		wantBaselineWikiCode(t, a.call("session", "POST", "/permissions", body), 403, "wiki_agent_epoch_stale")
		if dbfx.Count(t, "SELECT count(*) FROM project_wiki_agent_permission WHERE project_id=$1", a.project) != 1 {
			t.Fatal("rejected grant changed permission history")
		}
	}
	unbound := a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": nil}).Want(200).Map()
	rejectGrant(unbound["binding_epoch"])
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": a.agent}).Want(200)
	rejectGrant(1)

	a.runInput(a.say("Apply the prior refund delegation."))
	state := a.call("agent", "GET", "", nil).Want(200).Map()
	p := state["permissions"].(map[string]any)
	if p["revision"] != float64(1) || p["can_decide"] != false || p["can_execute"] != false ||
		state["can_decide"] != false || state["can_execute"] != false {
		t.Fatal(state)
	}
	path := "/proposals/" + a.proposeRefund() + "/decide"
	decision := map[string]any{"decision": "effective", "base_revision_number": 1, "decision_reason": "One hour is within scope."}
	wantBaselineWikiCode(t, a.call("agent", "POST", path, decision), 403, "engineering_not_decider")
	a.call("session", "POST", path, map[string]any{"decision": "effective"}).Want(200)
	wantBaselineWikiCode(t, a.execute("/api/projects/"+a.project+"/baseline/impact-apply", a.impactPlan(1, 2)), 403, "wiki_execution_denied")
}

func TestWikiPermissionSuperseded(t *testing.T) {
	a := refundConversation(t)
	grant := a.say("Grant both decision and execution rights for refunds.")
	a.runInput(grant)
	a.say("Cancel that grant. Leave the permissions unchanged.")
	wantBaselineWikiCode(t, a.permission(grant, 0, true, true), 409, "wiki_input_superseded")
	if dbfx.Count(t, "SELECT count(*) FROM project_wiki_agent_permission WHERE project_id=$1", a.project) != 0 {
		t.Fatal("superseded instruction granted permissions")
	}
}

func TestWikiClauseDecisionAccess(t *testing.T) {
	a := refundConversation(t)
	other := refundConversation(t)
	binding := other.call("session", "PATCH", "", map[string]any{"wiki_agent_id": a.agent}).Want(200).Map()
	other.call("session", "POST", "/permissions", map[string]any{
		"binding_epoch": binding["binding_epoch"], "base_revision": 0, "can_decide": true, "can_execute": false,
	}).Want(200)

	check := func(project string, want bool) {
		t.Helper()
		var rows []map[string]any
		a.asAgent(newRequest("GET", "/api/projects/"+project+"/baseline/clauses", nil)).Want(200).JSON(&rows)
		if len(rows) != 1 || rows[0]["can_decide"] != want {
			t.Fatalf("project %s: want can_decide=%t, got %v", project, want, rows)
		}
	}
	grant := a.say("Allow refund decisions in this project.")
	a.runInput(grant)
	check(a.project, false)
	a.permission(grant, 0, true, false).Want(200)
	check(a.project, true)
	check(other.project, false)
	path, body := other.refundRecheck()
	body["decision_reason"] = "Verify the boundary"
	wantBaselineWikiCode(t, a.execute(path, body), 403, "wiki_agent_epoch_stale")
}

func TestWikiProjectConversation(t *testing.T) {
	for _, mode := range []string{"reserved", "delegated"} {
		t.Run(mode, func(t *testing.T) {
			a := refundConversation(t)
			grant := a.say("Grant permission to decide and execute. You may decide refund windows up to one hour.")
			a.runInput(grant)
			a.permission(grant, 0, true, true).Want(200)
			a.finish(grant)
			cols := testutil.Cols{"project_id": a.project, "status": "todo"}
			api, books, support := dbfx.Issue(t, "Refund API", cols), dbfx.Issue(t, "Reconcile ledger", cols), dbfx.Issue(t, "Support copy", cols)
			dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE target_project_id=$1", a.project)
			policy := "From now on ask me first. Keep your platform permissions."
			if mode == "delegated" {
				policy = "You decide on refund windows up to one hour. Ask above that."
			}
			a.say(policy)
			a.say("What would change if we allowed one hour? Don't change anything yet.")
			first := a.say("Wait for API and support. Propose the change.")
			a.runInput(first)
			proposal := a.proposeRefund()
			path := "/proposals/" + proposal + "/decide"
			approval := map[string]any{"decision": "approved_pending", "base_revision_number": 1, "activation_rule": "on_bound_issues_done", "decision_input_id": first}
			next := a.say("Replace support with ledger reconciliation. Both it and the API must finish.")
			wantBaselineWikiCode(t, a.call("agent", "POST", path, approval), 409, "wiki_input_superseded")
			a.finish(first)
			a.runInput(next)
			ids := []string{api, books}
			scope := map[string]any{"kind": "bound_issues", "issue_ids": ids, "required_issue_ids": ids}
			approval["applies_to_scope"] = scope
			var result struct{ Approvals []approvalReceipt }
			base := "/api/projects/" + a.project + "/baseline/"
			a.execute(base+"impact-preview", map[string]any{"proposal_id": proposal, "page_slug": "rules", "applies_to_scope": scope, "activation_rule": approval["activation_rule"]}).Want(200).JSON(&result)
			if len(result.Approvals) != 1 || result.Approvals[0].Progress.Missing != 2 {
				t.Fatal(result)
			}
			var history struct {
				Turns      []struct{ Question string }
				CanDecide  bool `json:"can_decide"`
				CanExecute bool `json:"can_execute"`
			}
			a.call("agent", "GET", "", nil).Want(200).JSON(&history)
			if !history.CanDecide || !history.CanExecute || len(history.Turns) != 5 || history.Turns[3].Question != policy {
				t.Fatal(history)
			}
			if mode == "reserved" {
				if dbfx.Count(t, "SELECT count(*) FROM project_wiki_change_proposal WHERE id=$1 AND status='pending'", proposal) != 1 {
					t.Fatal("preview approved the proposal")
				}
				a.finish(next)
				next = a.say("Approve that corrected plan and assign both.")
				a.runInput(next)
				approval["decision_input_id"] = next
			} else {
				delete(approval, "decision_input_id")
				approval["decision_reason"] = "A 40-minute refund now qualifies and one hour is within delegated scope."
			}
			a.call("agent", "POST", path, approval).Want(200).JSON(&result)
			var receipts []db.ProjectWikiChangeProposal
			resp := a.call("agent", "GET", "/proposals", nil).Want(200)
			resp.JSON(&receipts)
			p := receipts[0]
			if p.DecidedBy.String() != a.agent || p.DecidedByType.String != "agent" || p.DecisionTaskID.String() != next || strings.Contains(resp.Body.String(), policy) {
				t.Fatal(p)
			}
			if mode == "reserved" && (p.DecisionInputID.String() != next || p.DecisionMemberID.String() != testUserID) || mode == "delegated" && (p.DecisionInputID.Valid || p.DecisionReason.String != approval["decision_reason"]) {
				t.Fatal(p)
			}
			v := result.Approvals[0]
			var basis string
			dbfx.QueryRow(t, "SELECT effective_version_id FROM project_baseline_clause WHERE id=$1", v.Clause).Scan(&basis)
			bind := func(id string) *testutil.Response {
				return a.execute("/api/issues/"+id+"/baseline-bindings", map[string]any{"relation_kind": "changes", "project_id": a.project, "clause_id": v.Clause, "basis_clause_version_id": basis, "target_clause_version_id": v.ID})
			}
			bind(support).Want(403)
			bind(api).Want(200)
			bind(books).Want(200)
			a.finish(next)
			a.runInput(a.say("Retry the API assignment."))
			bind(api).Want(200)
			if dbfx.Count(t, "SELECT count(*) FROM issue_baseline_clause_binding WHERE target_clause_version_id=$1 AND executed_by=$2 AND execution_task_id=$3", v.ID, a.agent, next) != 2 || dbfx.Count(t, "SELECT count(*) FROM project_baseline_clause_version WHERE id=$1 AND approved_by=$2 AND version_state='approved_pending'", v.ID, a.agent) != 1 {
				t.Fatal("wrong signer or work")
			}
		})
	}
}

func TestWikiConversationImpactReplay(t *testing.T) {
	t.Run("standing", func(t *testing.T) { testWikiImpactReplay(t, false) })
	t.Run("one-off", func(t *testing.T) { testWikiImpactReplay(t, true) })
}

func testWikiImpactReplay(t *testing.T, oneOff bool) {
	a := refundConversation(t)
	a.create("session", "Map", "map", nil, nil, "```c4\nspecification { element system }\nmodel { billing = system 'Billing' { metadata { path 'api/billing' clause 'rules#RF-1' } } }\n```")
	for _, bad := range []map[string]any{{"page_slug": ""}, {"section": "RF-1"}, {"to_revision": 1}, {"from_revision": 0}, {"section": ""}, {"page_slug": nil}} {
		bad["question"] = "What changed?"
		a.call("session", "POST", "/sessions", bad).Want(400)
	}
	task := a.say("Grant execution rights only. Arrange implementation after approval.")
	a.runInput(task)
	proposal := a.proposeRefund()
	path := "/proposals/" + proposal + "/decide"
	body := map[string]any{"decision": "approved_pending", "base_revision_number": 1, "decision_reason": "Within scope"}
	a.call("agent", "POST", path, body).Want(403)
	a.permission(task, 0, false, true).Want(200)
	a.call("agent", "POST", path, body).Want(403)
	a.call("agent", "POST", path, map[string]any{"decision": "approved_pending", "base_revision_number": 1, "decision_input_id": task}).Want(403)
	base := "/api/projects/" + a.project + "/baseline/"
	a.execute(base+"impact-preview", map[string]any{"page_slug": "rules", "proposal_id": proposal}).Want(200)
	a.call("session", "POST", path, map[string]any{"decision": "approved_pending"}).Want(200)
	var plan impactPlan
	a.execute(base+"impact-preview", map[string]any{"page_slug": "rules", "from_revision": 1, "to_revision": 2}).Want(200).JSON(&plan)
	if oneOff {
		a.finish(task)
		task = a.say("Revoke the standing grant.")
		a.runInput(task)
		a.permission(task, 1, false, false).Want(200)
		a.finish(task)
		task = a.say("Create just the approved billing task.")
		a.runInput(task)
		wantBaselineWikiCode(t, a.execute(base+"impact-apply", plan), 403, "wiki_execution_denied")
		plan.DecisionInput = parseUUID(task)
	}
	var result impactResult
	for _, repeat := range []bool{false, true} {
		a.execute(base+"impact-apply", plan).Want(200).JSON(&result)
		if len(result.Results) != 1 || result.Results[0].Replayed != repeat || result.Results[0].ExecutionTaskID.String() != task || result.Results[0].ExecutedBy.String() != a.agent {
			t.Fatal(result)
		}
		if !repeat {
			t.Cleanup(func() { deleteTestIssue(t, result.Results[0].IssueID) })
		}
	}
	a.say("Stop. I'll decide from now on.")
	a.execute(base+"impact-apply", plan).Want(409)
}

func TestWikiInstructionAudience(t *testing.T) {
	a := refundConversation(t)
	dbfx.Exec(t, "UPDATE project SET lead_type='agent',lead_id=$1 WHERE id=$2", a.agent, a.project)
	dbfx.Exec(t, "UPDATE agent SET visibility='workspace',permission_mode='public_to' WHERE id=$1", a.agent)
	dbfx.Insert(t, "agent_invocation_target", testutil.Cols{"agent_id": a.agent, "target_type": "workspace", "target_id": testWorkspaceID})
	dbfx.Exec(t, "UPDATE project_engineering SET decider_member_ids=ARRAY[$1::uuid] WHERE project_id=$2", a.memberUser, a.project)
	other := a.say("Private instruction")
	input := a.call("member", "POST", "/sessions", map[string]any{"question": "They said to approve."}).Want(202).Map()["task_id"].(string)
	a.runInput(input)
	// The credential belongs to an owner, but the speaker is a member.
	a.permission(input, 0, true, true).Want(403)
	a.permission(other, 0, true, true).Want(403)
	if strings.Contains(a.call("agent", "GET", "", nil).Want(200).Body.String(), "Private instruction") {
		t.Fatal("another member's turn leaked")
	}
	path := "/proposals/" + a.proposeRefund() + "/decide"
	body := map[string]any{"base_revision_number": 1, "decision": "approved_pending", "decision_input_id": other}
	wantBaselineWikiCode(t, a.call("session", "POST", path, body), 400, "invalid_request")
	wantBaselineWikiCode(t, a.call("agent", "POST", path, body), 403, "invalid_decision_source")
	body["decision_input_id"] = input
	wantBaselineWikiCode(t, a.call("agent", "POST", path, body), 403, "engineering_not_decider")
	recheckPath, recheck := a.refundRecheck()
	recheck["decision_input_id"] = input
	wantBaselineWikiCode(t, a.execute(recheckPath, recheck), 403, "engineering_not_decider")
	delete(body, "decision_input_id")
	a.call("agent", "POST", path, body).Want(422)
	body["decision_reason"] = "Within delegated scope"
	wantBaselineWikiCode(t, a.call("session", "POST", path, body), 400, "invalid_request")
	body["base_revision_number"] = 2
	a.call("agent", "POST", path, body).Want(409)
	dbfx.Exec(t, "UPDATE project SET lead_type='member', lead_id=$1 WHERE id=$2", testUserID, a.project)
	body["base_revision_number"] = 1
	a.call("agent", "POST", path, body).Want(403)
	if dbfx.Count(t, "SELECT count(*) FROM project_wiki_change_proposal WHERE project_id=$1 AND status='pending'", a.project) != 1 {
		t.Fatal("unexpected approval")
	}
}

func TestWikiPermissionAndManualActivation(t *testing.T) {
	a := refundConversation(t)
	issue := dbfx.Issue(t, "Refund API", testutil.Cols{"project_id": a.project, "status": "todo"})
	dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE target_project_id=$1", a.project)
	grant := a.say("Allow execution only. Bind the approved refund API change.")
	a.runInput(grant)
	proposal := "/proposals/" + a.proposeRefund() + "/decide"
	ids := []string{issue}
	approval := map[string]any{"decision": "approved_pending", "activation_rule": "manual_decider", "applies_to_scope": map[string]any{"kind": "bound_issues", "issue_ids": ids, "required_issue_ids": ids}}
	var result struct{ Approvals []approvalReceipt }
	a.call("session", "POST", proposal, approval).Want(200).JSON(&result)
	v := result.Approvals[0]
	var basis string
	dbfx.QueryRow(t, "SELECT effective_version_id FROM project_baseline_clause WHERE id=$1", v.Clause).Scan(&basis)
	bind := func() *testutil.Response {
		return a.execute("/api/issues/"+issue+"/baseline-bindings", map[string]any{"relation_kind": "changes", "project_id": a.project, "clause_id": v.Clause, "basis_clause_version_id": basis, "target_clause_version_id": v.ID})
	}
	bind().Want(403)
	a.permission(grant, 0, false, true).Want(200)
	a.permission(grant, 0, false, true).Want(200)
	a.permission(grant, 1, true, true).Want(409)
	path := "/api/projects/" + a.project + "/baseline/clauses/" + v.Clause + "/activate"
	activate := func(target string, input string) *testutil.Response {
		return a.execute(path, map[string]any{"clause_version_id": target, "decision_input_id": input})
	}
	activate(v.ID, grant).Want(403)
	bind().Want(200)
	bind().Want(200)
	a.finish(grant)
	decision := a.say("Replace execution with decision rights. Activate the one-hour version once the API work is done.")
	a.runInput(decision)
	a.permission(grant, 1, true, false).Want(403)
	a.permission(decision, 1, true, false).Want(200)
	bind().Want(403)
	wantBaselineWikiCode(t, activate(basis, decision), 409, "clause_pending_changed")
	wantBaselineWikiCode(t, activate(v.ID, decision), 409, "clause_changes_incomplete")
	dbfx.Exec(t, "UPDATE issue SET status='done' WHERE id=$1", issue)
	var got clauseView
	activate(v.ID, decision).Want(200).JSON(&got)
	x := got.Effective
	if x.ID.String() != v.ID || x.ApprovedBy.String() != testUserID || x.ApprovedByType.String != "member" ||
		x.ActivatedByType.String != "agent" || x.ActivatedBy.String() != a.agent ||
		x.ActivationInputID.String() != decision || x.ActivationMemberID != x.ApprovedBy || x.ActivationTaskID != x.ActivationInputID {
		t.Fatal(x)
	}
	activate(v.ID, decision).Want(409)
	a.finish(decision)
	revoke := a.say("Revoke all platform permissions.")
	a.runInput(revoke)
	a.permission(revoke, 2, false, false).Want(200)
	a.permission(decision, 3, true, true).Want(403)
	dbfx.Exec(t, "UPDATE project SET lead_type='agent',lead_id=$1 WHERE id=$2", a.agent, a.project)
	activate(v.ID, revoke).Want(403)
	a.finish(revoke)
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": nil}).Want(200)
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": a.agent}).Want(200)
	a.runInput(a.say("Apply the old delegation."))
	state := a.call("agent", "GET", "", nil).Want(200).Map()
	if state["can_decide"] != false || state["can_execute"] != false {
		t.Fatal(state)
	}
	old := a.call("agent", "GET", "?permission_revision=1", nil).Want(200).Map()
	if old["input_id"] != grant || old["member_id"] != testUserID || old["can_execute"] != true || old["can_decide"] != false {
		t.Fatal(old)
	}
	if dbfx.Count(t, "SELECT count(*) FROM project_baseline_clause_version WHERE id=$1 AND approved_by=$2 AND activated_by=$3 AND activation_input_id=$4", v.ID, testUserID, a.agent, decision) != 1 {
		t.Fatal("activation receipt changed")
	}
}

func TestWikiPermissionFollowsProjectLead(t *testing.T) {
	a := refundConversation(t)
	dbfx.Exec(t, "UPDATE project SET lead_id=$1 WHERE id=$2", a.memberUser, a.project)
	grant := map[string]any{"binding_epoch": 1, "base_revision": 0, "can_decide": true, "can_execute": true}
	testutil.Call(t, a.route.ServeHTTP, a.request("admin", "POST", "/wiki-agent/permissions", grant, nil)).Want(403)
	a.call("member", "POST", "/permissions", grant).Want(200)
	if a.call("member", "GET", "", nil).Want(200).Map()["can_manage"] != true {
		t.Fatal("project lead cannot manage the Wiki agent")
	}
}

func TestWikiPermissionRevision(t *testing.T) {
	a := refundConversation(t)
	task := a.say("Grant both rights, and approve the refund change.")
	a.runInput(task)
	proposal := "/proposals/" + a.proposeRefund() + "/decide"
	body := map[string]any{"binding_epoch": 1, "base_revision": 0, "can_decide": true, "can_execute": true}
	a.call("agent", "POST", "/permissions", body).Want(403)
	a.call("member", "POST", "/permissions", body).Want(403)
	a.permission(task, 0, true, true).Want(200)
	body["can_decide"], body["can_execute"] = false, false
	a.call("session", "POST", "/permissions", body).Want(409)
	body["base_revision"] = 1
	a.call("session", "POST", "/permissions", body).Want(200)
	a.permission(task, 2, true, true).Want(403)
	approve := map[string]any{"decision": "effective", "base_revision_number": 1, "decision_reason": "One hour is within the delegated window."}
	a.call("agent", "POST", proposal, approve).Want(403)
	wantBaselineWikiCode(t, a.call("agent", "POST", proposal, map[string]any{
		"decision": "effective", "base_revision_number": 1, "decision_input_id": task,
	}), 403, "wiki_permission_changed")
	body["base_revision"], body["can_decide"] = 2, true
	a.call("session", "POST", "/permissions", body).Want(200)
	wantBaselineWikiCode(t, a.call("agent", "POST", proposal, approve), 403, "wiki_permission_changed")
	a.finish(task)
	a.runInput(a.say("Apply the delegated refund change."))
	a.call("agent", "POST", proposal, approve).Want(200)
	if dbfx.Count(t, "SELECT count(*) FROM project_baseline_clause_version WHERE project_id=$1 AND version_state='effective' AND activated_by=$2 AND activation_reason=$3", a.project, a.agent, approve["decision_reason"]) != 1 {
		t.Fatal("missing autonomous activation")
	}
}
