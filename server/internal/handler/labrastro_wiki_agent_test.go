package handler

import (
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/engineering/traceability"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type wikiAgentFixture struct {
	baselineWikiFixture
	route          http.Handler
	session, token string
}

func newWikiAgentFixture(t *testing.T) *wikiAgentFixture {
	f := newBaselineWikiFixture(t)
	f.enable()
	f.create("session", "Rules", "rules", nil, nil, "## [BR-4] Delivery\nOriginal\n### [BR-5] Child\nKeep")
	return bindWikiAgent(t, f, "rules#BR-4")
}

func bindWikiAgent(t *testing.T, f baselineWikiFixture, scope ...string) *wikiAgentFixture {
	t.Helper()
	router := chi.NewRouter()
	testHandler.RegisterLabrastroWikiAgentRoutes(router)
	a := &wikiAgentFixture{baselineWikiFixture: f, route: router}
	var got struct {
		Session string `json:"chat_session_id"`
		Checked string `json:"last_checked_at"`
	}
	a.call("member", "PATCH", "", map[string]any{"wiki_agent_id": f.agent}).Want(403)
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": f.agent, "fact_sync_scope": scope}).Want(200).JSON(&got)
	if got.Checked == "" {
		t.Fatal("initial scan timestamp missing from binding response")
	}
	a.session = got.Session
	dbfx.Cleanup(t, "DELETE FROM project_wiki_change_proposal WHERE project_id=$1", f.project)
	dbfx.Cleanup(t, "DELETE FROM project_wiki_agent_permission WHERE project_id=$1", f.project)
	dbfx.Cleanup(t, "DELETE FROM project_wiki_agent_config WHERE project_id=$1", f.project)
	dbfx.Cleanup(t, "DELETE FROM chat_session WHERE id=$1", a.session)
	dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE chat_session_id=$1", a.session)
	dbfx.Cleanup(t, "DELETE FROM chat_message WHERE chat_session_id=$1", a.session)
	return a
}

func (a *wikiAgentFixture) call(user, method, path string, body any) *testutil.Response {
	a.t.Helper()
	req := newRequest(method, "/api/projects/"+a.project+"/wiki-agent"+path, body)
	switch user {
	case "member":
		req.Header.Set("X-User-ID", a.memberUser)
	case "agent":
		return a.asAgent(req)
	}
	return testutil.Call(a.t, a.route.ServeHTTP, req)
}

func (a *wikiAgentFixture) asAgent(req *http.Request) *testutil.Response {
	a.t.Helper()
	req.Header.Set("Authorization", "Bearer "+a.token)
	handler := middleware.Auth(testHandler.Queries, nil, nil)(middleware.RequireWorkspaceMember(testHandler.Queries)(a.route))
	return testutil.Call(a.t, handler.ServeHTTP, req)
}

func (a *wikiAgentFixture) ask(user string) string {
	a.t.Helper()
	var result struct {
		ID      string `json:"task_id"`
		Sources []string
	}
	a.call(user, "POST", "/sessions", map[string]any{"page_slug": "rules", "section": "BR-4", "to_revision": 1, "question": "What changed?"}).Want(202).JSON(&result)
	if len(result.Sources) == 0 || result.Sources[0] != "rules#BR-4@v1" {
		a.t.Fatal(result)
	}
	return result.ID
}

func (a *wikiAgentFixture) start() {
	a.t.Helper()
	task := a.ask("session")
	dbfx.Exec(a.t, "UPDATE agent_task_queue SET status='running' WHERE id=$1", task)
	a.token = inboxTaskCredential(a.t, task, a.agent, testWorkspaceID, testUserID)
}

