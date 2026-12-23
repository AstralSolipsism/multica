package handler

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	"github.com/multica-ai/multica/server/pkg/llm"
)

func TestLabrastroBaselineWikiNavigationContextAndImpact(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	// An H4 title precedes the same-named H2: `[[rule#Retry]]` targets the H2.
	rule := "## Contract\n> Stable contract.\n## Examples\n#### Retry\nExample.\n## Retry\nRetry rule."
	f.create("session", "Rule", "rule", nil, nil, rule)
	parent := "rule"
	body := "## A\n[[rule#Contract]] [[implicit]] [[policy]]\n" + strings.Repeat("x", 24576) + "\n## B\n#### Leaf\nDistinct content."
	issue := dbfx.Issue(t, "Active client change", testutil.Cols{"project_id": f.project, "status": "in_progress"})
	closed := dbfx.Issue(t, "Closed downstream change", testutil.Cols{"project_id": f.project, "status": "done"})
	f.tryCreate("session", map[string]any{"title": "Client", "slug": "client", "parent": parent, "content_markdown": body, "source_issue_id": issue, "change_summary": "Client contract update"}).Want(201)
	f.tryCreate("session", map[string]any{"title": "Downstream", "slug": "downstream", "content_markdown": "## Caller\n[[client#A]] [[rule#Retry]]", "source_issue_id": closed}).Want(201)
	dbfx.Cleanup(t, `DELETE FROM project_baseline_thread WHERE project_id=$1`, f.project)
	dbfx.Cleanup(t, `DELETE FROM project_baseline_comment WHERE project_id=$1`, f.project)
	testutil.Call(t, testHandler.LabrastroCreateWikiThread, f.request("session", "POST", "/baseline/pages/client/threads", map[string]any{"section": "A", "body_markdown": "Client needs review."}, map[string]string{"page": "client"})).Want(201)
	testutil.Call(t, testHandler.LabrastroCreateWikiThread, f.request("session", "POST", "/baseline/pages/rule/threads", map[string]any{"section": "Contract", "body_markdown": "Contract needs review."}, map[string]string{"page": "rule"})).Want(201)
	f.create("session", "Implicit", "implicit", nil, nil, "Implicit lead.\n\n## Contract\nNo explicit link.")
	// An H1 title directly followed by an H2: the page summary is the body excerpt, not the title.
	f.create("session", "Policy", "policy", nil, nil, "# Policy\n## Usage\nIntroductory rules.\n")
	// Cached model summaries: a page without a lead adopts its first section's; a page lead stays.
	sha := func(content string) string { return engineering.SectionOutline(content)[0].SHA }
	dbfx.Exec(t, `INSERT INTO project_baseline_section_summary (workspace_id, project_id, content_sha256, summary) VALUES ($1, $2, $3, 'Compiled contract.'), ($1, $2, $4, 'Compiled implicit.')`, testWorkspaceID, f.project, sha(rule), sha("Implicit lead.\n\n## Contract\nNo explicit link."))
	dbfx.Cleanup(t, `DELETE FROM project_baseline_section_summary WHERE workspace_id=$1 AND project_id=$2`, testWorkspaceID, f.project)
	var all struct{ Pages []wikiMapPage }
	testutil.Call(t, testHandler.LabrastroWikiMap, f.request("task", "GET", "/baseline/map", nil, nil)).Want(200).JSON(&all)
	summaries := map[string]string{}
	for _, p := range all.Pages {
		summaries[p.Slug] = p.Map.Summary
	}
	if len(all.Pages) != 5 || summaries["rule"] != "Compiled contract." || summaries["implicit"] != "Implicit lead." {
		t.Fatalf("project map: %+v", summaries)
	}
	var navigation struct {
		Navigation *wikiMapPage
		Content    string `json:"content_markdown"`
	}
	testutil.Call(t, testHandler.LabrastroReadWikiPage, f.request("task", "GET", "/baseline/pages/client?navigation=true&context=true", nil, map[string]string{"page": "client"})).Want(200).JSON(&navigation)
	if navigation.Navigation == nil || navigation.Content != "" || len(navigation.Navigation.Map.Sections) != 3 || navigation.Navigation.Map.Bytes != len(body) {
		t.Fatalf("navigation=%+v", navigation)
	}
	var read struct {
		Sections []engineering.SectionSlice
		Context  wikiReadContext
		Revision wikiRevisionResponse
	}
	testutil.Call(t, testHandler.LabrastroReadWikiPage, f.request("task", "GET", "/baseline/pages/client?section=A&section=B&context=true", nil, map[string]string{"page": "client"})).Want(200).JSON(&read)
	if len(read.Sections) != 2 || read.Revision.ContentMarkdown != "" || len(read.Context.Outlinks) != 3 || read.Context.Outlinks[0].Slug != "rule" || read.Context.Outlinks[0].Summary != "Compiled contract." || read.Context.Outlinks[1].Slug != "implicit" || read.Context.Outlinks[1].Summary != "Implicit lead." || read.Context.Outlinks[2].Slug != "policy" || read.Context.Outlinks[2].Summary != "Introductory rules." || len(read.Context.Backlinks) != 1 || read.Context.Backlinks[0].SourceAnchor != "Caller" || len(read.Context.Breadcrumbs) != 1 || read.Context.Breadcrumbs[0] != "rule" || read.Context.OpenThreads != 1 || read.Context.FirstComment != "Client needs review." || len(read.Context.Sources) != 1 || read.Context.Sources[0].Title != "Active client change" || read.Context.Sources[0].ChangeSummary != "Client contract update" {
		t.Fatalf("read context=%+v", read.Context)
	}
	var impact struct {
		Impact      []engineering.ImpactNode
		OpenThreads int                `json:"open_threads"`
		Issues      []wikiRelatedIssue `json:"related_issues"`
	}
	testutil.Call(t, testHandler.LabrastroWikiImpact, f.request("task", "GET", "/baseline/impact?page=rule&section=Contract&depth=2", nil, nil)).Want(200).JSON(&impact)
	if len(impact.Impact) != 2 || impact.Impact[0].Slug != "client" || impact.Impact[1].Slug != "downstream" || impact.Impact[1].Depth != 2 || impact.OpenThreads != 1 || len(impact.Issues) != 1 || impact.Issues[0].ID != issue {
		t.Fatalf("impact=%+v", impact)
	}
	testutil.Call(t, testHandler.LabrastroWikiImpact, f.request("task", "GET", "/baseline/impact?page=rule&section=Retry", nil, nil)).Want(200).JSON(&impact)
	if len(impact.Impact) != 1 || impact.Impact[0].Slug != "downstream" {
		t.Fatalf("an earlier H4 title must not shadow the Retry anchor: %+v", impact.Impact)
	}
	// H4 names an impact target although it is not a link anchor.
	testutil.Call(t, testHandler.LabrastroWikiImpact, f.request("task", "GET", "/baseline/impact?page=client&section=Leaf", nil, nil)).Want(200)
}

