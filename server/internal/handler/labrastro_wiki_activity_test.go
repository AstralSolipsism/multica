package handler

import (
	"slices"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestWikiCheckActivity(t *testing.T) {
	a := newWikiAgentFixture(t)
	dbfx.Exec(t, "UPDATE agent SET visibility='workspace',permission_mode='public_to' WHERE id=$1", a.agent)
	dbfx.Insert(t, "agent_invocation_target", testutil.Cols{"agent_id": a.agent, "target_type": "workspace", "target_id": testWorkspaceID})
	history := func() []AgentTaskResponse {
		t.Helper()
		var tasks []AgentTaskResponse
		req := withURLParam(newRequestAs(a.memberUser, "GET", "/api/agents/"+a.agent+"/tasks", nil), "id", a.agent)
		testutil.Call(t, testHandler.ListAgentTasks, req).Want(200).JSON(&tasks)
		return tasks
	}
	assertCheck := func(tasks []AgentTaskResponse, want string) {
		t.Helper()
		var ids []string
		for _, task := range tasks {
			if task.AgentID != a.agent || task.WikiCheck == nil {
				continue
			}
			check := task.WikiCheck
			if check.ProjectID != a.project || check.Title != "Baseline wiki" || !slices.Equal(check.Reasons, []string{"revision", "link"}) ||
				task.Attribution != nil || task.Error != nil || task.Result != nil || task.TriggerSummary != nil {
				t.Fatalf("unexpected activity: %+v", task)
			}
			ids = append(ids, task.ID)
		}
		if strings.Join(ids, ",") != want {
			t.Fatalf("visible Wiki checks = %v, want %s", ids, want)
		}
	}
	session := dbfx.ChatSession(t, a.agent)
	dbfx.Task(t, a.agent, testutil.Cols{"chat_session_id": session, "runtime_id": testRuntimeID, "status": "completed"})
	private := a.ask("member")
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed',completed_at=now() WHERE id=$1", private)
	if a.scan() != "" {
		t.Fatal("empty scan started a run")
	}
	assertCheck(history(), "")
	if strings.Contains(a.call("member", "GET", "?check_input="+private, nil).Want(200).Text(), private) {
		t.Fatal("a private question resolved as a check")
	}

	a.fullWrite("session", "rules", 1, "## [BR-4] Delivery\nUpdated [[unknown]]\n### [BR-5] Child\nKeep")
	id := a.scan()
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='running',started_at=now() WHERE id=$1", id)
	var snapshot []AgentTaskResponse
	testutil.Call(t, testHandler.ListWorkspaceAgentTaskSnapshot, newRequestAs(a.memberUser, "GET", "/api/agent-task-snapshot", nil)).Want(200).JSON(&snapshot)
	assertCheck(snapshot, id)
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='failed',completed_at=now(),error='private diagnostic' WHERE id=$1", id)
	assertCheck(history(), id)
	var retry string
	dbfx.QueryRow(t, `INSERT INTO agent_task_queue(agent_id, runtime_id, chat_session_id, chat_input_task_id, context, status, attempt, completed_at)
		SELECT agent_id, runtime_id, chat_session_id, chat_input_task_id, context, 'completed', 2, now()
		FROM agent_task_queue WHERE id=$1 RETURNING id`, id).Scan(&retry)
	dbfx.Insert(t, "chat_message", testutil.Cols{"chat_session_id": a.session, "task_id": retry, "role": "assistant", "content": "Check conclusion"})
	dbfx.Insert(t, "task_usage", testutil.Cols{"task_id": retry, "provider": "openai", "model": "example", "input_tokens": 120})
	tasks := history()
	assertCheck(tasks, retry)
	latest := tasks[0]
	if latest.ID != retry || latest.WikiCheck.InputID != id || len(latest.Usage) != 1 || latest.Usage[0].InputTokens != 120 {
		t.Fatal("missing original input or attempt usage")
	}
	// A full newer page of personal turns must not displace a direct link.
	dbfx.Exec(t, `INSERT INTO agent_task_queue(agent_id,runtime_id,chat_session_id,chat_input_task_id,context,status,originator_user_id,accountable_user_id)
		SELECT agent_id,runtime_id,chat_session_id,('ffffffff-ffff-ffff-ffff-' || lpad(n::text,12,'0'))::uuid,context,'completed',originator_user_id,accountable_user_id
		FROM agent_task_queue CROSS JOIN generate_series(1,40) n WHERE id=$1`, private)
	if strings.Contains(a.call("member", "GET", "", nil).Want(200).Text(), "Check conclusion") {
		t.Fatal("expected the check outside the latest page")
	}
	path := "?check_input=" + id
	result := a.call("member", "GET", path, nil).Want(200).Text()
	for _, ref := range []string{retry, "Check conclusion", "rules#BR-4@v2"} {
		if !strings.Contains(result, ref) || strings.Contains(result, private) {
			t.Fatal(result)
		}
	}

	dbfx.Exec(t, "UPDATE project SET visibility='private' WHERE id=$1", a.project)
	addProjectMemberRow(t, a.project, testUserID)
	assertCheck(history(), "")
	a.call("member", "GET", path, nil).Want(404)
	addProjectMemberRow(t, a.project, a.memberUser)
	assertCheck(history(), retry)
	removeProjectMemberRow(t, a.project, a.memberUser)
	assertCheck(history(), "")
	a.call("member", "GET", path, nil).Want(404)
	addProjectMemberRow(t, a.project, a.memberUser)
	a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": nil}).Want(200)
	assertCheck(history(), "")
	if strings.Contains(a.call("session", "GET", path, nil).Want(200).Text(), "Check conclusion") {
		t.Fatal("old binding still readable")
	}
}