func TestWikiAgentLeadContext(t *testing.T) {
	f := newBaselineWikiFixture(t)
	h, _ := newWorkbenchHandler(t, true)
	lead, runtime, daemon := createRuntimeGuardAgent(t, t.Context())
	chat := dbfx.ChatSession(t, lead, testutil.Cols{"project_id": f.project, "is_project_main": true})
	dbfx.Exec(t, "UPDATE project SET chat_session_id=$1, lead_agent_id=$2 WHERE id=$3", chat, lead, f.project)
	ordinary := dbfx.ChatSession(t, lead, testutil.Cols{"project_id": f.project})
	claim := func(session string) string {
		t.Helper()
		id := sendDirectChat(t, t.Context(), lead, session, "Check the rule")
		var got struct{ Task AgentTaskResponse }
		claimForRuntimeExpecting(t, h, runtime, daemon, 200).JSON(&got)
		if got.Task.ID != id {
			t.Fatalf("claimed %s instead of %s", got.Task.ID, id)
		}
		dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed', completed_at=now() WHERE id=$1", id)
		return got.Task.ProjectDescription
	}
	disabled := claim(chat)
	f.enable()
	f.create("session", "Rules", "rules", nil, nil, "## [BR-4] Configuration")
	plain := claim(chat)
	a := bindWikiAgent(t, f)
	if got := claim(chat); !strings.Contains(got, a.agent) || !strings.Contains(got, "rules Rules v1") {
		t.Fatalf("missing maintainer or directory: %s", got)
	}
	if claim(ordinary) != plain {
		t.Fatal("ordinary chat received the maintainer")
	}
	next := dbfx.Agent(t, "New\nmaintainer", testRuntimeID)
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": next}).Want(200)
	if got := claim(chat); strings.Contains(got, a.agent) || !strings.Contains(got, "New maintainer") || !strings.Contains(got, next) {
		t.Fatalf("wrong maintainer after swap: %s", got)
	}
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": nil}).Want(200)
	if claim(chat) != plain {
		t.Fatal("unbinding did not restore the directory")
	}
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": a.agent}).Want(200)
	dbfx.Exec(t, "UPDATE agent SET archived_at=now() WHERE id=$1", a.agent)
	if claim(chat) != plain {
		t.Fatal("archived maintainer disclosed")
	}
	wantBaselineWikiCode(t, a.call("session", "POST", "/sessions", map[string]any{"question": "Check the rule"}), 403, "wiki_agent_invoke_denied")

	// Transferring the agent to the runtime owner restores runtime access
	// but removes the caller's permission to invoke the private agent.
	memberRuntime := dbfx.Runtime(t, "Member runtime", testutil.Cols{"owner_id": f.memberUser})
	dbfx.Exec(t, "UPDATE agent SET archived_at=NULL, runtime_id=$1 WHERE id=$2", memberRuntime, a.agent)
	if claim(chat) != plain {
		t.Fatal("maintainer disclosed despite losing access to its private runtime")
	}
	dbfx.Exec(t, "UPDATE agent SET owner_id=$1 WHERE id=$2", f.memberUser, a.agent)
	if claim(chat) != plain {
		t.Fatal("private maintainer disclosed after invocation access was lost")
	}
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": next}).Want(200)
	f.disable()
	if claim(chat) != disabled || dbfx.Count(t, "SELECT count(*) FROM agent_task_queue WHERE chat_session_id=$1", a.session) != 0 {
		t.Fatal("disabled engineering leaked context or a claim started a Wiki turn")
	}
}

func TestWikiAgentPrivateAnswer(t *testing.T) {
	a := newWikiAgentFixture(t)
	task := a.ask("session")
	dbfx.Insert(t, "chat_message", testutil.Cols{"chat_session_id": a.session, "task_id": task, "role": "assistant", "content": "Private answer"})
	dbfx.Exec(t, `UPDATE agent_task_queue SET status='completed',result='{"output":"Private answer"}' WHERE id=$1`, task)
	var result struct {
		Turns []struct {
			Answer  string
			Sources []string
		}
	}
	a.call("session", "GET", "", nil).Want(200).JSON(&result)
	if len(result.Turns) != 1 || result.Turns[0].Answer != "Private answer" || result.Turns[0].Sources[0] != "rules#BR-4@v1" {
		t.Fatal(result)
	}
	a.call("member", "GET", "", nil).Want(200).JSON(&result)
	if len(result.Turns) != 0 {
		t.Fatal("another member could read the conversation")
	}

	// A subsequent isolated run by the same user cannot recover this reply
	// from generic agent history either.
	a.start()
	req := withURLParam(newRequest("GET", "/api/agents/"+a.agent+"/tasks", nil), "id", a.agent)
	req.Header.Set("Authorization", "Bearer "+a.token)
	list := middleware.Auth(testHandler.Queries, nil, nil)(http.HandlerFunc(testHandler.ListAgentTasks))
	body := testutil.Call(t, list.ServeHTTP, req).Want(200).Body.String()
	if !strings.Contains(body, task) || strings.Contains(body, "Private answer") {
		t.Fatal("isolated history must show task presence without the result")
	}
}