func TestLabrastroWikiImpactSectionScope(t *testing.T) {
	f := commentFixture(t)
	for _, section := range []string{"Child", "B"} {
		createWikiComment(t, f, "session", "Review", map[string]any{"section": section, "quote": ""})
	}
	f.create("session", "Links", "links", nil, nil, "## A\n[[discussion#Child]]\n## B\n[[discussion#B]]\n## C\n[[discussion]]")
	impact := func() *testutil.Response {
		return testutil.Call(t, testHandler.LabrastroWikiImpact, f.request("task", "GET", "/baseline/impact?page=discussion&section=A", nil, nil))
	}
	var out struct {
		Impact      []engineering.ImpactNode
		OpenThreads int `json:"open_threads"`
	}
	impact().Want(200).JSON(&out)
	if len(out.Impact) != 1 || out.Impact[0].Section != "A" || out.Impact[0].ViaSection != "A / Child" || out.OpenThreads != 1 {
		t.Errorf("parent scope: %+v", out)
	}
	f.flip("session", "discussion", 1, nil, true)
	wantBaselineWikiCode(t, impact(), 404, "baseline_page_not_found")
}

func waitWikiSummary(t *testing.T, project, page string) {
	t.Helper()
	p, _ := util.ParseUUID(project)
	id, _ := util.ParseUUID(page)
	deadline := time.Now().Add(12 * time.Second)
	for {
		if _, ok := wikiSummaryTasks.Load(wikiSummaryTaskKey{p, id}); !ok {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("wiki summary job did not finish")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestLabrastroBaselineWikiSummaryIncrementalAndFallback(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	longSummary := strings.Repeat("规则", 60)
	expectedStable := strings.Repeat("规则", 40)
	var calls atomic.Int32
	var fail atomic.Bool
	var delayed atomic.Bool
	release := make(chan struct{})
	inputs := make(chan map[string]string, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var req struct{ Messages []struct{ Content string } }
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Messages) < 2 {
			t.Errorf("invalid LLM request: %v", err)
			w.WriteHeader(400)
			return
		}
		var sections map[string]string
		if err := json.Unmarshal([]byte(req.Messages[len(req.Messages)-1].Content), &sections); err != nil {
			t.Errorf("invalid samples: %v", err)
			w.WriteHeader(400)
			return
		}
		inputs <- sections
		if delayed.Load() {
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		if fail.Load() {
			w.WriteHeader(504)
			return
		}
		summaries := map[string]string{}
		for hash, sample := range sections {
			if utf8.RuneCountInString(sample) > 2000 {
				t.Errorf("sample too large")
			}
			summaries[hash] = "Compiled rule."
			if strings.Contains(sample, "Keep this.") {
				summaries[hash] = longSummary
			}
		}
		result, _ := json.Marshal(summaries)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"id": "summary", "object": "chat.completion", "model": "test", "choices": []any{map[string]any{"index": 0, "finish_reason": "stop", "message": map[string]any{"role": "assistant", "content": string(result)}}}})
	}))
	defer srv.Close()
	old := testHandler.LLM
	retries, _ := llm.Retries(0)
	client := llm.New(llm.Config{BaseURL: srv.URL, APIKey: "test", DefaultModel: "summary-test", MaxRetries: retries})
	testHandler.LLM = client
	defer func() { testHandler.LLM = old }()
	content := "Page lead.\n\n## Stable\nKeep this.\n## Large\n" + strings.Repeat("中", 3000) + "TAIL"
	created := f.create("session", "Summary", "summary", nil, nil, content)
	waitWikiSummary(t, f.project, created.Page.ID)
	nextInput := func() map[string]string {
		select {
		case input := <-inputs:
			return input
		default:
			t.Fatal("expected one model request")
			return nil
		}
	}
	first := nextInput()
	if len(first) != 2 || calls.Load() != 1 {
		t.Fatalf("initial requests %d samples %d", calls.Load(), len(first))
	}
	read := func() wikiMapPage {
		var out struct{ Pages []wikiMapPage }
		testutil.Call(t, testHandler.LabrastroWikiMap, f.request("task", "GET", "/baseline/map?page=summary", nil, nil)).Want(200).JSON(&out)
		return out.Pages[0]
	}
	if m := read(); m.Map.Summary != "Page lead." || m.Map.Sections[0].Summary != expectedStable || m.Map.Sections[1].Summary != "Compiled rule." {
		t.Fatalf("cache not visible: %+v", m.Map.Sections)
	}
	updated := f.fullWrite("session", "summary", created.Revision.RevisionNumber, strings.Replace(content, "TAIL", "NEW", 1))
	waitWikiSummary(t, f.project, created.Page.ID)
	second := nextInput()
	if len(second) != 1 || calls.Load() != 2 {
		t.Fatalf("incremental requests %d samples %d", calls.Load(), len(second))
	}
	for hash := range second {
		if _, ok := first[hash]; ok {
			t.Fatal("unchanged hash resubmitted")
		}
	}
	fail.Store(true)
	f.fullWrite("session", "summary", updated.Revision.RevisionNumber, "## Stable\nKeep this.\n## New\n> Fallback rule.")
	waitWikiSummary(t, f.project, created.Page.ID)
	nextInput()
	if m := read(); m.Map.Sections[0].Summary != expectedStable || m.Map.Sections[1].Summary != "Fallback rule." {
		t.Fatalf("fallback after error: %+v", m.Map.Sections)
	}
	testHandler.LLM = nil
	disabled := f.create("session", "Disabled", "disabled", nil, nil, "## Disabled\n> No model.")
	waitWikiSummary(t, f.project, disabled.Page.ID)
	if calls.Load() != 3 {
		t.Fatalf("disabled LLM made request: %d", calls.Load())
	}
	// A response arriving after actual project deletion must not re-create cache rows.
	fail.Store(false)
	delayed.Store(true)
	testHandler.LLM = client
	pending := f.create("session", "Late", "late", nil, nil, "## Late\nNew rule.")
	select {
	case <-inputs:
	case <-time.After(3 * time.Second):
		t.Fatal("late model job did not start")
	}
	testutil.Call(t, testHandler.DeleteProject, f.request("admin", "DELETE", "", nil, nil)).Want(204)
	close(release)
	waitWikiSummary(t, f.project, pending.Page.ID)
	if n := dbfx.Count(t, `SELECT count(*) FROM project_baseline_section_summary WHERE workspace_id=$1 AND project_id=$2`, testWorkspaceID, f.project); n != 0 {
		t.Fatalf("project deletion left %d summary rows", n)
	}
}

