package handler

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestBaselineCommentsIssueBindingLifecycle(t *testing.T) {
	f := commentFixture(t)
	foreign := commentFixture(t)
	issue := dbfx.Issue(t, "Same project", testutil.Cols{"project_id": f.project})
	other := dbfx.Issue(t, "Other project", testutil.Cols{"project_id": foreign.project})
	create := func(id any) *testutil.Response {
		return testutil.Call(t, testHandler.LabrastroCreateWikiThread, f.request("member", "POST", "/baseline/pages/discussion/threads", map[string]any{
			"quote": "needle", "section": "A", "body_markdown": " ", "carrier_issue_id": id,
		}, map[string]string{"page": "discussion"}))
	}
	wantBaselineWikiCode(t, create(other), 422, "baseline_issue_project_mismatch")
	wantBaselineWikiCode(t, create(nil), 400, "invalid_request")
	var bound struct {
		Thread  wikiThreadResponse      `json:"thread"`
		Comment *wikiCommentResponse    `json:"comment"`
		Woke    []CommentTriggerOutcome `json:"woke"`
	}
	create(issue).Want(201).JSON(&bound)
	id := bound.Thread.ID
	if bound.Thread.IssueID == nil || *bound.Thread.IssueID != issue || bound.Thread.Identifier == "" ||
		bound.Thread.Comments == nil || len(bound.Thread.Comments) != 0 || bound.Comment != nil || len(bound.Woke) != 0 {
		t.Fatalf("invalid pure binding: %+v", bound)
	}

	bind := func(id string, issueID any) *testutil.Response {
		return testutil.Call(t, testHandler.LabrastroBindWikiThreadIssue, f.request("task", "PATCH", "/baseline/threads/"+id+"/issue",
			map[string]any{"issue_id": issueID}, map[string]string{"thread": id}))
	}
	wantBaselineWikiCode(t, bind(id, other), 422, "baseline_issue_project_mismatch")
	read := func(query string) []wikiIssueThreadRef {
		var out struct {
			Items []wikiIssueThreadRef `json:"items"`
		}
		testutil.Call(t, testHandler.LabrastroWikiIssueThreads, f.request("member", "GET", "/baseline/issue-threads"+query, nil, nil)).Want(200).JSON(&out)
		if out.Items == nil {
			t.Fatal("wanted an array")
		}
		return out.Items
	}
	f.fullWrite("task", "discussion", 1, "## Renamed\nfirst needle\n## B\nsecond text")
	if refs := read("?issue_id=" + issue); len(refs) != 1 || refs[0].ThreadID != id || refs[0].PageSlug != "discussion" ||
		refs[0].SectionAnchor != "Renamed" || refs[0].SectionTitle != "Renamed" || refs[0].QuoteExact != "needle" || refs[0].AnchorState != "moved" {
		t.Fatalf("wrong reference after edit: %+v", refs)
	}
	if refs := read("?issue_id=" + other); len(refs) != 0 {
		t.Fatalf("foreign refs: %+v", refs)
	}
	resolveWikiComment(t, f, "task", id, true)
	if len(read("")) != 0 || len(read("?state=resolved")) != 1 {
		t.Fatal("resolved filter returned wrong threads")
	}
	resolveWikiComment(t, f, "task", id, false)

	comment := replyWikiComment(t, f, "member", id, "A follow-up")
	testutil.Call(t, testHandler.LabrastroDeleteWikiComment, f.request("member", "DELETE", "/baseline/comments/x", nil,
		map[string]string{"comment": comment.Comment.ID})).Want(200)
	if thread := showWikiComment(t, f, id); thread.IssueID == nil || len(thread.Comments) != 0 {
		t.Fatalf("last comment deletion lost binding: %+v", thread)
	}
	var removed struct {
		Thread  *wikiThreadResponse `json:"thread"`
		Deleted bool                `json:"deleted"`
	}
	bind(id, nil).Want(200).JSON(&removed)
	if removed.Thread != nil || !removed.Deleted || len(read("")) != 0 {
		t.Fatalf("pure thread survived: %+v", removed)
	}

	section := createWikiComment(t, f, "member", "Keep this discussion", map[string]any{"quote": "", "section": "Renamed"})
	bind(section.Thread.ID, issue).Want(200)
	if refs := read(""); len(refs) != 1 || refs[0].AnchorKind != "section" {
		t.Fatalf("section reference missing: %+v", refs)
	}
	f.flip("session", "discussion", 2, nil, true)
	wantBaselineWikiCode(t, bind(section.Thread.ID, nil), 409, "baseline_page_archived")
	if len(read("")) != 0 {
		t.Fatal("archived page appeared in references")
	}
	f.flip("session", "discussion", 3, nil, false)
	testutil.Call(t, testHandler.LabrastroPatchEngineering, f.request("session", "PATCH", "/engineering", map[string]any{"enabled": false}, nil)).Want(200)
	if len(read("")) != 0 {
		t.Fatal("disabled project appeared in references")
	}
	f.enable()
	bind(section.Thread.ID, nil).Want(200)
	if thread := showWikiComment(t, f, section.Thread.ID); thread.IssueID != nil || len(thread.Comments) != 1 {
		t.Fatalf("unlink must preserve discussion: %+v", thread)
	}
}
