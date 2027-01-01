package handler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"unicode"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// inspirationKB stands in for the kb service's /v1/inspiration API: it
// records what reached it and answers however the test decides.
type inspirationKB struct {
	srv    *httptest.Server
	mu     sync.Mutex
	calls  []inspirationKBCall
	answer func(call inspirationKBCall) (int, http.Header, string)
}

type inspirationKBCall struct {
	Method, Path, Query string
	Header              http.Header
	Body                []byte
}

func newInspirationKB(t *testing.T) *inspirationKB {
	t.Helper()
	kb := &inspirationKB{answer: func(inspirationKBCall) (int, http.Header, string) {
		return http.StatusOK, http.Header{"Content-Type": {"application/json"}}, `{"operation_id":"op_1"}`
	}}
	kb.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		call := inspirationKBCall{Method: r.Method, Path: r.URL.Path, Query: r.URL.RawQuery, Header: r.Header.Clone(), Body: body}
		kb.mu.Lock()
		kb.calls = append(kb.calls, call)
		answer := kb.answer
		kb.mu.Unlock()
		status, header, payload := answer(call)
		for name, values := range header {
			w.Header()[name] = values
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(payload))
	}))
	t.Cleanup(kb.srv.Close)
	return kb
}

func (kb *inspirationKB) setAnswer(answer func(inspirationKBCall) (int, http.Header, string)) {
	kb.mu.Lock()
	defer kb.mu.Unlock()
	kb.answer = answer
}

func (kb *inspirationKB) recorded() []inspirationKBCall {
	kb.mu.Lock()
	defer kb.mu.Unlock()
	return append([]inspirationKBCall(nil), kb.calls...)
}

// inspirationFixture is a workspace with an admin, a member and a guest, an
// outsider, a runtime and an agent per side, and a handler copy wired to the
// kb stub with its own event bus.
type inspirationFixture struct {
	*testutil.Fixture
	h       Handler
	kb      *inspirationKB
	updates []events.Event
	spaces  []events.Event

	admin, member, guest, outsider              string
	adminRuntime, memberRuntime                 string
	adminAgent, memberAgent, memberAgentOnAdmin string
}

func newInspirationFixture(t *testing.T) *inspirationFixture {
	t.Helper()
	suffix := uuid.NewString()
	ws := dbfx.Workspace(t, "Inspiration", "insp-"+suffix, testutil.Cols{"issue_prefix": "INP", "settings": `{"you_should_know_enabled": true}`})
	f := &inspirationFixture{Fixture: testutil.New(testPool, ws, testUserID), h: *testHandler}
	f.h.Bus = events.New()
	f.h.Bus.Subscribe(protocol.EventInspirationUpdated, func(e events.Event) { f.updates = append(f.updates, e) })
	f.h.Bus.Subscribe(protocol.EventWorkspaceUpdated, func(e events.Event) { f.spaces = append(f.spaces, e) })
	f.kb = newInspirationKB(t)
	base, _ := url.Parse(f.kb.srv.URL)
	f.h.inspiration = &inspirationProxy{base: base, token: "kb_service_token", edgePrefix: "kb-media", urlOnly: true, client: f.kb.srv.Client()}

	f.admin = f.User(t, "Admin", "insp-admin-"+suffix+"@example.com")
	f.member = f.User(t, "成员小明", "insp-member-"+suffix+"@example.com")
	f.guest = f.User(t, "Guest", "insp-guest-"+suffix+"@example.com")
	f.outsider = f.User(t, "Outsider", "insp-outsider-"+suffix+"@example.com")
	f.Member(t, ws, f.admin, "admin")
	f.Member(t, ws, f.member, "member")
	f.Member(t, ws, f.guest, "guest")
	f.adminRuntime = f.Runtime(t, "Inspiration admin runtime", testutil.Cols{"owner_id": f.admin})
	f.memberRuntime = f.Runtime(t, "Inspiration member runtime", testutil.Cols{"owner_id": f.member})
	f.adminAgent = f.Agent(t, "Manager", f.adminRuntime, testutil.Cols{"owner_id": f.admin})
	f.memberAgent = f.Agent(t, "Helper", f.memberRuntime, testutil.Cols{"owner_id": f.member})
	f.memberAgentOnAdmin = f.Agent(t, "Helper on admin runtime", f.adminRuntime, testutil.Cols{"owner_id": f.member})
	return f
}

func (f *inspirationFixture) serve(t *testing.T, req *http.Request) *testutil.Response {
	t.Helper()
	router := chi.NewRouter()
	f.h.RegisterLabrastroInspirationRoutes(router)
	return testutil.Call(t, router.ServeHTTP, req)
}

func (f *inspirationFixture) call(t *testing.T, req *http.Request) *testutil.Response {
	t.Helper()
	req.Header.Set("X-Workspace-ID", f.WorkspaceID)
	return f.serve(t, req)
}

func (f *inspirationFixture) human(t *testing.T, user, method, path string, body any) *testutil.Response {
	t.Helper()
	return f.call(t, newRequestAs(user, method, path, body))
}

// run sends a task-token request as Auth stamps one: authenticated as the
// runtime owner, flagged task_token, carrying the run's people in context.
// An empty originator is a run no human triggered.
func (f *inspirationFixture) run(t *testing.T, runtimeOwner, agent, agentOwner, originator, method, path string, body any) *testutil.Response {
	t.Helper()
	id := func(s string) pgtype.UUID {
		if s == "" {
			return pgtype.UUID{}
		}
		u, err := util.ParseUUID(s)
		if err != nil {
			t.Fatalf("parse %q: %v", s, err)
		}
		return u
	}
	req := newRequestAs(runtimeOwner, method, path, body)
	req.Header.Set("X-Actor-Source", "task_token")
	req.Header.Set("X-Agent-ID", agent)
	req.Header.Set("X-Task-ID", uuid.NewString())
	run := middleware.NewTaskRun(id(runtimeOwner), id(agentOwner), id(originator), pgtype.UUID{})
	return f.call(t, req.WithContext(middleware.WithTaskRun(req.Context(), run)))
}