func TestLabrastroBaselineWikiSummaryShedsAndTimesOut(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	entered := make(chan struct{}, cap(wikiSummarySlots)+1)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Read the request so the cancellation signal follows the real client connection.
		_, _ = io.Copy(io.Discard, r.Body)
		entered <- struct{}{}
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer srv.Close()
	defer close(release)
	old := testHandler.LLM
	retries, _ := llm.Retries(0)
	testHandler.LLM = llm.New(llm.Config{BaseURL: srv.URL, APIKey: "test", DefaultModel: "summary-test", MaxRetries: retries})
	defer func() { testHandler.LLM = old }()
	pages := []baselineWikiWriteOut{}
	for i := 0; i < cap(wikiSummarySlots); i++ {
		slug := fmt.Sprintf("job-%d", i)
		p := f.create("session", slug, slug, nil, nil, "## Rule\n> Fallback.")
		pages = append(pages, p)
		select {
		case <-entered:
		case <-time.After(3 * time.Second):
			t.Fatal("model job did not start")
		}
	}
	ninth := f.create("session", "Shed", "shed", nil, nil, "## Rule\n> Shed fallback.")
	waitWikiSummary(t, f.project, ninth.Page.ID)
	select {
	case <-entered:
		t.Fatal("over-capacity job reached model")
	default:
	}
	for _, p := range pages {
		waitWikiSummary(t, f.project, p.Page.ID)
	}
	var out struct{ Pages []wikiMapPage }
	testutil.Call(t, testHandler.LabrastroWikiMap, f.request("task", "GET", "/baseline/map?page=job-0", nil, nil)).Want(200).JSON(&out)
	if out.Pages[0].Map.Sections[0].Summary != "Fallback." {
		t.Fatalf("timeout lost deterministic fallback: %+v", out.Pages)
	}
}

