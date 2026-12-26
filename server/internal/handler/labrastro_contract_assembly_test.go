package handler

import (
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/testutil"
)

type contractContextResult struct {
	Preview  traceability.Assembly `json:"preview"`
	Receipts []struct {
		traceability.ContractAssemblyReceipt
		TaskID string `json:"task_id"`
		Phase  string `json:"trigger_phase"`
		Step   string `json:"workflow_step"`
	} `json:"receipts"`
}

func readContractContext(f baselineWikiFixture, issue, actor string) (contractContextResult, string) {
	f.t.Helper()
	req := f.request(actor, "GET", "/contract-context?preview=true", nil, map[string]string{"id": issue})
	var out contractContextResult
	res := testutil.Call(f.t, testHandler.issueContractContext, req).Want(200).JSON(&out)
	return out, res.Text()
}

func TestContractAssemblyClaimResumeAndHandoff(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	issue := dbfx.Issue(t, "Contract delivery", testutil.Cols{"project_id": f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_contract_assembly_receipt WHERE issue_id=$1", issue)
	agent, runtime, daemon := createRuntimeGuardAgent(t, t.Context())
	claim := func(issue, who, step string, handoff bool) (string, *claimRuntimeGuardTask) {
		t.Helper()
		cols := testutil.Cols{"runtime_id": runtime, "issue_id": issue, "workflow_step": step, "originator_user_id": testUserID, "accountable_user_id": testUserID}
		if handoff {
			cols["context"] = map[string]int{"workflow_handoff_revision": 4}
		}
		id := dbfx.Task(t, who, cols)
		got := claimTaskForRuntimeGuard(t, runtime, daemon)
		dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed',session_id=$1,completed_at=now() WHERE id=$2", id, id)
		return id, got
	}
	plain, err := testHandler.resolveClaimProjectContext(t.Context(), parseUUID(f.project), parseUUID(testWorkspaceID), parseUUID(issue))
	if err != nil {
		t.Fatal(err)
	}
	_, unbound := claim(issue, dbfx.Agent(t, "No bindings", runtime), "todo", false)
	if unbound.ProjectDescription != plain.Description || strings.Contains(plain.Description, "本单直接契约条款") {
		t.Fatal("unbound description changed")
	}
	reviewer, qa := dbfx.Agent(t, "Review", runtime), dbfx.Agent(t, "QA", runtime)
	checkDelivery := func(issue string, p traceability.Assembly) {
		t.Helper()
		for i, run := range []struct{ who, step, phase string }{
			{agent, "in_progress", "claim"}, {agent, "in_progress", "resume"},
			{reviewer, "in_review", "handoff"}, {qa, "qa", "handoff"},
		} {
			id, got := claim(issue, run.who, run.step, run.phase == "handoff")
			viewer := f
			viewer.agent, viewer.task = run.who, id
			result, _ := readContractContext(viewer, issue, "task")
			if len(result.Receipts) != i+1 || !strings.HasSuffix(got.ProjectDescription, p.Text) {
				t.Fatalf("run %d received a different contract, receipts=%d", i, len(result.Receipts))
			}
			r := result.Receipts[0]
			if r.TaskID != id || r.Step != run.step || r.Phase != run.phase || r.UsedRunes != utf8.RuneCountInString(p.Text) ||
				!reflect.DeepEqual(r.ContractAssemblyReceipt, p.ContractAssemblyReceipt) {
				t.Fatalf("run %d receipt differs from delivered contract: %+v", i, r)
			}
		}
	}
	const background = "## [BG-1] Reference\nDo not copy this paragraph. [[other#BG-2]]"
	f.create("session", "Background", "background", nil, nil, background)
	hash := engineering.SectionOutline(background)[0].SHA
	dbfx.Cleanup(t, "DELETE FROM project_baseline_section_summary WHERE project_id=$1", f.project)
	dbfx.Exec(t, "INSERT INTO project_baseline_section_summary(workspace_id,project_id,content_sha256,summary,model) VALUES($1,$2,$3,'One hop only','test')", testWorkspaceID, f.project, hash)
	f.tryWrite("admin", "rules", map[string]any{
		"base_revision_number": 3, "draft_clause_keys": []string{"BR-1"},
		"content_markdown": "## [BR-1] Pending\nDeliver this version. [[background#BG-1]]\n### [BR-2] Long\n" + strings.Repeat("外", 6100),
	}).Want(200)
	effective := dbfx.Issue(t, "Follow effective", testutil.Cols{"project_id": f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_contract_assembly_receipt WHERE issue_id=$1", effective)
	issueBaselineTestRequest(env, "session", "POST", effective, issueBaselineTestBody(env, "follows", "", "")).Want(200)
	current, _ := readContractContext(f, effective, "session")
	if len(current.Preview.AssembledClauses) != 1 || current.Preview.AssembledClauses[0].TargetClauseVersionID != env.target ||
		!strings.Contains(current.Preview.Text, "--page rules --section 'BR-1' --revision 3") ||
		!strings.HasSuffix(current.Preview.Text, "\nnew") || strings.Contains(current.Preview.Text, "Deliver this version.") {
		t.Fatal("a draft displaced the effective contract")
	}
	var pinned engineering.Slice
	req := f.request("task", "GET", "/baseline/pages/rules?section=BR-1&revision=3", nil, map[string]string{"page": "rules"})
	testutil.Call(t, testHandler.LabrastroReadWikiPage, req).Want(200).JSON(&pinned)
	if len(pinned.Sections) != 1 || !strings.Contains(pinned.Sections[0].ContentMarkdown, "new") {
		t.Fatal("the pinned task read did not return the effective body")
	}
	checkDelivery(effective, current.Preview)
	var pending, long string
	dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause_version WHERE clause_id=$1 AND version_state='draft'", env.clause).Scan(&pending)
	dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause WHERE project_id=$1 AND clause_key='BR-2'", f.project).Scan(&long)
	testutil.Call(t, testHandler.baselineClauses, f.request("admin", "POST", "/pending-versions", map[string]any{
		"clause_version_id": pending, "activation_rule": "manual_decider",
		"applies_to_scope": map[string]any{"kind": "bound_issues", "issue_ids": []string{issue}},
	}, map[string]string{"clauseId": env.clause})).Want(200)
	issueBaselineTestRequest(env, "session", "POST", issue, issueBaselineTestBody(env, "changes", env.target, pending)).Want(200)
	issueBaselineTestRequest(env, "session", "POST", issue, map[string]any{"project_id": f.project, "clause_id": long, "relation_kind": "verifies"}).Want(200)
	before, _ := readContractContext(f, issue, "session")
	p := before.Preview
	if len(before.Receipts) != 0 || len(p.AssembledClauses) != 1 || p.AssembledClauses[0].TargetClauseVersionID != pending ||
		len(p.OmittedClauses) != 1 || p.OmittedClauses[0].ClauseID != long {
		t.Fatalf("unexpected preview or receipt count %d/%d/%d", len(p.AssembledClauses), len(p.OmittedClauses), len(before.Receipts))
	}
	for _, want := range []string{"rules#BR-1@v4", "approved_pending", "原版 rules#BR-1@v3", "Deliver this version.", "One hop only",
		"baseline get " + f.project + " --page background --section 'BG-1' --revision 1", "未装配条款清单（共 1 条）", "BR-2"} {
		if !strings.Contains(p.Text, want) {
			t.Fatalf("missing %q in %s", want, p.Text)
		}
	}
	if strings.Contains(p.Text, "Do not copy") || strings.Contains(p.Text, "BG-2") || strings.Contains(p.Text, "外") {
		t.Fatal("included another section's body")
	}
	checkDelivery(issue, p)
	after, _ := readContractContext(f, effective, "session")
	if !strings.HasSuffix(after.Preview.Text, "\nnew") || !strings.Contains(after.Preview.Text, "已有新版 v4") ||
		after.Preview.SnapshotSHA256 != current.Preview.SnapshotSHA256 || after.Receipts[0].AssembledClauses[0].ChangeHint != "" {
		t.Fatal("pending approval should signal drift without rewriting the original contract or receipt")
	}
}

func TestContractAssemblyPrivateHistory(t *testing.T) {
	source, target := newIssueBaselineTestEnv(t, false), newIssueBaselineTestEnv(t, true)
	issue := dbfx.Issue(t, "Cross-project contract", testutil.Cols{"project_id": source.f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_contract_assembly_receipt WHERE issue_id=$1", issue)
	issueBaselineTestRequest(source, "session", "POST", issue, issueBaselineTestBody(target, "follows", "", target.basis)).Want(200)
	agent, runtime, daemon := createRuntimeGuardAgent(t, t.Context())
	originator := source.f.memberUser
	addProjectMemberRow(t, target.f.project, originator)
	claim := func() string {
		id := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "originator_user_id": originator, "accountable_user_id": originator})
		got := claimTaskForRuntimeGuard(t, runtime, daemon)
		dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", id)
		return got.ProjectDescription
	}
	if text := claim(); !strings.Contains(text, "已有新版 v3") || !strings.HasSuffix(text, "\nold") {
		t.Fatalf("historical target was replaced: %s", text)
	}
	before, _ := readContractContext(source.f, issue, "member")
	if len(before.Receipts) != 1 {
		t.Fatal("authorized member lost the original receipt")
	}
	removeProjectMemberRow(t, target.f.project, originator)
	if strings.Contains(claim(), "本单直接契约条款") {
		t.Fatal("originator revocation ignored at claim")
	}
	after, body := readContractContext(source.f, issue, "member")
	if len(after.Receipts) != 0 || after.Preview.Text != "" || strings.Contains(body, target.clause) || strings.Contains(body, before.Preview.SnapshotSHA256) {
		t.Fatalf("revoked project leaked through preview or receipt: %s", body)
	}
	addProjectMemberRow(t, target.f.project, originator)
	removeProjectMemberRow(t, target.f.project, testUserID)
	if strings.Contains(claim(), "本单直接契约条款") {
		t.Fatal("agent owner revocation ignored at claim")
	}
	if err := deleteProjectEngineering(t.Context(), testHandler.Queries, parseUUID(testWorkspaceID), parseUUID(target.f.project)); err != nil {
		t.Fatal(err)
	}
	if dbfx.Count(t, "SELECT count(*) FROM issue_contract_assembly_receipt WHERE issue_id=$1", issue) != 0 {
		t.Fatal("target project deletion retained a receipt")
	}
}