func (f *inspirationFixture) bind(t *testing.T, agentID string) {
	t.Helper()
	f.human(t, f.admin, http.MethodPut, "/api/inspiration/management-agent", map[string]any{"agent_id": agentID}).Want(http.StatusOK)
}

func TestInspirationProxy_HumanCallerIsThemself(t *testing.T) {
	f := newInspirationFixture(t)
	f.kb.setAnswer(func(inspirationKBCall) (int, http.Header, string) {
		return http.StatusOK, http.Header{"Content-Type": {"application/json"}}, `{"gallery_total":3}`
	})

	resp := f.human(t, f.admin, http.MethodGet, "/api/inspiration/items?q=fugue&limit=5", nil).Want(http.StatusOK)
	if resp.Text() != `{"gallery_total":3}` {
		t.Fatalf("body = %s, want kb's answer unchanged", resp.Text())
	}
	calls := f.kb.recorded()
	if len(calls) != 1 || calls[0].Method != http.MethodGet || calls[0].Path != "/v1/inspiration/items" || calls[0].Query != "q=fugue&limit=5" {
		t.Fatalf("kb calls = %+v, want one GET /v1/inspiration/items?q=fugue&limit=5", calls)
	}
	h := calls[0].Header
	if h.Get("Authorization") != "Bearer kb_service_token" || h.Get("X-KB-Workspace-ID") != f.WorkspaceID || h.Get("X-KB-Caller-User-ID") != f.admin ||
		h.Get("X-KB-Caller-Name") != "Admin" || h.Get("X-KB-Caller-Role") != "admin" || h.Get("X-KB-Actor") != "human:"+f.admin || h.Get("X-KB-Via") != "web" {
		t.Fatalf("trusted headers = %v", h)
	}
	if len(f.updates) != 0 {
		t.Fatalf("a read published %+v", f.updates)
	}

	// A member is a member, and a non-ASCII name travels percent-encoded so
	// kb's urllib.parse.unquote gives the name back.
	f.human(t, f.member, http.MethodGet, "/api/inspiration/status", nil).Want(http.StatusOK)
	h = f.kb.recorded()[1].Header
	if h.Get("X-KB-Caller-User-ID") != f.member || h.Get("X-KB-Caller-Role") != "member" || h.Get("X-KB-Actor") != "human:"+f.member {
		t.Fatalf("member headers = %v", h)
	}
	name := h.Get("X-KB-Caller-Name")
	if decoded, err := url.PathUnescape(name); err != nil || decoded != "成员小明" {
		t.Fatalf("X-KB-Caller-Name = %q (unescaped %q, %v), want the member's name", name, decoded, err)
	}
	for i := range name {
		if name[i] > unicode.MaxASCII {
			t.Fatalf("X-KB-Caller-Name = %q carries raw non-ASCII bytes", name)
		}
	}
}

func TestInspirationProxy_WriteForwardsBodyAndStatus(t *testing.T) {
	f := newInspirationFixture(t)
	status, payload := http.StatusConflict, `{"code":"cannot_dismiss_pending","message":"still pending"}`
	f.kb.setAnswer(func(inspirationKBCall) (int, http.Header, string) { return status, nil, payload })

	resp := f.human(t, f.member, http.MethodPost, "/api/inspiration/my-submissions/dismiss", map[string]any{"record_keys": []string{"ingest:douyin:1"}}).Want(http.StatusConflict)
	if resp.Text() != payload {
		t.Fatalf("body = %s, want kb's refusal passed through", resp.Text())
	}
	calls := f.kb.recorded()
	if len(calls) != 1 || calls[0].Path != "/v1/inspiration/my-submissions/dismiss" || calls[0].Header.Get("Content-Type") != "application/json" {
		t.Fatalf("kb call = %+v", calls)
	}
	var sent map[string]any
	if json.Unmarshal(calls[0].Body, &sent) != nil || len(sent) != 1 || sent["record_keys"] == nil {
		t.Fatalf("forwarded body = %s", calls[0].Body)
	}
	if keys, _ := sent["record_keys"].([]any); len(keys) != 1 || keys[0] != "ingest:douyin:1" {
		t.Fatalf("forwarded record_keys = %v", sent["record_keys"])
	}
	if len(f.updates) != 0 {
		t.Fatalf("a refused write published %+v", f.updates)
	}

	// Every write method goes through as itself, a member's edit of a concept
	// page included, and a successful one is an update for the workspace.
	status, payload = http.StatusOK, `{"operation_id":"op_7"}`
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete} {
		before := len(f.updates)
		f.human(t, f.member, method, "/api/inspiration/concepts/fugue", map[string]any{"definition": "Fugue: a theme that follows itself."}).Want(http.StatusOK)
		if last := f.kb.recorded()[len(f.kb.recorded())-1]; last.Method != method || last.Path != "/v1/inspiration/concepts/fugue" {
			t.Fatalf("%s reached kb as %s %s", method, last.Method, last.Path)
		}
		if len(f.updates) != before+1 {
			t.Fatalf("%s: updates = %d, want one per successful write", method, len(f.updates)-before)
		}
	}
	e := f.updates[len(f.updates)-1]
	if e.WorkspaceID != f.WorkspaceID || e.ActorType != "member" || e.ActorID != f.member {
		t.Fatalf("event = %+v, want the member's update in their workspace", e)
	}
	eventPayload := e.Payload.(map[string]any)
	if eventPayload["detail"] != "concepts/fugue" || eventPayload["via"] != "web" || eventPayload["workspace_id"] != f.WorkspaceID {
		t.Fatalf("event payload = %v", e.Payload)
	}
}

