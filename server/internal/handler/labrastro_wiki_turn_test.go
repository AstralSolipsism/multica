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
	f.create("session", "Refunds", "rules", nil, nil, "## [RF-1] Refund window\n30 minutes")
	a := bindWikiAgent(t, f)
	router := a.route.(chi.Router)
	testHandler.RegisterLabrastroImpactPreviewRoutes(router)
	testHandler.RegisterLabrastroImpactApplyRoutes(router)
	router.Route("/api/issues/{id}", testHandler.RegisterLabrastroIssueClauseBindingRoutes)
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
	req := newRequest("POST", path, body)
	req.Header.Set("Authorization", "Bearer "+a.token)
	handler := middleware.Auth(testHandler.Queries, nil, nil)(middleware.RequireWorkspaceMember(testHandler.Queries)(a.route))
	return testutil.Call(a.t, handler.ServeHTTP, req)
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
		newRequest("POST", "/api/projects/"+a.project+"/wiki-agent/proposals/"+proposal+"/other", nil),
		newRequest("POST", "/api/projects/"+other+"/baseline/impact-apply", nil),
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
	assertRestricted := func() {
		t.Helper()
		decision := map[string]any{"decision": "approved_pending", "base_revision_number": 1, "decision_reason": "Extend refunds"}
		wantBaselineWikiCode(t, a.call("agent", "POST", "/proposals/"+proposal+"/decide", decision), 403, "wiki_agent_proposal_required")
		wantBaselineWikiCode(t, a.execute("/api/projects/"+a.project+"/baseline/impact-apply", plan), 403, "wiki_agent_proposal_required")
		if dbfx.Count(t, "SELECT count(*) FROM project_wiki_change_proposal WHERE id=$1 AND status='pending'", proposal) != 1 {
			t.Fatal("restricted task changed the proposal")
		}
	}
	assertRestricted()
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", input)
	scan := a.scan()
	a.runInput(scan)
	assertRestricted()
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", scan)
	a.runInput(a.say("What is still pending?"))
	a.rejectInstruction(proposal, scan)
	a.rejectInstruction(proposal, input)
}

func TestWikiProjectConversation(t *testing.T) {
	for _, mode := range []string{"reserved", "delegated"} {
		t.Run(mode, func(t *testing.T) {
			a := refundConversation(t)
			dbfx.Exec(t, "UPDATE project SET lead_type='agent',lead_id=$1 WHERE id=$2", a.agent, a.project)
			cols := testutil.Cols{"project_id": a.project, "status": "todo"}
			api, books, support := dbfx.Issue(t, "Refund API", cols), dbfx.Issue(t, "Reconcile ledger", cols), dbfx.Issue(t, "Support copy", cols)
			dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE target_project_id=$1", a.project)
			policy := "Always ask me first."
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
			dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", first)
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
			var history struct{ Turns []struct{ Question string } }
			a.call("agent", "GET", "", nil).Want(200).JSON(&history)
			if len(history.Turns) != 4 || history.Turns[3].Question != policy {
				t.Fatal(history)
			}
			if mode == "reserved" {
				if dbfx.Count(t, "SELECT count(*) FROM project_wiki_change_proposal WHERE id=$1 AND status='pending'", proposal) != 1 {
					t.Fatal("preview approved the proposal")
				}
				dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", next)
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
			dbfx.Exec(t, "UPDATE project SET lead_id=NULL WHERE id=$1", a.project)
			bind(books).Want(403)
			dbfx.Exec(t, "UPDATE project SET lead_id=$1 WHERE id=$2", a.agent, a.project)
			bind(books).Want(200)
			dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", next)
			a.runInput(a.say("Retry the API assignment."))
			bind(api).Want(200)
			if dbfx.Count(t, "SELECT count(*) FROM issue_baseline_clause_binding WHERE target_clause_version_id=$1 AND executed_by=$2 AND execution_task_id=$3", v.ID, a.agent, next) != 2 || dbfx.Count(t, "SELECT count(*) FROM project_baseline_clause_version WHERE id=$1 AND approved_by=$2 AND version_state='approved_pending'", v.ID, a.agent) != 1 {
				t.Fatal("wrong signer or work")
			}
		})
	}
}

func TestWikiConversationImpactReplay(t *testing.T) {
	a := refundConversation(t)
	a.create("session", "Map", "map", nil, nil, "```c4\nspecification { element system }\nmodel { billing = system 'Billing' { metadata { path 'api/billing' clause 'rules#RF-1' } } }\n```")
	for _, bad := range []map[string]any{{"page_slug": ""}, {"section": "RF-1"}, {"to_revision": 1}, {"from_revision": 0}, {"section": ""}, {"page_slug": nil}} {
		bad["question"] = "What changed?"
		a.call("session", "POST", "/sessions", bad).Want(400)
	}
	task := a.say("Use our delegation and arrange the implementation.")
	a.runInput(task)
	proposal := a.proposeRefund()
	path := "/proposals/" + proposal + "/decide"
	body := map[string]any{"decision": "approved_pending", "base_revision_number": 1, "decision_reason": "Within scope"}
	a.call("agent", "POST", path, body).Want(403)
	dbfx.Exec(t, "UPDATE project SET lead_type='agent',lead_id=$1 WHERE id=$2", a.agent, a.project)
	base := "/api/projects/" + a.project + "/baseline/"
	a.execute(base+"impact-preview", map[string]any{"page_slug": "rules", "proposal_id": proposal}).Want(200)
	a.call("agent", "POST", path, body).Want(200)
	var plan impactPlan
	a.execute(base+"impact-preview", map[string]any{"page_slug": "rules", "from_revision": 1, "to_revision": 2}).Want(200).JSON(&plan)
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
	other := a.say("Private instruction")
	input := a.call("member", "POST", "/sessions", map[string]any{"question": "They said to approve."}).Want(202).Map()["task_id"].(string)
	a.runInput(input)
	if strings.Contains(a.call("agent", "GET", "", nil).Want(200).Body.String(), "Private instruction") {
		t.Fatal("another member's turn leaked")
	}
	path := "/proposals/" + a.proposeRefund() + "/decide"
	body := map[string]any{"base_revision_number": 1, "decision": "approved_pending", "decision_input_id": other}
	wantBaselineWikiCode(t, a.call("session", "POST", path, body), 400, "invalid_request")
	wantBaselineWikiCode(t, a.call("agent", "POST", path, body), 403, "invalid_decision_source")
	body["decision_input_id"] = input
	wantBaselineWikiCode(t, a.call("agent", "POST", path, body), 403, "engineering_not_decider")
	delete(body, "decision_input_id")
	a.call("agent", "POST", path, body).Want(422)
	body["decision_reason"] = "Within delegated scope"
	wantBaselineWikiCode(t, a.call("session", "POST", path, body), 400, "invalid_request")
	body["base_revision_number"] = 2
	a.call("agent", "POST", path, body).Want(409)
	dbfx.Exec(t, "UPDATE project_engineering SET decider_member_ids=ARRAY[$1::uuid] WHERE project_id=$2", testUserID, a.project)
	body["base_revision_number"] = 1
	a.call("agent", "POST", path, body).Want(403)
	if dbfx.Count(t, "SELECT count(*) FROM project_wiki_change_proposal WHERE project_id=$1 AND status='pending'", a.project) != 1 {
		t.Fatal("unexpected approval")
	}
}
