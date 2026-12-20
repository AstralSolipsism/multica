package handler

import (
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestEngineeringPendingIssues(t *testing.T) {
	project := dbfx.Project(t, "Engineering")
	issue := func(status string) string {
		return dbfx.Issue(t, status, testutil.Cols{"project_id": project, "status": status})
	}
	blocked, open := issue("blocked"), issue("in_progress")
	for _, id := range []string{open, open, issue("done"), issue("cancelled")} {
		dbfx.Comment(t, id, "Question", testutil.Cols{"question": "{}"})
	}
	dbfx.Comment(t, issue("todo"), "Answered", testutil.Cols{"question": "{}", "question_answered_at": time.Now()})
	dbfx.Comment(t, issue("todo"), "Deleted", testutil.Cols{"question": "{}", "deleted_at": time.Now()})
	path := "/api/issues?workspace_id=" + testWorkspaceID + "&project_id=" + project + "&engineering_pending=true"
	var result struct {
		Issues []IssueResponse
		Total  int
	}
	testutil.Call(t, testHandler.ListIssues, newRequest("GET", path, nil)).Want(200).JSON(&result)
	got := map[string]bool{}
	for _, item := range result.Issues {
		got[item.ID] = true
	}
	if result.Total != 2 || len(result.Issues) != 2 || !got[blocked] || !got[open] {
		t.Fatalf("pending issues %v, total %d", got, result.Total)
	}
}