// Everyone who is not a member, and every machine credential that is not an
// agent run, is refused before kb hears about it.
func TestInspirationProxy_RefusesNonMembers(t *testing.T) {
	f := newInspirationFixture(t)
	for _, tc := range []struct {
		name string
		want int
		req  func(t *testing.T) *testutil.Response
	}{
		{"guest", http.StatusForbidden, func(t *testing.T) *testutil.Response {
			return f.human(t, f.guest, http.MethodGet, "/api/inspiration/status", nil)
		}},
		{"non-member", http.StatusForbidden, func(t *testing.T) *testutil.Response {
			return f.human(t, f.outsider, http.MethodGet, "/api/inspiration/status", nil)
		}},
		{"mcp token", http.StatusForbidden, func(t *testing.T) *testutil.Response {
			req := newRequestAs(f.member, http.MethodGet, "/api/inspiration/status", nil)
			req.Header.Set("X-Actor-Source", "mcp")
			return f.call(t, req)
		}},
		{"no workspace", http.StatusBadRequest, func(t *testing.T) *testutil.Response {
			req := newRequestAs(f.member, http.MethodGet, "/api/inspiration/status", nil)
			req.Header.Del("X-Workspace-ID")
			return f.serve(t, req)
		}},
		{"unsupported method", http.StatusMethodNotAllowed, func(t *testing.T) *testutil.Response {
			req := newRequestAs(f.member, http.MethodGet, "/api/inspiration/status", nil)
			req.Method = http.MethodOptions
			return f.call(t, req)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.req(t).Want(tc.want)
			if calls := f.kb.recorded(); len(calls) != 0 {
				t.Fatalf("kb was asked: %+v", calls)
			}
		})
	}
}

// The review queue and decisions, and unmounting, are admin's: the proxy says
// so itself with who is asking, and kb never sees the request. The gate
// judges the path as kb would receive it, so a `..`, a doubled slash or a
// trailing slash cannot write the route around it.
func TestInspirationProxy_AdminOnlyRoutesRefuseMembers(t *testing.T) {
	f := newInspirationFixture(t)
	for _, tc := range []struct{ method, path, kbPath, kbQuery string }{
		{http.MethodGet, "/api/inspiration/review", "/v1/inspiration/review", ""},
		{http.MethodGet, "/api/inspiration/review?kind=mount", "/v1/inspiration/review", "kind=mount"},
		{http.MethodPost, "/api/inspiration/review/decide", "/v1/inspiration/review/decide", ""},
		{http.MethodPost, "/api/inspiration/review/batch-approve", "/v1/inspiration/review/batch-approve", ""},
		{http.MethodPost, "/api/inspiration/categories", "/v1/inspiration/categories", ""},
		{http.MethodPut, "/api/inspiration/items/douyin/1/categories", "/v1/inspiration/items/douyin/1/categories", ""},
		{http.MethodPut, "/api/inspiration/items/douyin/1/categories/", "/v1/inspiration/items/douyin/1/categories", ""},
		{http.MethodPut, "/api/inspiration/items/douyin/1/purposes", "/v1/inspiration/items/douyin/1/purposes", ""},
		{http.MethodPut, "/api/inspiration/items/douyin/1/purposes/", "/v1/inspiration/items/douyin/1/purposes", ""},
		{http.MethodPost, "/api/inspiration/concepts/fugue/unmount", "/v1/inspiration/concepts/fugue/unmount", ""},
		{http.MethodPost, "/api/inspiration/x/../review/decide", "/v1/inspiration/review/decide", ""},
		{http.MethodGet, "/api/inspiration//review", "/v1/inspiration/review", ""},
		{http.MethodPost, "/api/inspiration/concepts/fugue/unmount/", "/v1/inspiration/concepts/fugue/unmount", ""},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			before := len(f.kb.recorded())
			var got map[string]any
			f.human(t, f.member, tc.method, tc.path, map[string]any{"review_id": "item:x", "action": "approve"}).Want(http.StatusForbidden).JSON(&got)
			if got["code"] != "admin_required" || got["message"] == "" {
				t.Fatalf("refusal = %v", got)
			}
			if caller, _ := got["caller"].(map[string]any); caller["user_id"] != f.member || caller["name"] != "成员小明" || caller["role"] != "member" {
				t.Fatalf("refusal caller = %v", got["caller"])
			}
			if len(f.kb.recorded()) != before {
				t.Fatalf("the member's request reached kb")
			}
			// The admin's own request goes through, query and all.
			updates := len(f.updates)
			f.human(t, f.admin, tc.method, tc.path, nil).Want(http.StatusOK)
			if tc.method == http.MethodPut && len(f.updates) != updates+1 {
				t.Fatalf("successful PUT published %d updates, want one", len(f.updates)-updates)
			}
			if calls := f.kb.recorded(); len(calls) != before+1 || calls[before].Method != tc.method || calls[before].Path != tc.kbPath || calls[before].Query != tc.kbQuery {
				t.Fatalf("admin call reached kb as %+v, want %s %s?%s", calls, tc.method, tc.kbPath, tc.kbQuery)
			}
		})
	}
	// Everything else is open to members on their own.
	f.human(t, f.member, http.MethodPost, "/api/inspiration/concepts/fugue/mount", map[string]any{"item_key": "douyin:1"}).Want(http.StatusOK)
}

