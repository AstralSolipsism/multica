package handler

import (
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func newWikiSettingsProject(t *testing.T) *wikiAgentFixture {
	t.Helper()
	f := newBaselineWikiFixture(t)
	f.enable()
	router := chi.NewRouter()
	testHandler.RegisterLabrastroWikiAgentRoutes(router)
	dbfx.Cleanup(t, "DELETE FROM project_wiki_agent_config WHERE project_id=$1", f.project)
	dbfx.Cleanup(t, "DELETE FROM chat_session WHERE project_id=$1", f.project)
	dbfx.Cleanup(t, "DELETE FROM activity_log WHERE workspace_id=$1 AND details->>'project_id'=$2", testWorkspaceID, f.project)
	return &wikiAgentFixture{baselineWikiFixture: f, route: router}
}

func TestWikiSettingsConversation(t *testing.T) {
	for _, entry := range []string{"private", "lead", "member-lead"} {
		t.Run(entry, func(t *testing.T) {
			a := newWikiSettingsProject(t)
			h, _ := newWorkbenchHandler(t, true)
			executor, runtime, daemon := createRuntimeGuardAgent(t, t.Context())
			session := dbfx.ChatSession(t, executor, testutil.Cols{"explicitly_created_at": testutil.Raw("now()")})
			if entry != "private" {
				dbfx.Exec(t, "UPDATE chat_session SET project_id=$1,is_project_main=true WHERE id=$2", a.project, session)
				if entry == "lead" {
					dbfx.Exec(t, "UPDATE project SET lead_agent_id=$1,chat_session_id=$2 WHERE id=$3", executor, session, a.project)
				} else {
					dbfx.InsertNoID(t, "project_member_chat", testutil.Cols{"workspace_id": testWorkspaceID, "project_id": a.project, "user_id": testUserID, "chat_session_id": session, "lead_agent_id": executor}, "project_id=$1", a.project)
				}
			}
			dbfx.Cleanup(t, testutil.DeleteTasksWhere("chat_session_id=$1"), session)
			dbfx.Cleanup(t, "DELETE FROM chat_message WHERE chat_session_id=$1", session)
			var first string
			change := func(text string, patch map[string]any, epoch int) map[string]any {
				t.Helper()
				sent := sendChatGuidance(t, session, map[string]any{"content": text})
				var claim struct{ Task AgentTaskResponse }
				claimForRuntimeExpecting(t, h, runtime, daemon, 200).JSON(&claim)
				if claim.Task.ID != sent.TaskID || !strings.Contains(claim.Task.ChatMessage, text) {
					t.Fatal("instruction missing from claim")
				}
				a.token = claim.Task.AuthToken
				start := withURLParam(newOwnerDaemonRequest("POST", "/start", map[string]any{}), "taskId", sent.TaskID)
				testutil.Call(t, h.StartTask, start).Want(200)
				before := a.call("agent", "GET", "", nil).Want(200).Map()
				if before["current_input_id"] != sent.MessageID || before["can_manage"] != true || before["binding_epoch"] != float64(epoch) {
					t.Fatal(before)
				}
				patch["decision_input_id"] = sent.MessageID
				patch["binding_epoch"] = epoch
				got := a.call("agent", "PATCH", "", patch).Want(200).Map()
				if got["result"] != "applied" {
					t.Fatal(got)
				}
				if first == "" {
					first = sent.MessageID
					if replay := a.call("agent", "PATCH", "", patch).Want(200).Map(); replay["result"] != "replayed" {
						t.Fatal(replay)
					}
				}
				evidence := a.call("agent", "GET", "?decision_input_id="+sent.MessageID, nil).Want(200)
				if strings.Contains(evidence.Text(), text) {
					t.Fatal("receipt duplicated private message")
				}
				receipt := evidence.Map()
				if receipt["task_id"] != sent.TaskID || receipt["wiki_agent_id"] != got["wiki_agent_id"] || receipt["source_session_id"] != session {
					t.Fatal(receipt)
				}
				read := a.call("session", "GET", "", nil).Want(200).Map()
				if read["wiki_agent_id"] != got["wiki_agent_id"] || read["binding_epoch"] != got["binding_epoch"] || read["checkin_enabled"] != got["checkin_enabled"] {
					t.Fatal(read)
				}
				dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed',completed_at=now() WHERE id=$1", sent.TaskID)
				return read
			}
			bound := change("Assign the Wiki maintainer without starting checks.", map[string]any{"wiki_agent_id": a.agent}, 0)
			rights := bound["permissions"].(map[string]any)
			if bound["wiki_agent_id"] != a.agent || bound["checkin_enabled"] != false || rights["can_decide"] != false || rights["can_execute"] != false || dbfx.Count(t, "SELECT count(*) FROM agent_task_queue WHERE chat_session_id=$1", bound["chat_session_id"]) != 0 {
				t.Fatal(bound)
			}
			if change("Check hourly.", map[string]any{"checkin_enabled": true, "checkin_interval_seconds": 3600}, 1)["checkin_enabled"] != true {
				t.Fatal("check-in disabled")
			}
			scoped := change("Sync only the delivery rule.", map[string]any{"fact_sync_scope": []string{"rules#BR-4"}}, 1)
			if scoped["checkin_enabled"] != true || scoped["checkin_interval_seconds"] != 3600.0 || len(scoped["fact_sync_scope"].([]any)) != 1 {
				t.Fatal(scoped)
			}
			next := dbfx.Agent(t, "Replacement "+uuid.NewString(), testRuntimeID)
			swapped := change("Switch to the replacement.", map[string]any{"wiki_agent_id": next}, 1)
			if swapped["wiki_agent_id"] != next || swapped["checkin_enabled"] != false || len(swapped["fact_sync_scope"].([]any)) != 0 {
				t.Fatal(swapped)
			}
			if cleared := change("Remove the maintainer.", map[string]any{"wiki_agent_id": nil}, 2); cleared["wiki_agent_id"] != nil || cleared["binding_epoch"] != 3.0 {
				t.Fatal(cleared)
			}
			original := a.call("session", "GET", "?decision_input_id="+first, nil).Want(200).Map()
			if original["member_id"] != testUserID || original["agent_id"] != executor || original["wiki_agent_id"] != a.agent || original["binding_epoch"] != 1.0 || original["decision_input_id"] != first {
				t.Fatal(original)
			}
			a.call("member", "GET", "?decision_input_id="+first, nil).Want(404)
			other := dbfx.ChatSession(t, executor)
			dbfx.Cleanup(t, testutil.DeleteTasksWhere("chat_session_id=$1"), other)
			dbfx.Cleanup(t, "DELETE FROM chat_message WHERE chat_session_id=$1", other)
			task := sendDirectChat(t, t.Context(), executor, other, "Review the settings.")
			markTaskRunning(t, t.Context(), task)
			a.token = inboxTaskCredential(t, task, executor, testWorkspaceID, testUserID)
			a.call("agent", "GET", "?decision_input_id="+first, nil).Want(404)
		})
	}
}

func TestWikiSettingsOnlyUnbound(t *testing.T) {
	// The runtime belongs to a workspace owner. Only the speaker's projects
	// qualify, including when changing the speaker's role during the same run.
	a, b, c := newWikiSettingsProject(t), newWikiSettingsProject(t), newWikiSettingsProject(t)
	speaker := a.adminUser
	executor := createHandlerTestAgent(t, "Chat "+uuid.NewString(), nil)
	target := dbfx.Agent(t, "Maintainer "+uuid.NewString(), testRuntimeID, testutil.Cols{"owner_id": speaker})
	session := dbfx.ChatSession(t, executor, testutil.Cols{"creator_id": speaker, "explicitly_created_at": testutil.Raw("now()")})
	dbfx.Cleanup(t, testutil.DeleteTasksWhere("chat_session_id=$1"), session)
	dbfx.Cleanup(t, "DELETE FROM chat_message WHERE chat_session_id=$1", session)
	var sent SendChatMessageResponse
	req := withURLParam(withMemberEvalCtx(t, newRequestAs(speaker, "POST", "/messages", map[string]any{"content": "Only fill vacancies. Keep existing maintainers."}), speaker), "sessionId", session)
	testutil.Call(t, testHandler.SendChatMessage, req).Want(201).JSON(&sent)
	markTaskRunning(t, t.Context(), sent.TaskID)
	a.token = inboxTaskCredential(t, sent.TaskID, executor, testWorkspaceID, testUserID)
	b.token, c.token = a.token, a.token
	dbfx.Exec(t, "UPDATE project SET lead_id=$1,lead_type='member' WHERE id=$2", speaker, b.project)
	patch := map[string]any{"wiki_agent_id": target, "binding_epoch": 0, "decision_input_id": sent.MessageID, "if_unbound": true}
	if got := a.call("agent", "PATCH", "", patch).Want(200).Map(); got["result"] != "applied" || got["wiki_agent_id"] != target || dbfx.Count(t, "SELECT count(*) FROM chat_session WHERE id=$1 AND creator_id=$2", got["chat_session_id"], speaker) != 1 {
		t.Fatal(got)
	}
	if b.call("agent", "GET", "", nil).Want(200).Map()["can_manage"] != true {
		t.Fatal("lead cannot manage")
	}
	b.call("session", "PATCH", "", map[string]any{"wiki_agent_id": b.agent, "checkin_enabled": true}).Want(200)
	if got := b.call("agent", "PATCH", "", patch).Want(200).Map(); got["result"] != "skipped" || got["wiki_agent_id"] != b.agent || got["checkin_enabled"] != true {
		t.Fatal(got)
	}
	c.call("agent", "PATCH", "", patch).Want(403)
	dbfx.Exec(t, "UPDATE project SET lead_id=$1,lead_type='member' WHERE id=$2", speaker, c.project)
	if c.call("agent", "GET", "", nil).Want(200).Map()["can_manage"] != true {
		t.Fatal("missing management right")
	}
	dbfx.Exec(t, "UPDATE project SET lead_id=$1 WHERE id=$2", c.memberUser, c.project)
	c.call("agent", "PATCH", "", patch).Want(403)
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": a.agent}).Want(200)
	if got := a.call("agent", "PATCH", "", patch).Want(200).Map(); got["result"] != "replayed" || got["wiki_agent_id"] != a.agent || got["receipt"].(map[string]any)["wiki_agent_id"] != target {
		t.Fatal(got)
	}
	patch["binding_epoch"] = 2
	patch["if_unbound"] = false
	a.call("agent", "PATCH", "", patch).Want(409)
	if c.call("session", "GET", "", nil).Want(200).Map()["wiki_agent_id"] != nil {
		t.Fatal("unauthorized project changed")
	}
}

func TestWikiSettingsRequiresLiveInputAndBinding(t *testing.T) {
	a := newWikiSettingsProject(t)
	session := dbfx.ChatSession(t, a.agent, testutil.Cols{"explicitly_created_at": testutil.Raw("now()")})
	dbfx.Cleanup(t, testutil.DeleteTasksWhere("chat_session_id=$1"), session)
	dbfx.Cleanup(t, "DELETE FROM chat_message WHERE chat_session_id=$1", session)
	sent := sendChatGuidance(t, session, map[string]any{"content": "Assign the maintainer."})
	markTaskRunning(t, t.Context(), sent.TaskID)
	patch := map[string]any{"wiki_agent_id": a.agent, "decision_input_id": sent.MessageID, "binding_epoch": 0}
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='running',initiator_user_id=$1,originator_user_id=$1,accountable_user_id=$1 WHERE id=$2", testUserID, a.task)
	a.token = inboxTaskCredential(t, a.task, a.agent, testWorkspaceID, testUserID)
	a.call("agent", "PATCH", "", patch).Want(403)
	a.token = inboxTaskCredential(t, sent.TaskID, a.agent, testWorkspaceID, testUserID)
	a.call("agent", "PATCH", "", map[string]any{"wiki_agent_id": a.agent}).Want(403)
	a.call("agent", "PATCH", "", map[string]any{"wiki_agent_id": a.agent, "decision_input_id": sent.MessageID}).Want(422)
	dbfx.Exec(t, `UPDATE agent_task_queue SET context='{"chat_input_actor_type":"agent"}' WHERE id=$1`, sent.TaskID)
	a.call("agent", "PATCH", "", patch).Want(403)
	dbfx.Exec(t, `UPDATE agent_task_queue SET context='{"chat_input_actor_type":"member"}' WHERE id=$1`, sent.TaskID)
	replacement := dbfx.Agent(t, "Replacement "+uuid.NewString(), testRuntimeID)
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": replacement}).Want(200)
	a.call("agent", "PATCH", "", patch).Want(409)
	patch["binding_epoch"] = 1
	dbfx.Exec(t, "UPDATE chat_session SET is_project_main=true,project_id=$1 WHERE id=$2", a.project, session)
	dbfx.Exec(t, "UPDATE project SET lead_agent_id=$1,chat_session_id=$2 WHERE id=$3", replacement, session, a.project)
	a.call("agent", "PATCH", "", patch).Want(403)
	dbfx.Exec(t, "UPDATE project SET lead_agent_id=$1 WHERE id=$2", a.agent, a.project)
	if a.call("agent", "GET", "", nil).Want(200).Map()["can_manage"] != true {
		t.Fatal("current Lead was denied")
	}
	sendChatGuidance(t, session, map[string]any{"content": "Cancel that."})
	a.call("agent", "PATCH", "", patch).Want(403)
	if got := a.call("session", "GET", "", nil).Want(200).Map(); got["wiki_agent_id"] != replacement {
		t.Fatal(got)
	}
	a.disable()
	wantBaselineWikiCode(t, a.call("agent", "PATCH", "", patch), 409, "engineering_disabled")
}
