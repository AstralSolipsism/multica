package handler

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestWikiMotionInstruction(t *testing.T) {
	a := refundConversation(t)
	a.create("session", "Motion", "motion", nil, nil, "## [GEN-4] In-flight change\nReject out-of-bounds edits. Keep moving.")
	job := dbfx.Issue(t, "Explain the rejected edit", testutil.Cols{"project_id": a.project, "status": "todo"})
	dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE target_project_id=$1", a.project)
	discuss := a.say("Why does the configuration keep moving? Just explain.")
	a.runInput(discuss)
	var proposals []any
	a.call("agent", "GET", "/proposals", nil).Want(200).JSON(&proposals)
	if len(proposals) != 0 {
		t.Fatal("discussion created a proposal")
	}
	a.finish(discuss)
	ask := a.say("Propose naming the moving part in the rejection message. Preview the implementation task.")
	a.runInput(ask)
	proposal := a.call("agent", "POST", "/proposals", map[string]any{
		"page_slug": "motion", "section": "GEN-4", "edit_kind": "contract_change", "base_revision_number": 1,
		"content_markdown": "Reject out-of-bounds edits. Keep moving. Name the conflicting part.", "reason": "Explain the rejection.",
	}).Want(201).Map()["id"].(string)
	path := "/proposals/" + proposal + "/decide"
	scope := map[string]any{"kind": "bound_issues", "issue_ids": []string{job}, "required_issue_ids": []string{job}}
	a.execute("/api/projects/"+a.project+"/baseline/impact-preview", map[string]any{"proposal_id": proposal, "page_slug": "motion", "applies_to_scope": scope, "activation_rule": "manual_decider"}).Want(200)
	decision := map[string]any{"decision": "approved_pending", "base_revision_number": 1, "activation_rule": "manual_decider", "applies_to_scope": scope, "decision_reason": "Improve feedback"}
	wantBaselineWikiCode(t, a.call("agent", "POST", path, decision), 403, "engineering_not_decider")
	a.finish(ask)
	// The project lead, not the workspace owner behind the task credential, speaks.
	dbfx.Exec(t, "UPDATE project SET lead_id=$1 WHERE id=$2", a.memberUser, a.project)
	dbfx.Exec(t, "UPDATE agent SET visibility='workspace',permission_mode='public_to' WHERE id=$1", a.agent)
	dbfx.Insert(t, "agent_invocation_target", testutil.Cols{"agent_id": a.agent, "target_type": "workspace", "target_id": testWorkspaceID})
	instruction := a.call("member", "POST", "/sessions", map[string]any{"question": "I approve this pending the identified task. Bind it now. Do not activate."}).Want(202).Map()["task_id"].(string)
	a.runInput(instruction)
	delete(decision, "decision_reason")
	decision["decision_input_id"] = instruction
	var result struct{ Approvals []approvalReceipt }
	receipt := a.call("agent", "POST", path, decision).Want(200).JSON(&result).Map()
	if receipt["decision_member_id"] != a.memberUser || receipt["decided_by"] != a.agent || receipt["decision_input_id"] != instruction || receipt["decision_task_id"] != instruction {
		t.Fatal(receipt)
	}
	v := result.Approvals[0]
	var basis string
	dbfx.QueryRow(t, "SELECT effective_version_id FROM project_baseline_clause WHERE id=$1", v.Clause).Scan(&basis)
	bind := map[string]any{"relation_kind": "changes", "project_id": a.project, "clause_id": v.Clause, "basis_clause_version_id": basis, "target_clause_version_id": v.ID}
	execute := func() *testutil.Response { return a.execute("/api/issues/"+job+"/baseline-bindings", bind) }
	wantBaselineWikiCode(t, execute(), 403, "wiki_execution_denied")
	bind["decision_input_id"] = ask
	execute().Want(403)
	bind["decision_input_id"] = instruction
	execute().Want(200)
	execute().Want(200)
	dbfx.Exec(t, "UPDATE project SET lead_id=$1 WHERE id=$2", testUserID, a.project)
	wantBaselineWikiCode(t, execute(), 403, "engineering_not_decider")
	if dbfx.Count(t, "SELECT count(*) FROM issue_baseline_clause_binding WHERE target_clause_version_id=$1 AND executed_by=$2 AND execution_task_id=$3", v.ID, a.agent, instruction) != 1 {
		t.Fatal("expected one binding and its original executor")
	}
}