func TestInspirationProxy_AdminOnlySubpaths(t *testing.T) {
	for _, tc := range []struct {
		subpath string
		want    bool
	}{
		{"review", true}, {"review/decide", true}, {"review/batch-approve", true}, {"review/x/y", true},
		{"categories", true}, {"concepts/fugue/unmount", true},
		{"items/douyin/1/categories", true}, {"items/douyin/1/purposes", true},
		{"items/douyin/purposes", false}, {"items/douyin/1/sub/purposes", false}, {"items/douyin/1/not-purposes", false},
		{"concepts", false}, {"concepts/fugue", false}, {"concepts/fugue/mount", false}, {"concepts/unmount/x", false},
		{"categories/x", false},
		{"items", false}, {"items/douyin/1", false}, {"items/douyin/1/media/video", false},
		{"items/douyin/categories", false}, {"items//1/categories", false}, {"items/douyin//categories", false},
		{"items/douyin/1/categories/extra", false}, {"items/douyin/1/sub/categories", false}, {"items/douyin/1/not-categories", false},
		{"ingest", false}, {"ingest/jobs", false},
		{"my-submissions", false}, {"operations/op/undo", false},
	} {
		if got := inspirationAdminOnly(tc.subpath); got != tc.want {
			t.Errorf("inspirationAdminOnly(%q) = %v, want %v", tc.subpath, got, tc.want)
		}
	}
}

func TestInspirationProxy_MemberRefreshesComments(t *testing.T) {
	f := newInspirationFixture(t)
	const path = "items/douyin/1/comments/refresh"
	f.kb.setAnswer(func(call inspirationKBCall) (int, http.Header, string) {
		if call.Method == http.MethodPost {
			return http.StatusAccepted, nil, `{"job_id":"job","status":"queued"}`
		}
		return http.StatusOK, nil, `{"job_id":"job","status":"succeeded"}`
	})
	f.human(t, f.member, http.MethodPost, "/api/inspiration/"+path, nil).Want(http.StatusAccepted)
	f.human(t, f.member, http.MethodGet, "/api/inspiration/"+path+"/job", nil).Want(http.StatusOK)
	for i, want := range []string{path, path + "/job"} {
		call := f.kb.recorded()[i]
		if call.Path != "/v1/inspiration/"+want || call.Header.Get("X-KB-Caller-Role") != "member" {
			t.Fatalf("unexpected forwarded request: %+v", call)
		}
	}
	if len(f.updates) != 1 {
		t.Fatalf("updates = %d, want only the enqueue broadcast", len(f.updates))
	}
}

// A concept page is the team's to edit: kb lets any member edit a live page
// and refuses the rest itself (a proposal, a status change) in its own words.
// The proxy only keeps an agent run on the bound management agent.
func TestInspirationProxy_MembersEditConceptPages(t *testing.T) {
	f := newInspirationFixture(t)
	page := map[string]any{"definition": "Fugue: a theme that follows itself."}
	f.human(t, f.member, http.MethodPut, "/api/inspiration/concepts/fugue", page).Want(http.StatusOK)
	if last := f.kb.recorded()[0]; last.Path != "/v1/inspiration/concepts/fugue" || last.Header.Get("X-KB-Caller-Role") != "member" {
		t.Fatalf("the member's edit reached kb as %+v", last)
	}
	if len(f.updates) != 1 {
		t.Fatalf("updates = %d, want the edit broadcast", len(f.updates))
	}

	// An agent run edits as the bound management agent only.
	f.run(t, f.member, f.memberAgent, f.member, f.member, http.MethodPut, "/api/inspiration/concepts/fugue", page).Want(http.StatusForbidden)
	f.bind(t, f.memberAgent)
	before := len(f.updates)
	f.run(t, f.member, f.memberAgent, f.member, f.member, http.MethodPut, "/api/inspiration/concepts/fugue", page).Want(http.StatusOK)
	if calls := f.kb.recorded(); len(calls) != 2 || calls[1].Header.Get("X-KB-Caller-Role") != "member" || calls[1].Header.Get("X-KB-Actor") != "agent:"+f.memberAgent || len(f.updates) != before+1 {
		t.Fatalf("the management agent's edit reached kb as %+v with %d updates, want one", calls, len(f.updates)-before)
	}

	// What kb refuses, it refuses itself: the status and body are its, and
	// nothing is published.
	refusal := `{"code":"admin_required","message":"仅管理员可执行此操作","my_pending_count":2}`
	f.kb.setAnswer(func(inspirationKBCall) (int, http.Header, string) {
		return http.StatusForbidden, http.Header{"Content-Type": {"application/json"}}, refusal
	})
	before = len(f.updates)
	resp := f.human(t, f.member, http.MethodPut, "/api/inspiration/concepts/fugue", map[string]any{"status": "active"}).Want(http.StatusForbidden)
	if resp.Text() != refusal || len(f.updates) != before {
		t.Fatalf("kb's refusal = %s with %d updates, want it passed through and nothing published", resp.Text(), len(f.updates)-before)
	}
}

// The subpath every gate judges is the one kb receives: cleaned once at the
// door, and a path that climbs out of the library is not one at all.
func TestInspirationCanonicalSubpath(t *testing.T) {
	// The request path as r.URL.Path carries it: decoded.
	for _, tc := range []struct {
		requestPath string
		wantSubpath string
		wantMedia   bool
	}{
		{"/api/inspiration/review/decide", "review/decide", false},
		{"/api/inspiration/x/../review/decide", "review/decide", false},
		{"/api/inspiration//review", "review", false},
		{"/api/inspiration/concepts/fugue/unmount/", "concepts/fugue/unmount", false},
		{"/api/inspiration/items/douyin/中/media/cover", "items/douyin/中/media/cover", true},
		// An id that carried an encoded slash decodes to one segment too many.
		{"/api/inspiration/items/douyin/a/b/media/cover", "items/douyin/a/b/media/cover", false},
		{"/api/inspiration/items/../review/decide/media/../..", "review", false},
		{"/api/inspiration/../../v1/admin/tokens", "", false},
		{"/api/inspiration/concepts/../../../status", "", false},
		{"/api/inspiration/", "", false},
	} {
		subpath, ok := inspirationCanonicalSubpath(tc.requestPath)
		if !ok {
			if tc.wantSubpath != "" {
				t.Errorf("canonical(%q) escaped the library, want %q", tc.requestPath, tc.wantSubpath)
			}
			continue
		}
		if subpath != tc.wantSubpath || inspirationMediaSubpath(subpath) != tc.wantMedia {
			t.Errorf("canonical(%q) = %q (media %v), want %q (media %v)", tc.requestPath, subpath, inspirationMediaSubpath(subpath), tc.wantSubpath, tc.wantMedia)
		}
	}
}

