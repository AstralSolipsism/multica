package handler

import (
	"context"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestBaselineCommentsIssueBindingLifecycle(t *testing.T) {
	f := commentFixture(t)
	foreign := commentFixture(t)
	issue := dbfx.Issue(t, "Same project", testutil.Cols{"project_id": f.project, "status": "in_progress"})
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
	var duplicate struct {
		Thread wikiThreadResponse `json:"thread"`
	}
	create(issue).Want(201).JSON(&duplicate)
	if duplicate.Thread.ID != id {
		t.Fatalf("pure binding created duplicate thread %q, want %q", duplicate.Thread.ID, id)
	}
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
	if status, _, _ := issueStatusAndAssignee(t, issue); status != "in_progress" {
		t.Fatalf("manually bound issue closed: %s", status)
	}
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

func TestBaselineIssueRefsIncludesSourceIssueRevisions(t *testing.T) {
	f := commentFixture(t)
	issueA := dbfx.Issue(t, "Architecture spec", testutil.Cols{"project_id": f.project})
	issueB := dbfx.Issue(t, "Rules spec", testutil.Cols{"project_id": f.project})
	f.create("session", "Architecture", "arch", nil, nil, "## API\ninitial")
	f.create("session", "Rules", "rules", nil, nil, "## Policy\ninitial")

	// Multiple revisions with the same source_issue_id aggregate into one page-level ref
	// carrying the latest non-empty change_summary.
	f.tryWrite("task", "arch", map[string]any{
		"base_revision_number": 1, "content_markdown": "## API\nv2",
		"change_summary": "Add auth contract", "source_issue_id": issueA,
	}).Want(200)
	f.tryWrite("task", "arch", map[string]any{
		"base_revision_number": 2, "content_markdown": "## API\nv3",
		"change_summary": "Refine auth contract", "source_issue_id": issueA,
	}).Want(200)
	f.tryWrite("task", "rules", map[string]any{
		"base_revision_number": 1, "content_markdown": "## Policy\nv2",
		"change_summary": "Record rule", "source_issue_id": issueB,
	}).Want(200)

	// Bind a comment thread on a separate page to issueA so both types coexist.
	bound := createWikiComment(t, f, "member", " ", map[string]any{"carrier_issue_id": issueA})

	read := func(query string) []wikiIssueThreadRef {
		var out struct {
			Items []wikiIssueThreadRef `json:"items"`
		}
		testutil.Call(t, testHandler.LabrastroWikiIssueThreads, f.request("member", "GET", "/baseline/issue-threads"+query, nil, nil)).Want(200).JSON(&out)
		return out.Items
	}

	refsA := read("?issue_id=" + issueA)
	if len(refsA) != 2 {
		t.Fatalf("wanted 1 revision ref + 1 thread ref for issueA, got %+v", refsA)
	}
	var revRef, threadRef *wikiIssueThreadRef
	for i := range refsA {
		if refsA[i].PageSlug == "arch" {
			revRef = &refsA[i]
		} else if refsA[i].ThreadID == bound.Thread.ID {
			threadRef = &refsA[i]
		}
	}
	if revRef == nil || revRef.ThreadID != "" || revRef.SectionAnchor != "" || revRef.SectionTitle != "" ||
		revRef.QuoteExact != "Refine auth contract" || revRef.AnchorState != "anchored" || revRef.ResolvedAt != nil {
		t.Fatalf("bad aggregated revision ref: %+v", revRef)
	}
	if threadRef == nil {
		t.Fatalf("missing comment thread ref alongside revision ref: %+v", refsA)
	}

	// Blank latest change_summary falls back to the most recent non-empty summary.
	if _, err := testPool.Exec(context.Background(),
		`UPDATE project_baseline_revision SET change_summary = '   ' WHERE project_id = $1 AND source_issue_id = $2 AND revision_number = 3`,
		f.project, issueA); err != nil {
		t.Fatalf("blank latest revision summary: %v", err)
	}
	for _, item := range read("?issue_id=" + issueA) {
		if item.PageSlug == "arch" && item.QuoteExact != "Add auth contract" {
			t.Fatalf("expected fallback to latest non-empty change_summary, got %+v", item)
		}
	}

	// Batch read without issue_id (StarMapView) returns refs across all project issues.
	if all := read(""); len(all) != 3 {
		t.Fatalf("batch read wanted 3 refs, got %+v", all)
	}
	// Resolved state excludes revision refs.
	if resolved := read("?state=resolved"); len(resolved) != 0 {
		t.Fatalf("resolved filter must exclude revision refs: %+v", resolved)
	}

	// Adding an unresolved thread on the same (issueA, arch) deduplicates the page-level revision entry.
	var samePage wikiCommentWriteOut
	testutil.Call(t, testHandler.LabrastroCreateWikiThread, f.request("member", "POST", "/baseline/pages/arch/threads", map[string]any{
		"quote": "v3", "section": "API", "body_markdown": " ", "carrier_issue_id": issueA,
	}, map[string]string{"page": "arch"})).Want(201).JSON(&samePage)
	archCount := 0
	for _, item := range read("?issue_id=" + issueA) {
		if item.PageSlug == "arch" {
			archCount++
			if item.ThreadID != samePage.Thread.ID {
				t.Fatalf("expected specific thread ref on arch, got %+v", item)
			}
		}
	}
	if archCount != 1 {
		t.Fatalf("expected deduplicated arch ref count=1, got %d", archCount)
	}

	// Archiving a page hides its revision ref.
	f.flip("session", "rules", 2, nil, true)
	if len(read("?issue_id="+issueB)) != 0 {
		t.Fatal("archived page revision ref leaked")
	}
}
