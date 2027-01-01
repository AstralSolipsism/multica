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

func TestLabrastroEngineeringPending(t *testing.T) {
	f := newBaselineWikiFixture(t)
	issue := func(status string) string {
		return dbfx.Issue(t, status, testutil.Cols{"project_id": f.project, "status": status})
	}
	plain, mentioned, open, empty := issue("blocked"), issue("blocked"), issue("in_progress"), issue("blocked")
	mention := "Review [@Admin](mention://member/" + f.adminUser + ")"
	root := dbfx.Comment(t, plain, "Latest root")
	closed := dbfx.Comment(t, plain, "Resolved", testutil.Cols{"resolved_at": time.Now(), "resolved_by_type": "member", "resolved_by_id": testUserID})
	reply := dbfx.Comment(t, plain, "Reply", testutil.Cols{"parent_id": closed})
	dbfx.Comment(t, plain, mention, testutil.Cols{"parent_id": reply})
	dbfx.Comment(t, plain, mention, testutil.Cols{"question_answer": "{}"})
	dbfx.Comment(t, plain, " \n ")
	parent := dbfx.Comment(t, mentioned, "Context")
	ping := dbfx.Comment(t, mentioned, mention, testutil.Cols{"parent_id": parent})
	dbfx.Comment(t, mentioned, "Later root")
	card := testutil.Cols{"question": `{"questions":[{"id":"scope","title":"Scope?"}]}`}
	dbfx.Comment(t, issue("done"), "Closed", card)
	dbfx.Comment(t, issue("in_progress"), "Empty card", testutil.Cols{"question": "{}"})
	dbfx.Comment(t, open, "Older", card)
	question := dbfx.Comment(t, open, "Ask", testutil.Cols{"question": card["question"], "parent_id": dbfx.Comment(t, open, "Start")})
	dbfx.Comment(t, open, mention)
	dbfx.Comment(t, empty, "Answered", testutil.Cols{"question": card["question"], "question_answered_at": time.Now()})
	dbfx.Issue(t, "Other", testutil.Cols{"project_id": dbfx.Project(t, "Other"), "status": "blocked"})
	read := func() []engineeringPendingIssue {
		var result struct{ Issues []engineeringPendingIssue }
		testutil.Call(t, testHandler.LabrastroEngineeringPending, f.request("member", "GET", "/engineering/pending", nil, nil)).Want(200).JSON(&result)
		return result.Issues
	}
	if got := read(); len(got) != 0 {
		t.Fatal("disabled project returned pending issues")
	}
	f.enable()
	// A member lead can be cleared without resetting lead_type. An ordinary
	// mention must still lose to the root until that member becomes a decider.
	dbfx.Exec(t, `UPDATE project SET lead_type = 'member', lead_id = NULL WHERE id = $1`, f.project)
	explicit := dbfx.Comment(t, plain, "[@Member](mention://member/"+f.memberUser+")", testutil.Cols{"parent_id": root})
	got := read()
	if len(got) != 4 || got[0].ID != open || got[1].ID != mentioned || got[2].ID != plain || got[3].ID != empty || got[3].Comment != nil {
		t.Fatalf("pending issues: %+v", got)
	}
	for i, id := range []string{question, ping, root} {
		if c := got[i].Comment; c == nil || c.ID != id || c.Type != "comment" || c.Content == nil {
			t.Fatalf("issue %s: want comment %s, got %+v", got[i].ID, id, c)
		}
	}
	if got[0].Comment.Question == nil || got[0].Comment.ParentID == nil {
		t.Fatal("nested card lost question or parent")
	}
	dbfx.Exec(t, "UPDATE project SET lead_id=$1 WHERE id=$2", f.memberUser, f.project)
	dbfx.Exec(t, "UPDATE project_engineering SET decider_member_ids=ARRAY[$1::uuid] WHERE project_id=$2", f.adminUser, f.project)
	ownerPing := dbfx.Comment(t, mentioned, "[@Owner](mention://member/"+testUserID+")", testutil.Cols{"parent_id": parent})
	dbfx.Comment(t, mentioned, mention, testutil.Cols{"parent_id": parent})
	got = read()
	if len(got) != 4 || got[1].Comment == nil || got[1].Comment.ID != explicit || got[2].Comment == nil || got[2].Comment.ID != ownerPing {
		t.Fatalf("expected only owner and current lead mentions: %+v", got)
	}
}