// The adversarial core: a member wakes the admin's management agent in chat.
// The run's token is the admin's (it is the admin's runtime), but every call
// counts as the member at the member's role, and the admin-only writes are
// refused at the proxy.
func TestInspirationProxy_MemberRunOfAdminsAgentIsTheMember(t *testing.T) {
	f := newInspirationFixture(t)
	f.bind(t, f.adminAgent)
	f.updates, f.spaces = nil, nil

	// Reads pass, as the member.
	f.run(t, f.admin, f.adminAgent, f.admin, f.member, http.MethodGet, "/api/inspiration/status", nil).Want(http.StatusOK)
	h := f.kb.recorded()[0].Header
	if h.Get("X-KB-Caller-User-ID") != f.member || h.Get("X-KB-Caller-Name") != url.PathEscape("成员小明") || h.Get("X-KB-Caller-Role") != "member" ||
		h.Get("X-KB-Actor") != "agent:"+f.adminAgent || h.Get("X-KB-Via") != "chat" || h.Get("X-KB-Workspace-ID") != f.WorkspaceID {
		t.Fatalf("run headers = %v, want the member at member role as the agent", h)
	}

	// Admin-only writes are refused here, with the member as caller.
	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/api/inspiration/review/decide"},
		{http.MethodPost, "/api/inspiration/review/batch-approve"},
		{http.MethodPost, "/api/inspiration/concepts/fugue/unmount"},
		{http.MethodPut, "/api/inspiration/review/decide"},
	} {
		before := len(f.kb.recorded())
		var got map[string]any
		f.run(t, f.admin, f.adminAgent, f.admin, f.member, tc.method, tc.path, map[string]any{"review_id": "item:x", "action": "approve"}).Want(http.StatusForbidden).JSON(&got)
		if got["code"] != "admin_required" || got["caller"].(map[string]any)["user_id"] != f.member || got["caller"].(map[string]any)["role"] != "member" {
			t.Fatalf("%s %s: refusal = %v", tc.method, tc.path, got)
		}
		if len(f.kb.recorded()) != before {
			t.Fatalf("%s %s reached kb", tc.method, tc.path)
		}
	}

	// A member's own write, through the management agent, is the member's.
	before := len(f.updates)
	f.run(t, f.admin, f.adminAgent, f.admin, f.member, http.MethodPost, "/api/inspiration/concepts/fugue/mount", map[string]any{"item_key": "douyin:1"}).Want(http.StatusOK)
	if last := f.kb.recorded()[len(f.kb.recorded())-1]; last.Header.Get("X-KB-Caller-User-ID") != f.member || last.Header.Get("X-KB-Caller-Role") != "member" {
		t.Fatalf("mount reached kb as %+v", last)
	}
	if len(f.updates) != before+1 {
		t.Fatalf("updates = %d, want the mount broadcast", len(f.updates)-before)
	}
	if e := f.updates[len(f.updates)-1]; e.ActorType != "agent" || e.ActorID != f.adminAgent || e.WorkspaceID != f.WorkspaceID {
		t.Fatalf("event = %+v, want the agent's update in the workspace", e)
	}
}

// The cap runs both ways: whoever owns the agent, a run never rises above the
// lowest role among the people behind it.
func TestInspirationProxy_RunRoleIsTheLowestBehindIt(t *testing.T) {
	f := newInspirationFixture(t)
	for _, tc := range []struct {
		name, runtimeOwner, agent, agentOwner, originator, wantRole string
	}{
		{"member wakes the admin's agent on the admin's runtime", f.admin, f.adminAgent, f.admin, f.member, "member"},
		{"admin wakes a member's agent on the member's runtime", f.member, f.memberAgent, f.member, f.admin, "member"},
		{"admin wakes a member's agent on the admin's runtime", f.admin, f.memberAgentOnAdmin, f.member, f.admin, "member"},
		{"admin wakes their own agent", f.admin, f.adminAgent, f.admin, f.admin, "admin"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.run(t, tc.runtimeOwner, tc.agent, tc.agentOwner, tc.originator, http.MethodGet, "/api/inspiration/status", nil).Want(http.StatusOK)
			calls := f.kb.recorded()
			last := calls[len(calls)-1]
			if last.Header.Get("X-KB-Caller-User-ID") != tc.originator || last.Header.Get("X-KB-Caller-Role") != tc.wantRole || last.Header.Get("X-KB-Actor") != "agent:"+tc.agent {
				t.Fatalf("kb saw caller %s role %s actor %s, want %s %s agent:%s", last.Header.Get("X-KB-Caller-User-ID"), last.Header.Get("X-KB-Caller-Role"), last.Header.Get("X-KB-Actor"), tc.originator, tc.wantRole, tc.agent)
			}
			if last.Header.Get("X-KB-Caller-Name") != map[string]string{f.admin: "Admin", f.member: url.PathEscape("成员小明")}[tc.originator] {
				t.Fatalf("X-KB-Caller-Name = %q, want the originator's name", last.Header.Get("X-KB-Caller-Name"))
			}
		})
	}
}

