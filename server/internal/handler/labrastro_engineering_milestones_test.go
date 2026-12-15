package handler

import (
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func init() {
	workspaceDeletionManifest["project_engineering_issue_milestone"] = workspaceDelete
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

	// Moving an issue out of the project hides its stale binding without touching issue handlers.
	if _, err := testPool.Exec(t.Context(), `UPDATE issue SET project_id = $1 WHERE id = $2`, otherProject, issueB); err != nil {
		t.Fatal(err)
	}
	if got := readEngMilestones("/engineering"); got[issueA] != 1 || len(got) != 1 {
		t.Fatalf("moved issue should be excluded: %+v", got)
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
	patch("member", map[string]any{"mode_summary": "Launch", "current_stage": 2}).Want(200).JSON(&result)
	if result.Engineering.CurrentStage != 2 || result.Engineering.ModeSummary != "Launch" {
		t.Fatalf("decider plan: %+v", result.Engineering)
	}
	for _, change := range []map[string]any{{"enabled": false}, {"decider_member_ids": []string{}}} {
		wantBaselineWikiCode(t, patch("member", change), 403, "engineering_not_decider")
	}
}