func TestWikiPermissionSource(t *testing.T) {
	a := newWikiAgentFixture(t)
	page := a.ask("session")
	a.runInput(page)
	wantBaselineWikiCode(t, a.permission(page, 0, true, true), 403, "invalid_permission_source")
	body := map[string]any{"binding_epoch": 1, "base_revision": 0, "can_decide": true}
	wantBaselineWikiCode(t, a.call("session", "POST", "/permissions", body), 422, "invalid_wiki_permissions")
	body["can_execute"], body["input_id"] = true, page
	wantBaselineWikiCode(t, a.call("session", "POST", "/permissions", body), 400, "invalid_request")
}

func TestWikiAgentTurnAudience(t *testing.T) {
	a := newWikiAgentFixture(t)
	dbfx.Exec(t, "UPDATE agent SET visibility='workspace',permission_mode='public_to' WHERE id=$1", a.agent)
	dbfx.Insert(t, "agent_invocation_target", testutil.Cols{"agent_id": a.agent, "target_type": "workspace", "target_id": testWorkspaceID})
	taskID := a.ask("member")
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='running', started_at=now() WHERE id=$1", taskID)
	dbfx.Cleanup(t, "DELETE FROM task_message WHERE task_id=$1", taskID)
	h := *testHandler
	h.Bus = events.New()
	h.TaskService = service.NewTaskService(h.Queries, testPool, h.Hub, h.Bus)
	h.TaskService.QuickActions = stubChatQuickActionsLLM{}
	var live, done events.Event
	h.Bus.Subscribe(protocol.EventTaskMessage, func(e events.Event) { live = e })
	h.Bus.Subscribe(protocol.EventChatDone, func(e events.Event) { done = e })
	testutil.Call(t, h.ReportTaskMessages, batchMessagesRequest(t, taskID, []any{
		map[string]any{"seq": 1, "type": "text", "content": "Private work"},
	})).Want(200)
	if _, err := h.TaskService.CompleteTask(t.Context(), parseUUID(taskID), []byte(`{"output":"Private answer"}`), "", "", "", false, "", ""); err != nil {
		t.Fatal(err)
	}
	if reply, ok := done.Payload.(protocol.ChatDonePayload); !ok || reply.Content != "Private answer" || reply.QuickActionsPending {
		t.Fatal("expected a private reply without suggestions from shared chat history")
	}
	if live.ChatSessionOwnerID != a.memberUser || done.ChatSessionOwnerID != a.memberUser {
		t.Errorf("private turn went to message=%s done=%s, want %s", live.ChatSessionOwnerID, done.ChatSessionOwnerID, a.memberUser)
	}
	for user, status := range map[string]int{testUserID: 404, a.memberUser: 200} {
		req := withURLParam(newRequestAs(user, "GET", "/api/tasks/"+taskID+"/messages", nil), "taskId", taskID)
		req = req.WithContext(middleware.SetMemberContext(req.Context(), testWorkspaceID, db.Member{}))
		messages := testutil.Call(t, h.ListTaskMessagesByUser, req).Want(status)
		if strings.Contains(messages.Text(), "Private work") != (user == a.memberUser) {
			t.Fatal("only the requester should see the Wiki turn's transcript")
		}
		getContextReceipt(t, taskID, user).Want(status)
		getTaskUsageByUser(t, taskID, user, testWorkspaceID).Want(status)

		var tasks []AgentTaskResponse
		list := withURLParam(newRequestAs(user, "GET", "/api/agents/"+a.agent+"/tasks", nil), "id", a.agent)
		testutil.Call(t, h.ListAgentTasks, list).Want(200).JSON(&tasks)
		i := slices.IndexFunc(tasks, func(task AgentTaskResponse) bool { return task.ID == taskID })
		if i < 0 || tasks[i].Result != nil {
			t.Fatal("agent history should list the turn without its result")
		}
	}
}