// A run with no usable human behind it — none triggered it, the originator
// or the runtime owner or the agent's owner left, or the originator is a
// guest — holds no library access at all.
func TestInspirationProxy_RunWithoutAStandingHumanIsRefused(t *testing.T) {
	f := newInspirationFixture(t)
	for _, tc := range []struct {
		name, runtimeOwner, agent, agentOwner, originator string
	}{
		{"no human triggered it", f.admin, f.adminAgent, f.admin, ""},
		{"originator left the workspace", f.admin, f.adminAgent, f.admin, f.outsider},
		{"originator is a guest", f.admin, f.adminAgent, f.admin, f.guest},
		{"runtime owner left the workspace", f.outsider, f.adminAgent, f.admin, f.member},
		{"agent owner left the workspace", f.admin, f.adminAgent, f.outsider, f.member},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.run(t, tc.runtimeOwner, tc.agent, tc.agentOwner, tc.originator, http.MethodGet, "/api/inspiration/status", nil).Want(http.StatusForbidden)
			f.run(t, tc.runtimeOwner, tc.agent, tc.agentOwner, tc.originator, http.MethodPost, "/api/inspiration/ingest", map[string]any{"input": "x"}).Want(http.StatusForbidden)
			if calls := f.kb.recorded(); len(calls) != 0 {
				t.Fatalf("kb was asked: %+v", calls)
			}
		})
	}
}

// An agent run writes only as the bound management agent; its reads pass
// regardless, and a person's writes never consult the binding.
func TestInspirationProxy_AgentWriteNeedsTheManagementAgent(t *testing.T) {
	f := newInspirationFixture(t)
	ingest := func() *testutil.Response {
		return f.run(t, f.admin, f.adminAgent, f.admin, f.admin, http.MethodPost, "/api/inspiration/ingest", map[string]any{"input": "https://example.com/v/1"})
	}
	var got map[string]any
	ingest().Want(http.StatusForbidden).JSON(&got)
	if got["code"] != "not_management_agent" || got["caller"].(map[string]any)["user_id"] != f.admin {
		t.Fatalf("unbound: refusal = %v", got)
	}
	f.run(t, f.admin, f.memberAgentOnAdmin, f.member, f.admin, http.MethodPost, "/api/inspiration/ingest", nil).Want(http.StatusForbidden)
	// Another agent being bound does not help.
	f.bind(t, f.memberAgentOnAdmin)
	ingest().Want(http.StatusForbidden)
	if calls := f.kb.recorded(); len(calls) != 0 {
		t.Fatalf("kb was asked: %+v", calls)
	}
	// Reads never needed the binding.
	f.run(t, f.admin, f.adminAgent, f.admin, f.admin, http.MethodGet, "/api/inspiration/status", nil).Want(http.StatusOK)

	f.bind(t, f.adminAgent)
	before := len(f.updates)
	ingest().Want(http.StatusOK)
	if len(f.updates) != before+1 {
		t.Fatalf("the management agent's write did not broadcast")
	}
	// A person's write is the person's own.
	f.human(t, f.member, http.MethodPost, "/api/inspiration/ingest", map[string]any{"input": "https://example.com/v/2"}).Want(http.StatusOK)
	if last := f.kb.recorded()[len(f.kb.recorded())-1]; last.Header.Get("X-KB-Actor") != "human:"+f.member {
		t.Fatalf("member write reached kb as %+v", last)
	}
}

