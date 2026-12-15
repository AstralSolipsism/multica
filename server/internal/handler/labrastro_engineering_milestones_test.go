package handler

import (
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestLabrastroEngineeringIssueMilestones(t *testing.T) {
	f := newBaselineWikiFixture(t)
	issueA := dbfx.Issue(t, "Milestone task A", testutil.Cols{"project_id": f.project})
	issueB := dbfx.Issue(t, "Milestone task B", testutil.Cols{"project_id": f.project})
	otherProject := dbfx.Project(t, "Other project")
	otherIssue := dbfx.Issue(t, "Other project task", testutil.Cols{"project_id": otherProject})

	// Disabled engineering returns empty maps/lists and rejects writes with 409.
	var engOut struct {
		IssueMilestones map[string]int32 `json:"issue_milestones"`
	}
	testutil.Call(t, testHandler.LabrastroGetEngineering, f.request("session", "GET", "/engineering", nil, nil)).Want(200).JSON(&engOut)
	if len(engOut.IssueMilestones) != 0 {
		t.Fatalf("disabled get returned %+v", engOut.IssueMilestones)
	}
	var listOut struct {
		Items []engineeringIssueMilestoneItem `json:"items"`
	}
	testutil.Call(t, testHandler.LabrastroListEngineeringIssueMilestones, f.request("session", "GET", "/engineering/issue-milestones", nil, nil)).Want(200).JSON(&listOut)
	if len(listOut.Items) != 0 {
		t.Fatalf("disabled list returned %+v", listOut.Items)
	}
	wantBaselineWikiCode(t, testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
		f.request("member", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueA}, "milestone": 1}, nil)), 409, "engineering_disabled")

	f.enable()

	// Member and task-token agent can bind/update/clear; forged credentials fail with 403.
	for _, forged := range []string{"forged_wrong_user", "forged_bad_user_header", "forged_task_no_source", "forged_task_cloud_source", "forged_task_other_workspace"} {
		wantBaselineWikiCode(t, testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
			f.request(forged, "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueA}, "milestone": 1}, nil)), 403, "baseline_credential_denied")
	}

	var patchOut struct {
		IssueIDs  []string `json:"issue_ids"`
		Milestone *int32   `json:"milestone"`
		Updated   int      `json:"updated"`
	}
	testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
		f.request("member", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueA, issueA}, "milestone": 1}, nil)).Want(200).JSON(&patchOut)
	if patchOut.Updated != 1 || patchOut.Milestone == nil || *patchOut.Milestone != 1 || len(patchOut.IssueIDs) != 1 {
		t.Fatalf("member bind=%+v", patchOut)
	}
	testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
		f.request("task", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueB}, "milestone": 2}, nil)).Want(200).JSON(&patchOut)
	if patchOut.Updated != 1 || patchOut.Milestone == nil || *patchOut.Milestone != 2 {
		t.Fatalf("task bind=%+v", patchOut)
	}

	// GET /engineering carries the live issue_milestones dictionary; list endpoint supports filters.
	testutil.Call(t, testHandler.LabrastroGetEngineering, f.request("session", "GET", "/engineering?with_chapters=false", nil, nil)).Want(200).JSON(&engOut)
	if engOut.IssueMilestones[issueA] != 1 || engOut.IssueMilestones[issueB] != 2 || len(engOut.IssueMilestones) != 2 {
		t.Fatalf("engineering issue_milestones=%+v", engOut.IssueMilestones)
	}
	testutil.Call(t, testHandler.LabrastroListEngineeringIssueMilestones, f.request("session", "GET", "/engineering/issue-milestones?milestone=2", nil, nil)).Want(200).JSON(&listOut)
	if len(listOut.Items) != 1 || listOut.Items[0].IssueID != issueB || listOut.Items[0].Milestone != 2 || listOut.Items[0].Identifier == "" {
		t.Fatalf("filtered list=%+v", listOut.Items)
	}
	testutil.Call(t, testHandler.LabrastroListEngineeringIssueMilestones, f.request("session", "GET", "/engineering/issue-milestones?issue_id="+issueA, nil, nil)).Want(200).JSON(&listOut)
	if len(listOut.Items) != 1 || listOut.Items[0].IssueID != issueA || listOut.Items[0].Milestone != 1 {
		t.Fatalf("issue filtered list=%+v", listOut.Items)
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
	testutil.Call(t, testHandler.LabrastroGetEngineering, f.request("session", "GET", "/engineering", nil, nil)).Want(200).JSON(&engOut)
	if _, ok := engOut.IssueMilestones[issueB]; ok || engOut.IssueMilestones[issueA] != 1 {
		t.Fatalf("moved issue should be excluded: %+v", engOut.IssueMilestones)
	}

	// Clear milestone with explicit null.
	testutil.Call(t, testHandler.LabrastroPatchEngineeringIssueMilestones,
		f.request("pat", "PATCH", "/engineering/issue-milestones", map[string]any{"issue_ids": []string{issueA}, "milestone": nil}, nil)).Want(200).JSON(&patchOut)
	if patchOut.Milestone != nil || patchOut.Updated != 1 {
		t.Fatalf("clear=%+v", patchOut)
	}
	testutil.Call(t, testHandler.LabrastroGetEngineering, f.request("session", "GET", "/engineering", nil, nil)).Want(200).JSON(&engOut)
	if len(engOut.IssueMilestones) != 0 {
		t.Fatalf("cleared map should be empty: %+v", engOut.IssueMilestones)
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
