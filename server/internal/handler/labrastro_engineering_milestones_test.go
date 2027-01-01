package handler

import (
	"net/http"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func init() {
	workspaceDeletionManifest["project_engineering_issue_milestone"] = workspaceDelete
}

func TestLabrastroPruneIgnoresMalformedMove(t *testing.T) {
	for _, issue := range []any{nil, "unknown", IssueResponse{ID: "bad"}} {
		testHandler.pruneMovedIssueMilestones(events.Event{WorkspaceID: testWorkspaceID, Payload: map[string]any{"project_changed": true, "issue": issue}})
	}
	testHandler.pruneMovedIssueMilestones(events.Event{WorkspaceID: "bad", Payload: map[string]any{"project_changed": true, "issue": IssueResponse{ID: uuid.NewString()}}})
}

func newEngineeringTestHandler() *Handler {
	h := *testHandler
	h.Bus = events.New()
	h.RegisterLabrastroEngineeringRoutes(chi.NewRouter())
	return &h
}

func TestLabrastroEngineeringIssueMilestones(t *testing.T) {
	f := newBaselineWikiFixture(t)
	issueA := dbfx.Issue(t, "Milestone task A", testutil.Cols{"project_id": f.project})
	issueB := dbfx.Issue(t, "Milestone task B", testutil.Cols{"project_id": f.project})
	otherProject := dbfx.Project(t, "Other project")
	otherIssue := dbfx.Issue(t, "Other project task", testutil.Cols{"project_id": otherProject})

	readEngMilestones := func(path string) map[string]int32 {
		t.Helper()
		var out struct {
			IssueMilestones map[string]int32 `json:"issue_milestones"`
		}
		testutil.Call(t, testHandler.LabrastroGetEngineering, f.request("session", "GET", path, nil, nil)).Want(200).JSON(&out)
		return out.IssueMilestones
	}
	readMilestoneItems := func(path string) []engineeringIssueMilestoneItem {
		t.Helper()
		var out struct {
			Items []engineeringIssueMilestoneItem `json:"items"`
		}
		testutil.Call(t, testHandler.LabrastroListEngineeringIssueMilestones, f.request("session", "GET", path, nil, nil)).Want(200).JSON(&out)
		return out.Items
	}

	// Disabled engineering returns empty maps/lists and rejects writes with 409.
	if got := readEngMilestones("/engineering"); len(got) != 0 {
		t.Fatalf("disabled get returned %+v", got)
	}
	if got := readMilestoneItems("/engineering/issue-milestones"); len(got) != 0 {
		t.Fatalf("disabled list returned %+v", got)
	}
	wantBaselineWikiCode(t, testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
		f.request("member", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueA}, "milestone": 1}, nil)), 409, "engineering_disabled")

	f.enable()

	// Member and task-token agent can bind/update/clear; forged credentials fail with 403.
	for _, forged := range []string{"forged_wrong_user", "forged_bad_user_header", "forged_task_no_source", "forged_task_cloud_source", "forged_task_other_workspace"} {
		wantBaselineWikiCode(t, testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
			f.request(forged, "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueA}, "milestone": 1}, nil)), 403, "baseline_credential_denied")
	}

	type milestonePatchResponse struct {
		IssueIDs  []string `json:"issue_ids"`
		Milestone *int32   `json:"milestone"`
		Updated   int      `json:"updated"`
	}
	var memberBind milestonePatchResponse
	testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
		f.request("member", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueA, issueA}, "milestone": 1}, nil)).Want(200).JSON(&memberBind)
	if memberBind.Updated != 1 || memberBind.Milestone == nil || *memberBind.Milestone != 1 || len(memberBind.IssueIDs) != 1 {
		t.Fatalf("member bind=%+v", memberBind)
	}
	for filter, want := range map[any]string{1: issueA, "none": issueB, 0: issueB} {
		var result issueTableRowsResponse
		testutil.Call(t, testHandler.ListIssueTableRows, newRequest("POST", "/api/issues/table/rows", map[string]any{
			"query": map[string]any{
				"scope":   issueTableScope{Kind: "project", ProjectID: f.project},
				"filters": map[string]any{"milestone": filter},
				"sort":    issueTableSortRequest{Field: "position", Direction: "asc"},
			},
			"group": issueTableGroupSpec{Kind: "none"}, "page": issueTablePageRequest{Limit: 10},
		})).Want(http.StatusOK).JSON(&result)
		if len(result.Rows) != 1 || result.Rows[0].Issue.ID != want {
			t.Fatalf("milestone %v: expected only %s, got %+v", filter, want, result.Rows)
		}
	}
	var taskBind milestonePatchResponse
	testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
		f.request("task", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueB}, "milestone": 2}, nil)).Want(200).JSON(&taskBind)
	if taskBind.Updated != 1 || taskBind.Milestone == nil || *taskBind.Milestone != 2 {
		t.Fatalf("task bind=%+v", taskBind)
	}

	// GET /engineering carries the live issue_milestones dictionary; list endpoint supports filters.
	if got := readEngMilestones("/engineering"); got[issueA] != 1 || got[issueB] != 2 || len(got) != 2 {
		t.Fatalf("engineering issue_milestones=%+v", got)
	}
	if items := readMilestoneItems("/engineering/issue-milestones?milestone=2"); len(items) != 1 || items[0].IssueID != issueB || items[0].Milestone != 2 || items[0].Identifier == "" {
		t.Fatalf("filtered list=%+v", items)
	}
	if items := readMilestoneItems("/engineering/issue-milestones?issue_id=" + issueA); len(items) != 1 || items[0].IssueID != issueA || items[0].Milestone != 1 {
		t.Fatalf("issue filtered list=%+v", items)
	}

	// Cross-project mismatch fails on both set and clear.
	wantBaselineWikiCode(t, testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
		f.request("task", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{otherIssue}, "milestone": 1}, nil)), 422, "engineering_issue_project_mismatch")
	wantBaselineWikiCode(t, testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
		f.request("task", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{otherIssue}, "milestone": nil}, nil)), 422, "engineering_issue_project_mismatch")

	// Input validation boundaries.
	tooMany := make([]string, 101)
	for i := range tooMany {
		tooMany[i] = uuid.NewString()
	}
	for _, tc := range []struct {
		body any
		want int
	}{
		{map[string]any{"issue_ids": []string{}, "milestone": 1}, 400},
		{map[string]any{"issue_ids": []string{"not-a-uuid"}, "milestone": 1}, 400},
		{map[string]any{"issue_ids": []string{issueA}}, 400},
		{map[string]any{"issue_ids": []string{issueA}, "milestone": 0}, 422},
		{map[string]any{"issue_ids": []string{issueA}, "milestone": 1.5}, 422},
		{map[string]any{"issue_ids": tooMany, "milestone": 1}, 422},
	} {
		wantBaselineWikiCode(t, testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
			f.request("member", "PATCH", "/engineering/issue-milestones", tc.body, nil)), tc.want, "invalid_request")
	}

	// Exercise both event producers with a private bus.
	h := newEngineeringTestHandler()
	move := func(project string) {
		req := newRequest("PUT", "/api/issues/"+issueB, map[string]any{"project_id": project})
		testutil.Call(t, h.UpdateIssue, withURLParam(req, "id", issueB)).Want(200)
	}
	move(otherProject)
	move(f.project)
	if got := readEngMilestones("/engineering"); got[issueA] != 1 || len(got) != 1 {
		t.Fatalf("binding revived after round trip: %+v", got)
	}
	testutil.Call(t, h.LabrastroPatchEngineeringIssueMilestones, f.request("member", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueB}, "milestone": 2}, nil)).Want(200)
	req := newRequest("POST", "/api/issues/batch-update", map[string]any{"issue_ids": []string{issueB}, "updates": map[string]any{"project_id": otherProject}})
	testutil.Call(t, h.BatchUpdateIssues, req).Want(200)
	if n := dbfx.Count(t, `SELECT count(*) FROM project_engineering_issue_milestone WHERE issue_id=$1`, issueB); n != 0 {
		t.Fatal("batch move left a stale binding")
	}

	// Rebinding repairs a stale row even if the move bypassed the bus.
	dbfx.Exec(t, `INSERT INTO project_engineering_issue_milestone (workspace_id,project_id,issue_id,milestone) VALUES ($1,$2,$3,2)`, testWorkspaceID, otherProject, issueA)
	testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones, f.request("member", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueA}, "milestone": 3}, nil)).Want(200)
	if n := dbfx.Count(t, `SELECT count(*) FROM project_engineering_issue_milestone WHERE issue_id=$1 AND project_id=$2`, issueA, otherProject); n != 0 {
		t.Fatal("rebind left a stale binding")
	}

	// Clear milestone with explicit null.
	var clearOut milestonePatchResponse
	testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
		f.request("pat", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueA}, "milestone": nil}, nil)).Want(200).JSON(&clearOut)
	if clearOut.Milestone != nil || clearOut.Updated != 1 {
		t.Fatalf("clear=%+v", clearOut)
	}
	if got := readEngMilestones("/engineering"); len(got) != 0 {
		t.Fatalf("cleared map should be empty: %+v", got)
	}

	// Project teardown cleans up project_engineering_issue_milestone rows.
	testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
		f.request("member", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueA}, "milestone": 3}, nil)).Want(http.StatusOK)
	if err := deleteProjectEngineering(t.Context(), testHandler.Queries, parseUUID(testWorkspaceID), parseUUID(f.project)); err != nil {
		t.Fatal(err)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM project_engineering_issue_milestone WHERE workspace_id=$1 AND project_id=$2`, testWorkspaceID, f.project); n != 0 {
		t.Fatalf("project teardown left %d milestone rows", n)
	}
}

func TestLabrastroEngineeringAgentPlanning(t *testing.T) {
	f := newBaselineWikiFixture(t)
	patch := func(actor string, body map[string]any) *testutil.Response {
		return testutil.Call(t, testHandler.LabrastroPatchEngineering, f.request(actor, "PATCH", "/engineering", body, nil))
	}
	plan := map[string]any{"mode_summary": "Pilot", "current_stage": 1, "stages": []engineeringStage{{1, "Launch", "Release"}}}
	wantBaselineWikiCode(t, patch("task", plan), 409, "engineering_disabled")
	for _, change := range []map[string]any{{"enabled": true}, {"decider_member_ids": []string{}}, {"current_stage": 2}} {
		wantBaselineWikiCode(t, patch("task", change), 403, "engineering_not_decider")
	}
	f.enable()
	for _, forged := range []string{"forged_wrong_user", "forged_bad_user_header", "forged_task_no_source", "forged_task_cloud_source", "forged_task_other_workspace"} {
		wantBaselineWikiCode(t, patch(forged, plan), 403, "baseline_credential_denied")
	}
	patch("task", plan).Want(200)
	for _, change := range []map[string]any{{"enabled": false}, {"decider_member_ids": []string{}}, {"current_stage": 2}} {
		wantBaselineWikiCode(t, patch("task", change), 403, "engineering_not_decider")
	}
	var result struct {
		Engineering engineeringConfigResponse
	}
	testutil.Call(t, testHandler.LabrastroGetEngineering, f.request("session", "GET", "/engineering", nil, nil)).Want(200).JSON(&result)
	config := result.Engineering
	if config.ModeSummary != "Pilot" || config.CurrentStage != 1 || config.UpdatedByType != "agent" || uuidToString(config.UpdatedByID) != f.agent || !strings.Contains(string(config.Stages), "Launch") {
		t.Fatalf("stored plan: %+v", config)
	}
	patch("task", map[string]any{"stages": []engineeringStage{}}).Want(200).JSON(&result)
	if string(result.Engineering.Stages) != "[]" {
		t.Fatalf("milestones not cleared: %s", result.Engineering.Stages)
	}
	wantBaselineWikiCode(t, patch("member", plan), 403, "engineering_not_decider")
	patch("session", map[string]any{"decider_member_ids": []string{f.memberUser}}).Want(200)
	wantBaselineWikiCode(t, patch("member", plan), 403, "engineering_not_decider")
	dbfx.Exec(t, "UPDATE project SET lead_type='member', lead_id=$1 WHERE id=$2", f.memberUser, f.project)
	patch("member", map[string]any{"mode_summary": "Launch", "current_stage": 2}).Want(200).JSON(&result)
	if result.Engineering.CurrentStage != 2 || result.Engineering.ModeSummary != "Launch" {
		t.Fatalf("decider plan: %+v", result.Engineering)
	}
	wantBaselineWikiCode(t, patch("admin", plan), 403, "engineering_not_decider")
	patch("member", map[string]any{"enabled": false}).Want(200)
	patch("member", map[string]any{"enabled": true}).Want(200)
}

func TestEngineeringProjectLead(t *testing.T) {
	f := newBaselineWikiFixture(t)
	update := func(actor string, body map[string]any) *testutil.Response {
		return testutil.Call(t, testHandler.UpdateProject, f.request(actor, "PATCH", "", body, nil))
	}
	enable := func(actor string) *testutil.Response {
		return testutil.Call(t, testHandler.LabrastroPatchEngineering, f.request(actor, "PATCH", "/engineering", map[string]bool{"enabled": true}, nil))
	}
	memberLead := map[string]any{"lead_type": "member", "lead_id": f.memberUser}
	clear := map[string]any{"lead_id": nil, "lead_type": nil}
	// Workspace-visible projects keep ordinary lead editing until enabled.
	update("member", memberLead).Want(200)
	enable("admin").Want(403)
	enable("member").Want(200)
	update("task", clear).Want(403)
	update("admin", clear).Want(200) // creator, despite the human lead
	update("member", memberLead).Want(403)
	update("session", memberLead).Want(200)
	dbfx.Exec(t, "UPDATE project SET creator_type='agent', creator_id=$1 WHERE id=$2", f.agent, f.project)
	dbfx.Exec(t, "UPDATE agent SET owner_id=$1 WHERE id=$2", f.memberUser, f.agent)
	dbfx.Exec(t, "UPDATE project_engineering SET decider_member_ids=ARRAY[$1::uuid] WHERE project_id=$2", f.adminUser, f.project)
	enable("admin").Want(403)
	wantBaselineWikiCode(t, update("admin", map[string]any{"lead_id": f.adminUser}), 403, "engineering_not_decider")
	wantBaselineWikiCode(t, update("admin", map[string]any{"lead_type": nil, "description": "Mixed", "expected_description_revision": 1}), 403, "engineering_not_decider")
	update("admin", map[string]any{"title": "Allowed"}).Want(200)
	update("member", map[string]any{"lead_type": "agent", "lead_id": f.agent}).Want(200)
	enable("member").Want(200)
	update("member", map[string]any{"lead_type": "member", "lead_id": f.adminUser}).Want(200)
	enable("member").Want(403)
	dbfx.Exec(t, "UPDATE member SET role='guest' WHERE workspace_id=$1 AND user_id=$2", testWorkspaceID, f.adminUser)
	enable("member").Want(200)
	dbfx.Exec(t, "DELETE FROM member WHERE workspace_id=$1 AND user_id=$2", testWorkspaceID, f.adminUser)
	enable("member").Want(200)
}

func TestLabrastroMilestoneClaimAndReset(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	id := dbfx.Issue(t, "Claim task", testutil.Cols{"project_id": f.project})
	claim := func() string {
		ctx, err := testHandler.resolveClaimProjectContext(t.Context(), parseUUID(f.project), parseUUID(testWorkspaceID), parseUUID(id))
		if err != nil {
			t.Fatal(err)
		}
		return ctx.Description
	}
	patch := func(body map[string]any) int32 {
		var out struct {
			Engineering engineeringConfigResponse `json:"engineering"`
		}
		testutil.Call(t, testHandler.LabrastroPatchEngineering, f.request("session", "PATCH", "/engineering", body, nil)).Want(200).JSON(&out)
		return out.Engineering.CurrentStage
	}
	bind := func(m any) {
		testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones, f.request("member", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{id}, "milestone": m}, nil)).Want(200)
	}
	empty := claim()
	for _, cmd := range []string{"engineering set", "engineering milestone set", "baseline create"} {
		if !strings.Contains(empty, "multica project "+cmd+" "+f.project) {
			t.Errorf("missing %s", cmd)
		}
	}
	if strings.Contains(empty, "本单归属") || strings.Contains(empty, "当前主攻") {
		t.Fatal(empty)
	}
	patch(map[string]any{"stages": []engineeringStage{{1, "Alpha", "Release"}, {2, "Beta", ""}}})
	if got := claim(); !strings.Contains(got, "当前主攻里程碑：M1 · Alpha；目标：Release\n本单归属里程碑：未绑定") {
		t.Fatal(got)
	}
	bind(2)
	if got := claim(); !strings.Contains(got, "本单归属里程碑：M2 · Beta") {
		t.Fatal(got)
	}
	patch(map[string]any{"current_stage": 3})
	clear := map[string]any{"stages": []engineeringStage{}}
	if got := patch(clear); got != 3 {
		t.Fatalf("reset with live binding: %d", got)
	}
	if got := claim(); !strings.Contains(got, "交付里程碑：M1..M2 已全部完成\n本单归属里程碑：M2") || strings.Contains(got, "M3") {
		t.Fatal(got)
	}
	bind(nil)
	if got := patch(clear); got != 1 {
		t.Fatalf("empty stage=%d", got)
	}
}

// project_engineering_issue_milestone has no foreign key: only the delete's
// own statement clears it, so workspace teardown must leave no row behind.
func TestLabrastroWorkspaceDeletionClearsIssueMilestones(t *testing.T) {
	workspace := dbfx.Workspace(t, "Milestone teardown", "milestone-teardown-"+uuid.NewString()[:8])
	project := dbfx.Project(t, "Milestone teardown project", testutil.Cols{"workspace_id": workspace})
	issue := dbfx.Issue(t, "Milestone teardown task", testutil.Cols{"workspace_id": workspace, "project_id": project})
	dbfx.InsertNoID(t, "project_engineering_issue_milestone",
		testutil.Cols{"workspace_id": workspace, "project_id": project, "issue_id": issue, "milestone": 1},
		"workspace_id=$1", workspace)
	if err := deleteWorkspaceEngineeringAndProjects(t.Context(), testHandler.Queries, parseUUID(workspace)); err != nil {
		t.Fatal(err)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM project_engineering_issue_milestone WHERE workspace_id=$1`, workspace); n != 0 {
		t.Fatalf("workspace teardown left %d milestone rows", n)
	}
}