func TestInspirationManagementAgent_Binding(t *testing.T) {
	f := newInspirationFixture(t)
	other := dbfx.Workspace(t, "Other", "insp-other-"+uuid.NewString(), testutil.Cols{"issue_prefix": "OTH"})
	archived := f.Agent(t, "Retired", f.adminRuntime, testutil.Cols{"owner_id": f.admin, "archived_at": testutil.Raw("now()")})
	foreign := f.Agent(t, "Foreign", "", testutil.Cols{"owner_id": f.admin, "workspace_id": other})
	f.updates, f.spaces = nil, nil

	var got inspirationManagementAgentResponse
	f.human(t, f.member, http.MethodGet, "/api/inspiration/management-agent", nil).Want(http.StatusOK).JSON(&got)
	if got.AgentID != nil || got.Agent != nil || got.Caller.UserID != f.member || got.Caller.Role != "member" || got.Caller.Name != "成员小明" {
		t.Fatalf("unbound response = %+v", got)
	}

	for _, tc := range []struct {
		name string
		req  func() *testutil.Response
		want int
	}{
		{"member cannot bind", func() *testutil.Response {
			return f.human(t, f.member, http.MethodPut, "/api/inspiration/management-agent", map[string]any{"agent_id": f.adminAgent})
		}, http.StatusForbidden},
		{"admin's own run cannot bind", func() *testutil.Response {
			return f.run(t, f.admin, f.adminAgent, f.admin, f.admin, http.MethodPut, "/api/inspiration/management-agent", map[string]any{"agent_id": f.adminAgent})
		}, http.StatusForbidden},
		{"agent of another workspace", func() *testutil.Response {
			return f.human(t, f.admin, http.MethodPut, "/api/inspiration/management-agent", map[string]any{"agent_id": foreign})
		}, http.StatusNotFound},
		{"archived agent", func() *testutil.Response {
			return f.human(t, f.admin, http.MethodPut, "/api/inspiration/management-agent", map[string]any{"agent_id": archived})
		}, http.StatusBadRequest},
		{"malformed id", func() *testutil.Response {
			return f.human(t, f.admin, http.MethodPut, "/api/inspiration/management-agent", map[string]any{"agent_id": "nope"})
		}, http.StatusBadRequest},
		{"missing id", func() *testutil.Response {
			return f.human(t, f.admin, http.MethodPut, "/api/inspiration/management-agent", map[string]any{})
		}, http.StatusBadRequest},
		{"non-string id", func() *testutil.Response {
			return f.human(t, f.admin, http.MethodPut, "/api/inspiration/management-agent", map[string]any{"agent_id": 7})
		}, http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.req().Want(tc.want)
			if settings := f.workspaceSettings(t); strings.Contains(string(settings), "inspiration_agent_id") {
				t.Fatalf("settings = %s, want still unbound", settings)
			}
			if len(f.updates) != 0 || len(f.spaces) != 0 {
				t.Fatalf("a refused binding published %+v %+v", f.updates, f.spaces)
			}
		})
	}

	// An admin binds: the key lands next to the settings already there, and
	// both the workspace and the library hear about it.
	f.human(t, f.admin, http.MethodPut, "/api/inspiration/management-agent", map[string]any{"agent_id": f.adminAgent}).Want(http.StatusOK).JSON(&got)
	if got.AgentID == nil || *got.AgentID != f.adminAgent || got.Agent == nil || got.Agent.ID != f.adminAgent || got.Agent.Name != "Manager" || got.Caller.Role != "admin" {
		t.Fatalf("bound response = %+v", got)
	}
	var settings map[string]any
	if json.Unmarshal(f.workspaceSettings(t), &settings) != nil || settings["inspiration_agent_id"] != f.adminAgent || settings["you_should_know_enabled"] != true {
		t.Fatalf("settings = %s, want the agent bound beside the existing keys", f.workspaceSettings(t))
	}
	if len(f.updates) != 1 || len(f.spaces) != 1 || f.spaces[0].WorkspaceID != f.WorkspaceID || f.spaces[0].ActorID != f.admin {
		t.Fatalf("binding published %+v and %+v, want one inspiration:updated and one workspace:updated", f.updates, f.spaces)
	}
	// Reads see the binding, including from a run.
	f.run(t, f.admin, f.adminAgent, f.admin, f.member, http.MethodGet, "/api/inspiration/management-agent", nil).Want(http.StatusOK).JSON(&got)
	if got.AgentID == nil || *got.AgentID != f.adminAgent || got.Caller.UserID != f.member {
		t.Fatalf("run read the binding as %+v", got)
	}

	// null unbinds, and the other keys stay.
	f.updates, f.spaces = nil, nil
	f.human(t, f.admin, http.MethodPut, "/api/inspiration/management-agent", map[string]any{"agent_id": nil}).Want(http.StatusOK).JSON(&got)
	if got.AgentID != nil || got.Agent != nil {
		t.Fatalf("unbound response = %+v", got)
	}
	if settings := f.workspaceSettings(t); strings.Contains(string(settings), "inspiration_agent_id") || !strings.Contains(string(settings), "you_should_know_enabled") {
		t.Fatalf("settings = %s, want the key removed and the rest kept", settings)
	}
	if len(f.updates) != 1 || len(f.spaces) != 1 {
		t.Fatalf("unbinding published %+v and %+v", f.updates, f.spaces)
	}
}

// The settings page saves whole snapshots, but the binding is not its to
// write: the generic workspace update keeps the binding that stands, so a
// snapshot taken before another admin rebound, or unbound, the agent changes
// nothing, while every other key in it still saves.
func TestInspirationManagementAgent_GenericSettingsUpdateKeepsTheBinding(t *testing.T) {
	f := newInspirationFixture(t)
	const otherKey = "you_should_know_enabled"
	saveSnapshot := func(binding any) {
		t.Helper()
		settings, _ := json.Marshal(map[string]any{otherKey: false, "inspiration_agent_id": binding})
		if _, err := f.h.Queries.UpdateWorkspace(t.Context(), db.UpdateWorkspaceParams{ID: parseUUID(f.WorkspaceID), Settings: settings}); err != nil {
			t.Fatalf("generic settings update: %v", err)
		}
	}
	bound := func() *string {
		t.Helper()
		var got inspirationManagementAgentResponse
		f.human(t, f.admin, http.MethodGet, "/api/inspiration/management-agent", nil).Want(http.StatusOK).JSON(&got)
		return got.AgentID
	}

	// Unbound stays unbound, whatever the snapshot says.
	saveSnapshot(f.adminAgent)
	if got := bound(); got != nil {
		t.Fatalf("a snapshot bound %q, want still unbound", *got)
	}

	// Admin two rebinds; admin one's older snapshot names the previous agent.
	f.bind(t, f.adminAgent)
	f.bind(t, f.memberAgentOnAdmin)
	saveSnapshot(f.adminAgent)
	if got := bound(); got == nil || *got != f.memberAgentOnAdmin {
		t.Fatalf("binding after a stale snapshot = %v, want %s", got, f.memberAgentOnAdmin)
	}
	var settings map[string]any
	if json.Unmarshal(f.workspaceSettings(t), &settings) != nil || settings[otherKey] != false {
		t.Fatalf("settings = %s, want the snapshot's other key saved", f.workspaceSettings(t))
	}

	// And unbinding is a change the snapshot cannot undo either.
	f.human(t, f.admin, http.MethodPut, "/api/inspiration/management-agent", map[string]any{"agent_id": nil}).Want(http.StatusOK)
	saveSnapshot(f.adminAgent)
	if got := bound(); got != nil {
		t.Fatalf("a stale snapshot revived %q after unbinding", *got)
	}
}

