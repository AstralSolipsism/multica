package handler

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5/pgtype"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/engineering/clauses"
	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type contractContextResult struct {
	Preview  traceability.Assembly `json:"preview"`
	Receipts []struct {
		clauses.ContractAssemblyReceipt
		IssueProjectID string `json:"issue_project_id"`
		TaskID         string `json:"task_id"`
		Phase          string `json:"trigger_phase"`
		Step           string `json:"workflow_step"`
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

func TestContractAssemblyProjectLeadLockOrder(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	env := newIssueBaselineTestEnv(t, false)
	issue := dbfx.Issue(t, "Project lead claim", testutil.Cols{"project_id": env.f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_contract_assembly_receipt WHERE issue_id=$1", issue)
	issueBaselineTestRequest(env, "session", "POST", issue, issueBaselineTestBody(env, "follows", "", "")).Want(200)
	target := newIssueBaselineTestEnv(t, false)
	issueBaselineTestRequest(env, "session", "POST", issue, issueBaselineTestBody(target, "verifies", "", "")).Want(200)
	agent, runtime, _ := createRuntimeGuardAgent(t, ctx)
	id := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "originator_user_id": testUserID, "accountable_user_id": testUserID})
	task, err := testHandler.TaskService.ClaimTaskForRuntime(ctx, parseUUID(runtime))
	if err != nil || task == nil || uuidToString(task.ID) != id {
		t.Fatalf("claim task %s: %v", id, err)
	}
	rt, err := testHandler.Queries.GetAgentRuntime(ctx, task.RuntimeID)
	if err != nil {
		t.Fatal(err)
	}

	// Project deletion and lead changes lock the project before the agent.
	// Park delivery on that same project, then take the second lock.
	tx, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	q := testHandler.Queries.WithTx(tx)
	if _, err := q.LabrastroLockEngineeringProject(ctx, db.LabrastroLockEngineeringProjectParams{WorkspaceID: rt.WorkspaceID, ID: parseUUID(target.f.project)}); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		req := newOwnerDaemonRequest("POST", "/api/daemon/runtimes/"+runtime+"/claim", nil)
		_, _, _, _, failure, err := testHandler.finalizeClaimDeliveryForTestWithRuntime(req.WithContext(ctx), task, rt, runtime, testWorkspaceID)
		if failure != nil {
			err = fmt.Errorf("claim rejected: %+v", failure)
		}
		done <- err
	}()
	waiting := waitForWaiterBlockedBy(t, int(tx.Conn().PgConn().PID()), 5*time.Second)
	_, lockErr := q.GetAgentForClaimUpdate(ctx, task.AgentID)
	if _, err := tx.Exec(ctx, "UPDATE project_engineering SET enabled=false WHERE project_id=$1", target.f.project); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; !waiting || lockErr != nil || err != nil {
		t.Fatalf("waiting=%t, lead lock=%v, delivery=%v", waiting, lockErr, err)
	}
	delivered, _ := readContractContext(env.f, issue, "session")
	if len(delivered.Receipts) != 1 || delivered.Receipts[0].TaskID != id || len(delivered.Receipts[0].AssembledClauses) != 1 ||
		delivered.Receipts[0].AssembledClauses[0].ClauseID != env.clause {
		t.Fatalf("expected one receipt with only the still enabled clause: %+v", delivered.Receipts)
	}
}

func TestContractAssemblyRenamedPage(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	const content = "## [BR-1] One\nPinned rule [[#BG-1]]\n## [BG-1] Background\nPrivate paragraph"
	f.fullWrite("session", "rules", 3, content)
	dbfx.Cleanup(t, "DELETE FROM project_baseline_section_summary WHERE project_id=$1", f.project)
	dbfx.Exec(t, "INSERT INTO project_baseline_section_summary(workspace_id,project_id,content_sha256,summary,model) VALUES($1,$2,$3,'Local summary','test')",
		testWorkspaceID, f.project, engineering.SectionOutline(content)[1].SHA)
	var target string
	dbfx.QueryRow(t, "SELECT effective_version_id FROM project_baseline_clause WHERE id=$1", env.clause).Scan(&target)
	issue := dbfx.Issue(t, "Renamed page", testutil.Cols{"project_id": f.project})
	issueBaselineTestRequest(env, "session", "POST", issue, issueBaselineTestBody(env, "changes", env.target, target)).Want(200)
	before, _ := readContractContext(f, issue, "session")
	f.tryPatch("session", "rules", map[string]any{"base_revision_number": 4, "slug": "rules-v2"}).Want(200)
	after, _ := readContractContext(f, issue, "session")
	p := after.Preview
	if len(p.AssembledClauses) != 1 || p.SnapshotSHA256 != before.Preview.SnapshotSHA256 {
		t.Fatal("page rename changed the contract")
	}
	c := p.AssembledClauses[0]
	path := fmt.Sprintf("/baseline/pages/%s?section=%s&revision=%d", c.PageSlug, c.SectionAnchor, c.RevisionNumber)
	var pinned engineering.Slice
	testutil.Call(t, testHandler.LabrastroReadWikiPage, f.request("task", "GET", path, nil, map[string]string{"page": c.PageSlug})).Want(200).JSON(&pinned)
	if len(pinned.Sections) != 1 || !strings.Contains(pinned.Sections[0].ContentMarkdown, "Pinned rule") ||
		c.BasisAnchor != "rules-v2#BR-1@v3" || !strings.Contains(p.Text, "--page rules-v2 --section 'BR-1' --revision 4") ||
		!strings.Contains(p.Text, "--page rules-v2 --section 'BG-1' --revision 5") || !strings.Contains(p.Text, "Local summary") || strings.Contains(p.Text, "Private paragraph") {
		t.Fatalf("missing pinned entry or one-hop summary after rename: %s", p.Text)
	}
}

func TestContractAssemblyPrivateHistory(t *testing.T) {
	source, target := issueBaselineTestEnv{f: newBaselineWikiFixture(t)}, newIssueBaselineTestEnv(t, true)
	issue := dbfx.Issue(t, "Cross-project contract", testutil.Cols{"project_id": source.f.project})
	dbfx.Cleanup(t, "DELETE FROM issue_contract_assembly_receipt WHERE issue_id=$1", issue)
	agent, runtime, daemon := createRuntimeGuardAgent(t, t.Context())
	originator := source.f.memberUser
	addProjectMemberRow(t, target.f.project, originator)
	enqueue := func() string {
		return dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "originator_user_id": originator, "accountable_user_id": originator})
	}
	claim := func() string {
		id := enqueue()
		got := claimTaskForRuntimeGuard(t, runtime, daemon)
		dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", id)
		return got.ProjectDescription
	}
	binding := issueBaselineTestBody(target, "follows", "", target.basis)
	wantBaselineWikiCode(t, issueBaselineTestRequest(source, "session", "POST", issue, binding), 409, "engineering_disabled")
	text := claim()
	plain, _ := readContractContext(source.f, issue, "member")
	if text != "" || plain.Preview.Text != "" || len(plain.Receipts) != 0 {
		t.Fatal("unexpected engineering context on an unconfigured project")
	}
	source.f.enable()
	issueBaselineTestRequest(source, "session", "POST", issue, binding).Want(200)
	text = claim()
	before, _ := readContractContext(source.f, issue, "member")
	if !strings.Contains(text, "已有新版 v3") || !strings.HasSuffix(before.Preview.Text, "\nold") || !strings.HasSuffix(text, before.Preview.Text) {
		t.Fatalf("historical target was replaced: %s", text)
	}
	if len(before.Receipts) != 1 {
		t.Fatal("authorized member lost the original receipt")
	}
	for _, f := range []baselineWikiFixture{target.f, source.f} {
		testutil.Call(t, testHandler.LabrastroPatchEngineering, f.request("session", "PATCH", "/engineering", map[string]any{"enabled": false}, nil)).Want(200)
		forward, _ := issueBaselineTestRead(t, source, "member", issue)
		reverse, _ := issueBaselineTestReverse(t, target, "session", "")
		if len(forward.Items) != 1 || !forward.Items[0].Historical || forward.Items[0].TargetClauseVersionID != target.basis || !reflect.DeepEqual(forward, reverse) {
			t.Fatalf("disabled project lost historical binding: %+v", forward)
		}
		text = claim()
		disabled, _ := readContractContext(source.f, issue, "member")
		if disabled.Preview.Text != "" || strings.Contains(text, "本单直接契约条款") || !reflect.DeepEqual(disabled.Receipts, before.Receipts) {
			t.Fatal("disabled project delivered a contract or changed prior receipts")
		}
		f.enable()
		current, _ := issueBaselineTestRead(t, source, "member", issue)
		text = claim()
		restored, _ := readContractContext(source.f, issue, "member")
		if len(current.Items) != 1 || current.Items[0].Historical || current.Items[0].ID != forward.Items[0].ID ||
			!strings.HasSuffix(text, before.Preview.Text) || !reflect.DeepEqual(restored.Preview, before.Preview) ||
			len(restored.Receipts) != len(before.Receipts)+1 || !reflect.DeepEqual(restored.Receipts[0].ContractAssemblyReceipt, before.Preview.ContractAssemblyReceipt) {
			t.Fatal("re-enabling did not restore the pinned contract and its receipt")
		}
		before = restored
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
	// Lose the source after the first visibility check. The clause project
	// remains visible to both principals throughout the read and the claim.
	dbfx.Exec(t, "UPDATE project SET visibility='private' WHERE id=$1", source.f.project)
	addProjectMemberRow(t, source.f.project, testUserID)
	addProjectMemberRow(t, source.f.project, originator)
	req := withRequestReads(source.f.request("member", "GET", "/contract-context?preview=true", nil, map[string]string{"id": issue}))
	if hidden, err := testHandler.hiddenProjects(req, testWorkspaceID); err != nil || !hidden.CanSeeProject(parseUUID(source.f.project)) {
		t.Fatalf("source should initially be visible: %v", err)
	}
	removeProjectMemberRow(t, source.f.project, originator)
	testutil.Call(t, testHandler.issueContractContext, req).Want(404)
	revoked := enqueue()
	result := claimTaskRaw(t, runtime, daemon)
	if result.code != 200 || result.task != nil || dbfx.Count(t, "SELECT count(*) FROM agent_task_queue WHERE id=$1 AND status='cancelled'", revoked) != 1 {
		t.Fatalf("revoked source task was not cancelled: %d %s", result.code, result.body)
	}
	if dbfx.Count(t, "SELECT count(*) FROM issue_contract_assembly_receipt WHERE issue_id=$1", issue) != len(before.Receipts) {
		t.Fatal("source revocation allowed contract delivery")
	}
	addProjectMemberRow(t, source.f.project, originator)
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

func TestContractDisableBeforeDelivery(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	ctx, ws, project := t.Context(), parseUUID(testWorkspaceID), parseUUID(f.project)
	var c claimProjectContext
	testHandler.appendEngineeringProjectDescription(ctx, ws, project, pgtype.UUID{}, &c)
	var response AgentTaskResponse
	c.applyTo(&response)
	if response.ProjectDescription == "" {
		t.Fatal("missing directory")
	}
	f.disable()
	tx, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err = testHandler.lockIssueContract(ctx, testHandler.Queries.WithTx(tx), ws, pgtype.UUID{}, &response); err != nil || response.ProjectDescription != "" {
		t.Fatal(response.ProjectDescription, err)
	}
}