func TestWikiAgentConnectedAppIsolation(t *testing.T) {
	f := newAutopilotAppsFixture(t)
	f.seedTeamComposio(t, "gmail")
	if w := f.putAgentApps(t, testUserID, []map[string]string{{"toolkit_slug": "gmail", "account_scope": "team", "level": "confirm_writes"}}); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	a := newWikiAgentFixture(t)
	router := chi.NewRouter()
	f.h.RegisterLabrastroWikiAgentRoutes(router)
	a.route = router
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": f.agentID}).Want(200)
	taskID := a.ask("member")
	claimed := f.claimNextTask(t)
	if claimed.ID != taskID {
		t.Fatalf("claimed %s, want Wiki task %s", claimed.ID, taskID)
	}
	if len(claimed.ConnectedApps) > 0 || claimed.AppsGatewayToken != "" || claimed.Agent.AppsOverlayMerged {
		t.Error("Wiki claim must omit connected apps and their credentials")
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", taskID)

	// A request may still be pending from an earlier deployment. Its decision
	// must not enqueue a direct message in the shared Wiki session.
	chat := dbfx.ChatSession(t, f.agentID, testutil.Cols{"creator_id": a.memberUser})
	dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE chat_session_id=$1", chat)
	dbfx.Cleanup(t, "DELETE FROM chat_message WHERE chat_session_id=$1", chat)
	ordinary := dbfx.Task(t, f.agentID, testutil.Cols{
		"runtime_id": f.runtimeID, "chat_session_id": chat, "status": "completed",
		"originator_user_id": a.memberUser, "accountable_user_id": a.memberUser, "originator_source": "direct_human",
	})
	for _, tc := range []struct{ session, task, decision string }{
		{a.session, taskID, "approved"}, {a.session, taskID, "rejected"}, {chat, ordinary, "rejected"},
	} {
		req, err := f.h.Queries.CreateAppActionRequest(t.Context(), db.CreateAppActionRequestParams{
			WorkspaceID: parseUUID(testWorkspaceID), Kind: "action", TaskID: parseUUID(tc.task),
			ChatSessionID: parseUUID(tc.session), AgentID: parseUUID(f.agentID), ApproverUserID: parseUUID(a.memberUser),
			AccountScope: "team", ToolkitSlug: "gmail", ToolSlug: "GMAIL_SEND_EMAIL", ActionClass: "send", Arguments: []byte(`{}`),
			ExpiresAt: pgtype.Timestamptz{Time: time.Now().Add(time.Hour), Valid: true},
		})
		if err != nil {
			t.Fatal(err)
		}
		var decided db.AppActionRequest
		if tc.decision == "approved" {
			decided, err = f.h.ConnectedApps.Approve(t.Context(), req.WorkspaceID, req.ApproverUserID, req.ID, nil)
		} else {
			decided, err = f.h.ConnectedApps.Reject(t.Context(), req.WorkspaceID, req.ApproverUserID, req.ID, "Declined")
		}
		if err != nil || decided.Status != tc.decision {
			t.Fatal(decided.Status, decided.Error, err)
		}
		var resumed bool
		dbfx.QueryRow(t, "SELECT EXISTS(SELECT FROM agent_task_queue WHERE chat_session_id=$1 AND id<>$2)", tc.session, tc.task).Scan(&resumed)
		if resumed != (tc.session == chat) {
			t.Errorf("%s request resumed session %s = %t, only the ordinary chat should resume", tc.decision, tc.session, resumed)
		}
	}
}

func TestWikiAgentEpoch(t *testing.T) {
	a := newWikiAgentFixture(t)
	a.start()
	queued := a.ask("session")
	a.call("agent", "PATCH", "", map[string]any{"wiki_agent_id": nil}).Want(403)
	for _, path := range []string{"/api/chat/history", "/api/tasks/" + queued + "/messages", "/api/tasks/" + queued + "/context-receipt", "/api/tasks/" + queued + "/usage"} {
		req := newRequest("GET", path, nil)
		req.Header.Set("Authorization", "Bearer "+a.token)
		testutil.Call(t, middleware.Auth(testHandler.Queries, nil, nil)(a.route).ServeHTTP, req).Want(403)
	}
	next := dbfx.Agent(t, "Wiki successor "+uuid.NewString(), testRuntimeID)
	for i, id := range []any{next, nil, a.agent} {
		var config struct {
			Epoch int `json:"binding_epoch"`
		}
		a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": id}).Want(200).JSON(&config)
		if config.Epoch != i+2 {
			t.Fatal(config)
		}
		if id == next {
			request := map[string]any{"question": "What changed?", "binding_epoch": 1}
			wantBaselineWikiCode(t, a.call("session", "POST", "/sessions", request), 403, "wiki_agent_epoch_stale")
			if dbfx.Count(t, "SELECT count(*) FROM agent_task_queue WHERE chat_session_id=$1 AND agent_id=$2", a.session, next) != 0 {
				t.Fatal("stale question reached the successor")
			}
			request["binding_epoch"] = config.Epoch
			a.call("session", "POST", "/sessions", request).Want(202)
		}
		wantBaselineWikiCode(t, a.call("agent", "POST", "/proposals", nil), 403, "wiki_agent_epoch_stale")
		// Ordinary issue and Wiki mutations must be fenced before dispatch too.
		serve := middleware.Auth(testHandler.Queries, nil, nil)(a.route)
		req := newRequest("PUT", "/api/projects/"+a.project+"/baseline/pages/rules/content", nil)
		req.Header.Set("Authorization", "Bearer "+a.token)
		wantBaselineWikiCode(t, testutil.Call(t, serve.ServeHTTP, req), 403, "wiki_agent_epoch_stale")
	}
	var status string
	dbfx.QueryRow(t, "SELECT status FROM agent_task_queue WHERE id=$1", queued).Scan(&status)
	if status != "cancelled" {
		t.Fatal(status)
	}
}

func TestWikiAgentChange(t *testing.T) {
	for _, decision := range []string{"effective", "approved_pending", "rejected"} {
		t.Run(decision, func(t *testing.T) {
			a := newWikiAgentFixture(t)
			a.start()
			var p struct{ ID string }
			a.call("agent", "POST", "/proposals", map[string]any{"edit_kind": "contract_change", "page_slug": "rules", "section": "BR-4", "base_revision_number": 1, "reason": "New policy", "content_markdown": "Updated"}).Want(201).JSON(&p)
			path := "/proposals/" + p.ID + "/decide"
			body := map[string]any{"decision": decision}
			a.call("member", "POST", path, body).Want(403)
			a.call("agent", "POST", path, body).Want(403)
			a.call("session", "POST", path, body).Want(200)
			var current string
			dbfx.QueryRow(t, "SELECT r.content_markdown FROM project_baseline_page p JOIN project_baseline_revision r ON r.id=p.current_revision_id WHERE p.project_id=$1", a.project).Scan(&current)
			if !strings.Contains(current, "Keep") || strings.Contains(current, "Updated") != (decision != "rejected") {
				t.Fatal(current)
			}
			if decision != "rejected" {
				var state string
				dbfx.QueryRow(t, "SELECT version_state FROM project_baseline_clause_version WHERE project_id=$1 ORDER BY created_at DESC LIMIT 1", a.project).Scan(&state)
				if state != decision {
					t.Fatal(state)
				}
			}
		})
	}
}

func TestWikiAgentFactSync(t *testing.T) {
	a := newWikiAgentFixture(t)
	a.start()
	issue := dbfx.Issue(t, "Delivery", testutil.Cols{"project_id": a.project, "status": "done"})
	linkMergedGitHubPRForTest(t, issue, "wiki-fact")
	pr := githubPRIDForTest(t, "wiki-fact", 1)
	fact := map[string]any{"edit_kind": "fact_sync", "page_slug": "rules", "section": "BR-5", "base_revision_number": 1, "issue_id": issue, "pull_request_id": pr}
	send := func(code int) { t.Helper(); a.call("agent", "POST", "/proposals", fact).Want(code) }
	send(403)
	fact["section"] = "BR-4"
	fact["content_markdown"] = "Overwrite"
	send(403)
	delete(fact, "content_markdown")
	fact["pull_request_id"] = uuid.NewString()
	send(422)
	fact["pull_request_id"] = pr
	send(200)
	send(409)
	fact["base_revision_number"] = 2
	send(200)
	var markdown, kind string
	dbfx.QueryRow(t, "SELECT r.content_markdown,v.edit_kind FROM project_baseline_revision r JOIN project_baseline_clause_version v ON v.revision_id=r.id WHERE r.project_id=$1 AND r.source_issue_id=$2 AND r.revision_number=2 AND v.semantic_version_id<>v.id", a.project, issue).Scan(&markdown, &kind)
	if kind != "fact_sync" || !strings.Contains(markdown, pr) || !strings.Contains(markdown, "Original") {
		t.Fatal(kind, markdown)
	}
	var preview traceability.ImpactPreviewResult
	a.preview(map[string]any{"page_slug": "rules", "from_revision": 1, "to_revision": 2}).Want(200).JSON(&preview)
	if len(preview.Changes) != 1 || preview.Changes[0].Edit != "fact_sync" || preview.Outcome != "confirmed_no_impact" {
		t.Fatal(preview)
	}
	if a.scan() != "" {
		t.Fatal("self-triggered on own fact")
	}
}

func (a *wikiAgentFixture) scan() string {
	a.t.Helper()
	dbfx.Exec(a.t, "UPDATE project_wiki_agent_config SET next_scan_at=now() WHERE project_id=$1", a.project)
	if err := testHandler.checkWikiAgent(a.t.Context(), db.DueWikiAgentsRow{WorkspaceID: parseUUID(testWorkspaceID), ProjectID: parseUUID(a.project)}); err != nil {
		a.t.Fatal(err)
	}
	var id string
	dbfx.QueryRow(a.t, "SELECT coalesce(check_task_id::text,'') FROM project_wiki_agent_config WHERE project_id=$1", a.project).Scan(&id)
	return id
}

func TestWikiAgentComponentAndDelivery(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	a := bindWikiAgent(t, env.f)
	model := "```c4\nspecification { element system tag contract }\nmodel { ledger = system 'Ledger' { #contract\n metadata { path 'ledger' clause 'rules#BR-1' } } }\n```"
	a.create("session", "Map", "map", nil, nil, model)
	issue := dbfx.Issue(t, "Delivery", testutil.Cols{"project_id": a.project, "status": "done"})
	issueBaselineTestRequest(env, "session", "POST", issue, issueBaselineTestBody(env, "changes", env.basis, env.target)).Want(200)
	linkMergedGitHubPRForTest(t, issue, "wiki-component")
	pr := githubPRIDForTest(t, "wiki-component", 1)
	res := a.call("session", "POST", "/sessions", map[string]any{"page_slug": "map", "component_fqn": "ledger", "to_revision": 1, "question": "What shipped?"}).Want(202)
	for _, ref := range []string{"map@v1", "ledger", issue, pr} {
		if !strings.Contains(res.Body.String(), ref) {
			t.Fatal(res.Body.String())
		}
	}
	task := a.scan()
	var context string
	dbfx.QueryRow(t, "SELECT context::text FROM agent_task_queue WHERE id=$1", task).Scan(&context)
	if !strings.Contains(context, "map@v1 · ledger") || !strings.Contains(context, issue) || !strings.Contains(context, pr) {
		t.Fatal(context)
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", task)
	if a.scan() != "" {
		t.Fatal("duplicate delivery investigation")
	}
	revised := strings.Replace(model, "Ledger", "Revised ledger", 1)
	a.fullWrite("session", "map", 1, revised)
	a.fullWrite("session", "map", 2, strings.Replace(revised, "model {", "model {  ", 1))
	task = a.scan()
	if task == "" {
		t.Fatal("a formatting edit masked an unscanned model change")
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", task)
	a.fullWrite("session", "map", 3, revised)
	if a.scan() != "" {
		t.Fatal("a formatting edit triggered another investigation")
	}
}

func TestWikiAgentHandoverAndCleanup(t *testing.T) {
	a := newWikiAgentFixture(t)
	a.fullWrite("session", "rules", 1, "## [BR-4] Delivery\nRevised\n### [BR-5] Child\nKeep")
	original := a.scan()
	next := dbfx.Agent(t, "Wiki successor "+uuid.NewString(), testRuntimeID)
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": next}).Want(200)
	if replacement := a.scan(); replacement == "" || replacement == original {
		t.Fatal("handover lost pending investigation")
	}
	if err := deleteProjectEngineering(t.Context(), testHandler.Queries, parseUUID(testWorkspaceID), parseUUID(a.project)); err != nil {
		t.Fatal(err)
	}
	var remains bool
	dbfx.QueryRow(t, "SELECT EXISTS(SELECT FROM chat_session WHERE id=$1) OR EXISTS(SELECT FROM project_wiki_agent_config WHERE project_id=$2)", a.session, a.project).Scan(&remains)
	if remains {
		t.Fatal("orphaned Wiki session")
	}
}

func TestWikiAgentReconcile(t *testing.T) {
	a := newWikiAgentFixture(t)
	a.tryWrite("session", "rules", map[string]any{"base_revision_number": 1, "content_markdown": "## [BR-4] Delivery\n**Original**\n### [BR-5] Child\nKeep", "edit_kind_hint": "editorial"}).Want(200)
	if a.scan() != "" {
		t.Fatal("editorial save started work")
	}
	a.fullWrite("session", "rules", 2, "## [BR-4] Delivery\nUpdated [[unknown]]\n### [BR-5] Child\nKeep")
	id := a.scan()
	if id == "" || a.scan() != id {
		t.Fatal("expected one investigation")
	}
	var payload string
	dbfx.QueryRow(t, "SELECT context::text FROM agent_task_queue WHERE id=$1", id).Scan(&payload)
	if !strings.Contains(payload, "unknown") || !strings.Contains(payload, "BR-4@v3") {
		t.Fatal(payload)
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", id)
	if a.scan() != "" {
		t.Fatal("replayed the same revision")
	}
	issue := dbfx.Issue(t, "Old delivery", testutil.Cols{"project_id": a.project, "status": "done"})
	linkMergedGitHubPRForTest(t, issue, "wiki-history")
	if a.scan() != "" {
		t.Fatal("periodic check disabled")
	}
	a.call("session", "PATCH", "", map[string]any{"checkin_enabled": true}).Want(200)
	dbfx.Exec(t, "UPDATE project_wiki_agent_config SET checkin_due_at=now() WHERE project_id=$1", a.project)
	id = a.scan()
	if id == "" {
		t.Fatal("legacy delivery not detected")
	}
	for i := 1; i <= 3; i++ {
		dbfx.Exec(t, "UPDATE agent_task_queue SET status='failed' WHERE id=$1", id)
		next := a.scan()
		if (next != id) != (i < 3) {
			t.Fatal(i, next, id)
		}
		id = next
	}
	var cfg struct {
		Attention bool `json:"needs_attention"`
	}
	a.call("session", "GET", "", nil).Want(200).JSON(&cfg)
	if !cfg.Attention {
		t.Fatal("failed checks did not escalate")
	}
}

func TestWikiProposalActivationProgress(t *testing.T) {
	a := newWikiAgentFixture(t)
	a.start()
	cols := testutil.Cols{"project_id": a.project}
	first, outside := dbfx.Issue(t, "First", cols), dbfx.Issue(t, "Outside", cols)
	var p struct{ ID string }
	a.call("agent", "POST", "/proposals", map[string]any{"edit_kind": "contract_change", "page_slug": "rules", "section": "BR-4", "base_revision_number": 1, "reason": "New policy", "content_markdown": "Updated"}).Want(201).JSON(&p)
	scope := map[string]any{"kind": "bound_issues", "issue_ids": []string{first}, "required_issue_ids": []string{first}}
	var preview, receipt struct{ Approvals []approvalReceipt }
	a.preview(map[string]any{"page_slug": "rules", "proposal_id": p.ID, "activation_rule": "on_bound_issues_done", "applies_to_scope": scope}).Want(200).JSON(&preview)
	if len(preview.Approvals) != 1 || preview.Approvals[0].Progress.Missing != 1 || dbfx.Count(t, "SELECT count(*) FROM project_baseline_clause_version WHERE project_id=$1 AND version_state='approved_pending'", a.project) != 0 {
		t.Fatal(preview)
	}
	a.call("session", "POST", "/proposals/"+p.ID+"/decide", map[string]any{"decision": "approved_pending", "activation_rule": "on_bound_issues_done", "applies_to_scope": scope}).Want(200).JSON(&receipt)
	if len(receipt.Approvals) != 1 || receipt.Approvals[0].Progress.Missing != 1 || receipt.Approvals[0].ID == "" {
		t.Fatal(receipt)
	}
	read := func(user string) clauseView {
		t.Helper()
		var rows []clauseView
		testutil.Call(t, testHandler.baselineClauses, a.request(user, "GET", "/baseline/clauses?page=rules", nil, nil)).Want(200).JSON(&rows)
		return rows[0]
	}
	row := read("session")
	if preview.Approvals[0].Clause != row.ID.String() || receipt.Approvals[0].Clause != row.ID.String() {
		t.Fatal(preview, receipt)
	}
	v := row.Pending
	if !row.CanDecide || v == nil || v.RevisionNumber != 2 || row.Effective.RevisionNumber != 1 ||
		v.ActivationRule.String != "on_bound_issues_done" || len(v.IssueIdentifiers) != 1 || v.Scope.IssueIDs[0].String() != first {
		t.Fatalf("unexpected approval: %+v", row)
	}
	env := issueBaselineTestEnv{f: a.baselineWikiFixture, clause: row.ID.String(), basis: row.Effective.ID.String(), target: v.ID.String()}
	dbfx.Cleanup(t, "DELETE FROM issue_baseline_clause_binding WHERE target_project_id=$1", a.project)
	env.change(outside)
	env.complete(env.basis, outside)
	if got := read("member"); got.CanDecide || got.Pending.Progress == nil || got.Pending.Progress.Changes != 0 {
		t.Fatalf("outside issue counted or permission leaked: %+v", got)
	}
	env.change(first)
	if got := read("session").Pending.Progress; got == nil || got.Changes != 1 || got.Done != 0 {
		t.Fatalf("wrong progress: %+v", got)
	}
	env.complete(env.target, first)
	if got := read("member"); got.Pending != nil || got.Effective.ID != v.ID || got.Effective.IssueIdentifiers[0] != v.IssueIdentifiers[0] {
		t.Fatalf("approval missing after activation: %+v", got)
	}
}

func TestWikiProposalStaleBase(t *testing.T) {
	a := newWikiAgentFixture(t)
	a.start()
	var p struct{ ID string }
	a.call("agent", "POST", "/proposals", map[string]any{"edit_kind": "contract_change", "page_slug": "rules", "section": "BR-4", "base_revision_number": 1, "reason": "Old policy", "content_markdown": "Stale"}).Want(201).JSON(&p)
	a.fullWrite("session", "rules", 1, "## [BR-4] Delivery\nNew rule")
	path := "/proposals/" + p.ID + "/decide"
	for _, decision := range []string{"effective", "approved_pending"} {
		baselineWikiConflict(t, a.call("session", "POST", path, map[string]any{"decision": decision}), 2)
	}
	a.call("session", "POST", path, map[string]any{"decision": "rejected"}).Want(200)
}

func (f baselineWikiFixture) disable() {
	f.t.Helper()
	testutil.Call(f.t, testHandler.LabrastroPatchEngineering, f.request("session", "PATCH", "/engineering", map[string]any{"enabled": false}, nil)).Want(200)
}

func TestEngineeringStopsWikiTurns(t *testing.T) {
	a, other := refundConversation(t), newWikiAgentFixture(t)
	input := a.say("Grant and revoke decision rights")
	a.runInput(input)
	a.permission(input, 0, true, true).Want(200)
	a.call("session", "POST", "/permissions", map[string]any{"binding_epoch": 1, "base_revision": 1, "can_decide": false, "can_execute": false}).Want(200)
	failed := a.say("Retry later")
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='failed',failure_reason='runtime_offline',max_attempts=3 WHERE id=$1", failed)
	parent, err := testHandler.Queries.GetAgentTask(t.Context(), parseUUID(failed))
	if err != nil {
		t.Fatal(err)
	}
	noRetry := func() {
		if child, err := testHandler.TaskService.MaybeRetryFailedTask(t.Context(), parent); err != nil || child != nil {
			t.Fatal(child, err)
		}
	}
	pending := a.say("Pending question")
	queued := other.ask("session")
	a.disable()
	a.disable()
	if dbfx.Count(t, "SELECT count(*) FROM agent_task_queue WHERE chat_session_id=$1 AND status='cancelled'", a.session) != 2 ||
		dbfx.Count(t, "SELECT count(*) FROM agent_task_queue WHERE id=$1 AND status='queued'", queued) != 1 {
		t.Fatal("expected only the disabled project's running and queued turns to stop")
	}
	noRetry()
	var disabled struct {
		CanManage bool `json:"can_manage"`
	}
	a.call("session", "GET", "", nil).Want(200).JSON(&disabled)
	if disabled.CanManage {
		t.Fatal("disabled project allows management")
	}
	wantBaselineWikiCode(t, a.call("session", "POST", "/sessions", nil), 409, "engineering_disabled")
	a.enable()
	body := map[string]any{"edit_kind": "contract_change", "page_slug": "rules", "section": "RF-1", "base_revision_number": 1, "reason": "New policy", "content_markdown": "Updated"}
	a.call("agent", "POST", "/proposals", body).Want(401)
	noRetry()
	grant := a.say("Check the new policy")
	a.runInput(grant)
	var current struct{ Permissions wikiPermissions }
	a.call("agent", "GET", "", nil).Want(200).JSON(&current)
	if current.Permissions.Revision != 2 || current.Permissions.Decide || current.Permissions.Execute {
		t.Fatal(current)
	}
	a.permission(grant, 2, true, false).Want(200)
	a.finish(grant)
	a.runInput(a.say("Propose changes"))
	proposal := a.proposeRefund()
	a.rejectInstruction(proposal, pending)
	a.rejectInstruction(proposal, failed)
}