// A binding whose agent is archived, or no longer belongs to the workspace,
// reads as unbound: the page does not show it and no run writes through it.
func TestInspirationManagementAgent_InvalidBindingReadsAsUnbound(t *testing.T) {
	f := newInspirationFixture(t)
	retired := f.Agent(t, "Retiring", f.adminRuntime, testutil.Cols{"owner_id": f.admin})
	f.bind(t, retired)
	if _, err := testPool.Exec(t.Context(), `UPDATE agent SET archived_at = now() WHERE id = $1`, retired); err != nil {
		t.Fatalf("archive the bound agent: %v", err)
	}
	other := dbfx.Workspace(t, "Other", "insp-other-"+uuid.NewString(), testutil.Cols{"issue_prefix": "OTH"})
	foreign := f.Agent(t, "Foreign", "", testutil.Cols{"owner_id": f.admin, "workspace_id": other})
	for name, agentID := range map[string]string{"archived agent": retired, "agent of another workspace": foreign} {
		t.Run(name, func(t *testing.T) {
			// Only the endpoint validates; write the key the way a bad edit would.
			if _, err := f.h.Queries.LabrastroSetWorkspaceInspirationAgent(t.Context(), db.LabrastroSetWorkspaceInspirationAgentParams{ID: parseUUID(f.WorkspaceID), AgentID: pgtype.Text{String: agentID, Valid: true}}); err != nil {
				t.Fatalf("bind %s: %v", name, err)
			}
			var got map[string]any
			f.human(t, f.admin, http.MethodGet, "/api/inspiration/management-agent", nil).Want(http.StatusOK).JSON(&got)
			if got["agent_id"] != nil || got["agent"] != nil {
				t.Fatalf("response = %v, want the invalid binding shown as unbound", got)
			}
			var refusal map[string]any
			f.run(t, f.admin, agentID, f.admin, f.admin, http.MethodPost, "/api/inspiration/ingest", map[string]any{"input": "x"}).Want(http.StatusForbidden).JSON(&refusal)
			if refusal["code"] != "not_management_agent" {
				t.Fatalf("a run of the %s wrote: %v", name, refusal)
			}
			if calls := f.kb.recorded(); len(calls) != 0 {
				t.Fatalf("kb was asked: %+v", calls)
			}
		})
	}
}

func (f *inspirationFixture) workspaceSettings(t *testing.T) []byte {
	t.Helper()
	var settings []byte
	if err := testPool.QueryRow(t.Context(), `SELECT settings FROM workspace WHERE id = $1`, f.WorkspaceID).Scan(&settings); err != nil {
		t.Fatalf("read workspace settings: %v", err)
	}
	return settings
}

// A subpath that climbs out of the inspiration API never reaches kb, in any
// of its spellings.
func TestInspirationProxy_PathEscapeIsNotFound(t *testing.T) {
	f := newInspirationFixture(t)
	for _, path := range []string{
		"/api/inspiration/..%2F..%2Fv1%2Fadmin%2Ftokens",
		"/api/inspiration/%2e%2e/%2e%2e/v1/admin/tokens",
		"/api/inspiration/concepts/fugue/../../../status",
	} {
		f.human(t, f.member, http.MethodPost, path, map[string]any{"input": "x"}).Want(http.StatusNotFound)
	}
	if calls := f.kb.recorded(); len(calls) != 0 {
		t.Fatalf("kb was asked: %+v", calls)
	}
}

type inspirationFailingTransport struct{}

func (inspirationFailingTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, errors.New("connection refused")
}

func TestInspirationProxy_KbUnreachable(t *testing.T) {
	f := newInspirationFixture(t)
	f.h.inspiration.client = &http.Client{Transport: inspirationFailingTransport{}}
	f.human(t, f.member, http.MethodGet, "/api/inspiration/status", nil).Want(http.StatusBadGateway)
	f.human(t, f.member, http.MethodGet, "/api/inspiration/items/douyin/1/media/audio", nil).Want(http.StatusBadGateway)
	if len(f.updates) != 0 {
		t.Fatalf("a failed call published %+v", f.updates)
	}
}

func TestNewInspirationProxyFromEnv(t *testing.T) {
	t.Setenv("KB_API_BASE_URL", "")
	t.Setenv("KB_API_SERVICE_TOKEN", "")
	if got := newInspirationProxyFromEnv(); got != nil {
		t.Fatalf("proxy = %+v, want none without KB_API_BASE_URL", got)
	}
	t.Setenv("KB_API_BASE_URL", " http://kb.internal:49030/ ")
	t.Setenv("KB_API_SERVICE_TOKEN", "kb_proxy_token")
	t.Setenv("COOKIE_DOMAIN", "")
	got := newInspirationProxyFromEnv()
	if got == nil || got.base.String() != "http://kb.internal:49030" || got.token != "kb_proxy_token" || got.edgePrefix != "kb-media" || !got.urlOnly {
		t.Fatalf("proxy = %+v", got)
	}
	// An explicitly empty bucket turns the edge off, whatever the prefix says.
	t.Setenv("KB_MEDIA_EDGE_BUCKET", "")
	t.Setenv("KB_MEDIA_EDGE_URL_PREFIX", "/edge-media/")
	if got = newInspirationProxyFromEnv(); got.edgePrefix != "" {
		t.Fatalf("edgePrefix = %q, want the edge off for an explicitly empty bucket", got.edgePrefix)
	}
	// A named bucket takes the prefix over its own name.
	t.Setenv("KB_MEDIA_EDGE_BUCKET", "team-media")
	if got = newInspirationProxyFromEnv(); got.edgePrefix != "edge-media" {
		t.Fatalf("edgePrefix = %q, want the URL prefix over the bucket", got.edgePrefix)
	}
	t.Setenv("KB_MEDIA_EDGE_URL_PREFIX", "")
	if got = newInspirationProxyFromEnv(); got.edgePrefix != "team-media" {
		t.Fatalf("edgePrefix = %q, want the bucket", got.edgePrefix)
	}
	t.Setenv("COOKIE_DOMAIN", ".example.test")
	if got = newInspirationProxyFromEnv(); got.urlOnly {
		t.Fatal("urlOnly = true with COOKIE_DOMAIN set")
	}
	t.Setenv("KB_API_BASE_URL", "not a url")
	if got = newInspirationProxyFromEnv(); got != nil {
		t.Fatalf("proxy = %+v, want none for an unparsable KB_API_BASE_URL", got)
	}
}