func TestLabrastroBaselineWikiSummaryLargePageBudget(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	dbfx.Cleanup(t, `DELETE FROM project_baseline_section_summary WHERE workspace_id=$1 AND project_id=$2`, testWorkspaceID, f.project)
	requests := make(chan map[string]string, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct{ Messages []struct{ Content string } }
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Messages) < 2 {
			t.Errorf("invalid request: %v", err)
			w.WriteHeader(400)
			return
		}
		samples := map[string]string{}
		if err := json.Unmarshal([]byte(req.Messages[len(req.Messages)-1].Content), &samples); err != nil {
			t.Errorf("invalid samples: %v", err)
			w.WriteHeader(400)
			return
		}
		requests <- samples
		result := map[string]string{}
		for hash := range samples {
			result[hash] = "Compiled rule."
		}
		raw, _ := json.Marshal(result)
		finish := "stop"
		if len(samples) > 12 {
			finish = "length"
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"id": "summary", "object": "chat.completion", "model": "test", "choices": []any{map[string]any{"index": 0, "finish_reason": finish, "message": map[string]any{"role": "assistant", "content": string(raw)}}}})
	}))
	defer srv.Close()
	old := testHandler.LLM
	retries, _ := llm.Retries(0)
	testHandler.LLM = llm.New(llm.Config{BaseURL: srv.URL, APIKey: "test", DefaultModel: "summary-test", MaxRetries: retries})
	defer func() { testHandler.LLM = old }()
	var body strings.Builder
	for i := range 60 {
		fmt.Fprintf(&body, "## Section %d\n> Rule %d.\n%s\n", i, i, strings.Repeat("x", 1000))
	}
	content := body.String()
	created := f.create("session", "Large", "large", nil, nil, content)
	check := func(want int) map[string]string {
		t.Helper()
		waitWikiSummary(t, f.project, created.Page.ID)
		var batch map[string]string
		select {
		case batch = <-requests:
		default:
			t.Fatal("expected model request")
		}
		if len(batch) != 12 || len(requests) != 0 {
			t.Fatalf("expected one 12-section batch, got %d sections and %d extra calls", len(batch), len(requests))
		}
		if n := dbfx.Count(t, `SELECT count(*) FROM project_baseline_section_summary WHERE workspace_id=$1 AND project_id=$2`, testWorkspaceID, f.project); n != want {
			t.Fatalf("cached %d, want %d", n, want)
		}
		return batch
	}
	first := check(12)
	// Change an uncached section, keeping all first-batch hashes unchanged.
	for _, section := range engineering.SectionOutline(content) {
		if _, cached := first[section.SHA]; !cached {
			content = strings.Replace(content, section.Title+"\n", section.Title+" updated\n", 1)
			break
		}
	}
	f.fullWrite("session", "large", created.Revision.RevisionNumber, content)
	second := check(24)
	for hash := range second {
		if _, cached := first[hash]; cached {
			t.Fatal("cached section sent again")
		}
	}
}
