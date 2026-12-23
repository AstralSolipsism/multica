package handler

// HTTP contract tests for the OL-27 personal/team notification-source
// surface (/api/message-routes, /api/message-approved-targets,
// /api/message-event-catalog). The cross-identity matrix of the acting-
// member seam is covered in autopilot_acting_member_test.go; these tests
// pin the SCOPE rules this surface layers on top: self-only inbox
// configuration, admin-only team configuration and approvals, and the
// revision guard.

import (
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"

	messagedelivery "github.com/multica-ai/multica/server/internal/messagedelivery"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

var srcOnce sync.Once

func requireSourceService(t *testing.T) *messagedelivery.Service {
	t.Helper()
	return requireDeliveryService(t)
}

// srcHTTPFixture is one active installation for the source HTTP tests.
type srcHTTPFixture struct {
	installID string
}

func newSourceHTTPFixture(t *testing.T, label string) srcHTTPFixture {
	t.Helper()
	requireSourceService(t)
	agentID := createWebhookTestAgent(t, "MD source agent "+label)
	installID := dbfx.Insert(t, "channel_installation", testutil.Cols{
		"workspace_id":      testWorkspaceID,
		"agent_id":          agentID,
		"channel_type":      "feishu",
		"config":            testutil.Raw(fmt.Sprintf(`'{"app_id":"cli_src_h_%s_%s"}'::jsonb`, mdFxFamily, label)),
		"status":            "active",
		"installer_user_id": testUserID,
	})
	dbfx.Cleanup(t, `DELETE FROM labrastro_message_route WHERE installation_id=$1`, installID)
	dbfx.Cleanup(t, `DELETE FROM labrastro_message_approved_target WHERE installation_id=$1`, installID)
	dbfx.Cleanup(t, `DELETE FROM labrastro_message_delivery WHERE installation_id=$1`, installID)
	dbfx.Cleanup(t, `DELETE FROM labrastro_message_receipt WHERE installation_id=$1`, installID)
	return srcHTTPFixture{installID: installID}
}

func TestMessageSourceRoutes_ProjectApprovalFiltersAndVisibility(t *testing.T) {
	for _, scope := range []string{"activity", "comment"} {
		t.Run(scope, func(t *testing.T) {
			fx := newSourceHTTPFixture(t, "project-filter-"+scope)
			project := dbfx.Project(t, "source HTTP consent range")
			payload := map[string]any{
				"source_kind": scope, "project_id": project, "installation_id": fx.installID,
				"target_type": "group", "target_chat_id": "oc_http_scoped_" + scope,
			}
			var approval struct {
				Target db.LabrastroMessageApprovedTarget `json:"approved_target"`
			}
			testutil.Call(t, testHandler.ApproveMessageSourceTarget,
				newRequest("POST", "/api/message-approved-targets", payload)).Want(http.StatusCreated).JSON(&approval)
			if approval.Target.ProjectID != parseUUID(project) {
				t.Fatalf("approval did not retain project_id: %+v", approval.Target)
			}
			event := "status_changed"
			if scope == "comment" {
				event = "comment"
			}
			payload["event_types"] = []string{event, event}
			var created sourceRouteResponse
			testutil.Call(t, testHandler.CreateMessageSourceRoute,
				newRequest("POST", "/api/message-routes", payload)).Want(http.StatusCreated).JSON(&created)
			if len(created.Route.EventTypes) != 1 || created.Route.EventTypes[0] != event {
				t.Fatalf("event filter not normalized: %v", created.Route.EventTypes)
			}
			payload["event_types"] = []string{"new_comment"}
			testutil.Call(t, testHandler.CreateMessageSourceRoute,
				newRequest("POST", "/api/message-routes", payload)).Want(http.StatusBadRequest)
			var send struct {
				Delivery db.LabrastroMessageDelivery `json:"delivery"`
			}
			req := withURLParams(newRequest("POST", "/api/message-routes/"+created.Route.ID+"/test-send", nil), "routeId", created.Route.ID)
			testutil.Call(t, testHandler.TestMessageSourceRoute, req).Want(http.StatusOK).JSON(&send)
			if send.Delivery.Status != "sent" || send.Delivery.SourceScope.String != scope || send.Delivery.SourceProjectID != parseUUID(project) {
				t.Fatalf("project-scoped test send did not use source consent: %+v", send.Delivery)
			}
			dbfx.Exec(t, "UPDATE project SET visibility='private' WHERE id=$1", project)
			for _, visible := range []bool{false, true} {
				if visible {
					dbfx.InsertNoID(t, "project_member", testutil.Cols{"workspace_id": testWorkspaceID, "project_id": project, "user_id": testUserID}, "project_id=$1 AND user_id=$2", project, testUserID)
				}
				var listed struct {
					Routes []db.LabrastroMessageRoute `json:"routes"`
				}
				testutil.Call(t, testHandler.ListMessageSourceRoutes,
					newRequest("GET", "/api/message-routes?source_kind="+scope, nil)).Want(http.StatusOK).JSON(&listed)
				found := false
				for _, route := range listed.Routes {
					found = found || route.ID == parseUUID(created.Route.ID)
				}
				if found != visible {
					t.Fatalf("private route visible=%v for project member=%v", found, visible)
				}
			}
			plain := plainMember(t, "source-list-"+scope)
			testutil.Call(t, testHandler.ListMessageSourceRoutes,
				newRequestAs(plain, "GET", "/api/message-routes?source_kind="+scope, nil)).Want(http.StatusForbidden)
			var list struct {
				Routes []db.LabrastroMessageRoute `json:"routes"`
			}
			testutil.Call(t, testHandler.ListMessageSourceRoutes,
				newRequestAs(plain, "GET", "/api/message-routes", nil)).Want(http.StatusOK).JSON(&list)
			for _, route := range list.Routes {
				if route.SourceKind != "inbox" || route.TargetUserID != parseUUID(plain) {
					t.Fatalf("mixed list exposed unauthorized config: %+v", route)
				}
			}
		})
	}
}

func TestMessageSourceRoutes_ProjectDeleteUsesFrozenScope(t *testing.T) {
	fx := newSourceHTTPFixture(t, "delete-project")
	project := dbfx.Project(t, "notification delete contract")
	input := map[string]any{
		"source_kind": "activity", "project_id": project, "installation_id": fx.installID,
		"target_type": "group", "target_chat_id": "oc_http_project_delete",
	}
	testutil.Call(t, testHandler.ApproveMessageSourceTarget,
		newRequest("POST", "/api/message-approved-targets", input)).Want(http.StatusCreated)
	var created sourceRouteResponse
	testutil.Call(t, testHandler.CreateMessageSourceRoute,
		newRequest("POST", "/api/message-routes", input)).Want(http.StatusCreated).JSON(&created)
	deliveryID := dbfx.Insert(t, "labrastro_message_delivery", testutil.Cols{
		"id": testutil.Raw("gen_random_uuid()"), "workspace_id": testWorkspaceID, "route_id": created.Route.ID,
		"source_ref_id": testutil.Raw("gen_random_uuid()"), "dedup_key": "frozen-project:" + created.Route.ID,
		"source_kind": "activity", "source_scope": "activity", "source_project_id": project,
		"status": "queued", "content_snapshot": testutil.Raw(`'{}'::jsonb`), "target_snapshot": testutil.Raw(`'{}'::jsonb`),
		"installation_id": fx.installID, "target_key": "group:oc_http_project_delete",
	})
	// Retarget the live route's range; deletion must still find the older
	// delivery and approval through their frozen project identity.
	delete(input, "project_id")
	testutil.Call(t, testHandler.ApproveMessageSourceTarget,
		newRequest("POST", "/api/message-approved-targets", input)).Want(http.StatusCreated)
	input["expected_revision"] = created.Route.Revision
	req := withURLParams(newRequest("PUT", "/api/message-routes/"+created.Route.ID, input), "routeId", created.Route.ID)
	testutil.Call(t, testHandler.UpdateMessageSourceRoute, req).Want(http.StatusOK)
	req = withURLParams(newRequest("DELETE", "/api/projects/"+project, nil), "id", project)
	testutil.Call(t, testHandler.DeleteProject, req).Want(http.StatusNoContent)
	if n := dbfx.Count(t, `SELECT count(*) FROM labrastro_message_delivery WHERE id=$1 AND status='cancelled'`, deliveryID); n != 1 {
		t.Fatal("project deletion left the frozen delivery queued")
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM labrastro_message_approved_target WHERE installation_id=$1 AND project_id=$2 AND revoked_at IS NULL`, fx.installID, project); n != 0 {
		t.Fatal("project deletion left active project consent")
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM labrastro_message_route WHERE id=$1 AND enabled`, created.Route.ID); n != 1 {
		t.Fatal("project deletion stopped the newly authorized workspace route")
	}
}

func TestMessageSourceRoutes_MemberRemovalCancelsDiagnosticRetry(t *testing.T) {
	fx := newSourceHTTPFixture(t, "remove-member")
	user := plainMember(t, "source-diagnostic-recipient")
	dbfx.Insert(t, "channel_user_binding", testutil.Cols{
		"workspace_id": testWorkspaceID, "multica_user_id": user, "installation_id": fx.installID,
		"channel_type": "feishu", "channel_user_id": "ou_source_diagnostic",
	})
	var created sourceRouteResponse
	testutil.Call(t, testHandler.CreateMessageSourceRoute, newRequestAs(user, "POST", "/api/message-routes", map[string]any{
		"source_kind": "inbox", "installation_id": fx.installID, "target_type": "member",
	})).Want(http.StatusCreated).JSON(&created)
	deliveryID := dbfx.Insert(t, "labrastro_message_delivery", testutil.Cols{
		"id": testutil.Raw("gen_random_uuid()"), "workspace_id": testWorkspaceID, "route_id": created.Route.ID,
		"dedup_key": "diagnostic-retry:" + created.Route.ID, "requested_by": user,
		"source_kind": "test_send", "source_scope": "inbox", "status": "queued",
		"content_snapshot": testutil.Raw(`'{}'::jsonb`), "target_snapshot": testutil.Raw(`'{}'::jsonb`),
		"installation_id": fx.installID, "target_key": "member:" + user,
	})
	var memberID string
	dbfx.QueryRow(t, `SELECT id FROM member WHERE workspace_id=$1 AND user_id=$2`, testWorkspaceID, user).Scan(&memberID)
	req := withURLParams(newRequest("DELETE", "/api/workspaces/"+testWorkspaceID+"/members/"+memberID, nil), "id", testWorkspaceID, "memberId", memberID)
	testutil.Call(t, testHandler.DeleteMember, req).Want(http.StatusNoContent)
	if n := dbfx.Count(t, `SELECT count(*) FROM labrastro_message_delivery WHERE id=$1 AND status='cancelled'`, deliveryID); n != 1 {
		t.Fatal("member removal left a private diagnostic retry queued")
	}
}

// A personal route stays visible to its owner; a record of it does not once
// the issue it quotes is hidden from them. Retry answers like the detail and
// leaves the record alone, then works again once the owner sees the issue.
func TestMessageSourceRoutes_RetryFollowsSourceSight(t *testing.T) {
	fx := newSourceHTTPFixture(t, "retry-source-sight")
	user := plainMember(t, "source-retry-recipient")
	dbfx.Insert(t, "channel_user_binding", testutil.Cols{
		"workspace_id": testWorkspaceID, "multica_user_id": user, "installation_id": fx.installID,
		"channel_type": "feishu", "channel_user_id": "ou_source_retry",
	})
	var created sourceRouteResponse
	testutil.Call(t, testHandler.CreateMessageSourceRoute, newRequestAs(user, "POST", "/api/message-routes", map[string]any{
		"source_kind": "inbox", "installation_id": fx.installID, "target_type": "member",
	})).Want(http.StatusCreated).JSON(&created)
	project := dbfx.Project(t, "hidden retry source")
	dbfx.Exec(t, "UPDATE project SET visibility='private' WHERE id=$1", project)
	issue := dbfx.Issue(t, "private retry source")
	records := map[string]string{}
	for _, status := range []string{"failed", "uncertain"} {
		records[status] = dbfx.Insert(t, "labrastro_message_delivery", testutil.Cols{
			"id": testutil.Raw("gen_random_uuid()"), "workspace_id": testWorkspaceID, "route_id": created.Route.ID,
			"dedup_key": "retry-sight:" + status, "source_ref_id": testutil.Raw("gen_random_uuid()"),
			"source_kind": "inbox", "source_scope": "inbox", "status": status,
			"source_ref":       testutil.Raw(fmt.Sprintf(`'{"issue_id":"%s"}'::jsonb`, issue)),
			"content_snapshot": `{"body":"private retry snapshot"}`, "target_snapshot": "{}",
			"installation_id": fx.installID, "target_key": created.Route.TargetKey,
		})
	}
	retry := func(record string) *testutil.Response {
		t.Helper()
		return testutil.Call(t, testHandler.RetryMessageRouteDelivery, withURLParams(
			newRequestAs(user, "POST", "/api/message-routes/"+created.Route.ID+"/message-deliveries/"+record+"/retry", nil),
			"routeId", created.Route.ID, "deliveryId", record))
	}
	// The route stays the owner's; only the issue it quotes leaves their sight.
	dbfx.Exec(t, "UPDATE issue SET project_id=$1 WHERE id=$2", project, issue)
	for status, record := range records {
		res := retry(record)
		if res.Code != http.StatusNotFound || strings.Contains(res.Body.String(), "private retry snapshot") {
			t.Fatalf("%s retry on a hidden source: %d %s", status, res.Code, res.Body.String())
		}
		if n := dbfx.Count(t, "SELECT count(*) FROM labrastro_message_delivery WHERE id=$1 AND status=$2", record, status); n != 1 {
			t.Fatalf("%s retry on a hidden source re-queued the record", status)
		}
	}
	dbfx.Exec(t, "INSERT INTO project_member (workspace_id,project_id,user_id) VALUES ($1,$2,$3)", testWorkspaceID, project, user)
	for status, record := range records {
		retry(record).Want(http.StatusOK)
		if n := dbfx.Count(t, "SELECT count(*) FROM labrastro_message_delivery WHERE id=$1 AND status=$2", record, status); n != 0 {
			t.Fatalf("%s retry by a member who sees the issue left the record alone", status)
		}
	}
}

// An agent run is bounded by its originator and the agent's owner together. A
// run a project member starts for an agent an outsider owns reads no record
// quoting the private project — neither the member's own personal record nor
// one of a team rule since retargeted to the whole workspace — and retries
// none, until the owner sees the project too.
func TestMessageSourceRoutes_AgentRunBoundByAgentOwner(t *testing.T) {
	fx := newSourceHTTPFixture(t, "agent-run-bound")
	insider := plainMember(t, "source-run-originator")
	owner := plainMember(t, "source-run-agent-owner")
	dbfx.Exec(t, "UPDATE member SET role='admin' WHERE workspace_id=$1 AND user_id=$2", testWorkspaceID, insider)
	project := dbfx.Project(t, "private agent-run source")
	dbfx.Exec(t, "UPDATE project SET visibility='private' WHERE id=$1", project)
	dbfx.Exec(t, "INSERT INTO project_member (workspace_id,project_id,user_id) VALUES ($1,$2,$3)", testWorkspaceID, project, insider)
	issue := dbfx.Issue(t, "private agent-run source", testutil.Cols{"project_id": project})
	dbfx.Insert(t, "channel_user_binding", testutil.Cols{
		"workspace_id": testWorkspaceID, "multica_user_id": insider, "installation_id": fx.installID,
		"channel_type": "feishu", "channel_user_id": "ou_source_agent",
	})
	var personal sourceRouteResponse
	testutil.Call(t, testHandler.CreateMessageSourceRoute, newRequestAs(insider, "POST", "/api/message-routes", map[string]any{
		"source_kind": "inbox", "installation_id": fx.installID, "target_type": "member",
	})).Want(http.StatusCreated).JSON(&personal)
	// A team rule whose records were decided in the private project, since
	// retargeted to the whole workspace.
	team := dbfx.Insert(t, "labrastro_message_route", testutil.Cols{
		"id":           testutil.Raw("gen_random_uuid()"),
		"workspace_id": testWorkspaceID, "installation_id": fx.installID, "source_kind": "comment",
		"target_type": "group", "target_chat_id": "oc_source_agent", "target_key": "group:oc_source_agent",
		"created_by": insider, "updated_by": insider,
	})
	ref := testutil.Raw(fmt.Sprintf(`'{"issue_id":"%s"}'::jsonb`, issue))
	records := map[string]string{
		personal.Route.ID: dbfx.Insert(t, "labrastro_message_delivery", testutil.Cols{
			"id": testutil.Raw("gen_random_uuid()"), "workspace_id": testWorkspaceID, "route_id": personal.Route.ID,
			"dedup_key": "agent-run-personal", "source_ref_id": testutil.Raw("gen_random_uuid()"),
			"source_kind": "inbox", "source_scope": "inbox", "status": "failed", "source_ref": ref,
			"content_snapshot": `{"body":"private agent-run snapshot"}`, "target_snapshot": "{}",
			"installation_id": fx.installID, "target_key": personal.Route.TargetKey,
		}),
		team: dbfx.Insert(t, "labrastro_message_delivery", testutil.Cols{
			"id": testutil.Raw("gen_random_uuid()"), "workspace_id": testWorkspaceID, "route_id": team,
			"dedup_key": "agent-run-team", "source_kind": "comment", "source_scope": "comment", "status": "failed",
			"source_ref_id": testutil.Raw("gen_random_uuid()"), "source_project_id": project, "source_ref": ref,
			"content_snapshot": `{"body":"private agent-run snapshot"}`, "target_snapshot": "{}",
			"installation_id": fx.installID, "target_key": "group:oc_source_agent",
		}),
	}
	agentID := dbfx.Agent(t, "source-run-agent-"+project, handlerTestRuntimeID(t), testutil.Cols{"owner_id": owner})
	taskID := dbfx.Task(t, agentID, testutil.Cols{"originator_user_id": insider, "accountable_user_id": insider, "runtime_id": handlerTestRuntimeID(t)})
	call := func(handler http.HandlerFunc, run bool, method, route, record, suffix string) *testutil.Response {
		t.Helper()
		path := "/api/message-routes/" + route + "/message-deliveries/" + record + suffix
		var req *http.Request
		if run {
			req = taskTokenRequest(method, path, agentID, taskID)
		} else {
			req = newRequestAs(insider, method, path, nil)
		}
		req.Header.Set("X-User-ID", insider) // a run acts as its originator
		return testutil.Call(t, handler, withURLParams(req, "routeId", route, "deliveryId", record))
	}
	for route, record := range records {
		for _, entry := range []struct {
			handler http.HandlerFunc
			method  string
			suffix  string
		}{
			{testHandler.GetMessageRouteDelivery, http.MethodGet, ""},
			{testHandler.RetryMessageRouteDelivery, http.MethodPost, "/retry"},
		} {
			res := call(entry.handler, true, entry.method, route, record, entry.suffix)
			if res.Code != http.StatusNotFound || strings.Contains(res.Body.String(), "private agent-run snapshot") {
				t.Fatalf("run for an agent owned outside the project: %s%s = %d %s", entry.method, entry.suffix, res.Code, res.Body.String())
			}
		}
		if n := dbfx.Count(t, "SELECT count(*) FROM labrastro_message_delivery WHERE id=$1 AND status='failed'", record); n != 1 {
			t.Fatal("a refused run retry re-queued the record")
		}
	}
	// The originator alone sees the project, and so does the run once the
	// agent's owner does.
	call(testHandler.GetMessageRouteDelivery, false, http.MethodGet, team, records[team], "").Want(http.StatusOK)
	dbfx.Exec(t, "INSERT INTO project_member (workspace_id,project_id,user_id) VALUES ($1,$2,$3)", testWorkspaceID, project, owner)
	call(testHandler.GetMessageRouteDelivery, true, http.MethodGet, personal.Route.ID, records[personal.Route.ID], "").Want(http.StatusOK)
}

type sourceRouteResponse struct {
	Route struct {
		ID           string   `json:"id"`
		SourceKind   string   `json:"source_kind"`
		TargetType   string   `json:"target_type"`
		TargetUserID string   `json:"target_user_id"`
		TargetKey    string   `json:"target_key"`
		EventTypes   []string `json:"event_types"`
		Enabled      bool     `json:"enabled"`
		Revision     int32    `json:"revision"`
	} `json:"route"`
}

// TestMessageSourceRoutes_InboxCreateStampsActingMember: the server resolves
// the personal route's recipient — a caller-supplied target_user_id naming
// someone else is ignored, and only the recipient manages the route.
func TestMessageSourceRoutes_InboxCreateStampsActingMember(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	fx := newSourceHTTPFixture(t, "self")
	other := plainMember(t, "md-src-other")
	dbfx.Insert(t, "channel_user_binding", testutil.Cols{
		"workspace_id":    testWorkspaceID,
		"multica_user_id": testUserID,
		"installation_id": fx.installID,
		"channel_type":    "feishu",
		"channel_user_id": "ou_src_owner",
	})

	// The workspace owner creates a personal route "for" another member:
	// the recipient is stamped as the OWNER, never the caller-supplied id.
	req := withURLParams(newRequest("POST", "/api/message-routes", map[string]any{
		"source_kind":     "inbox",
		"installation_id": fx.installID,
		"target_type":     "member",
		"target_user_id":  other,
		"event_types":     []string{"status_changed"},
	}), "routeId", "")
	created := testutil.Call(t, testHandler.CreateMessageSourceRoute, req).Want(http.StatusCreated)
	var out sourceRouteResponse
	created.JSON(&out)
	if out.Route.TargetUserID != testUserID {
		t.Fatalf("recipient = %q, want the acting member %q", out.Route.TargetUserID, testUserID)
	}
	if out.Route.SourceKind != "inbox" || out.Route.TargetType != "member" {
		t.Fatalf("route scope = %s/%s", out.Route.SourceKind, out.Route.TargetType)
	}
	if len(out.Route.EventTypes) != 1 || out.Route.EventTypes[0] != "status_changed" {
		t.Fatalf("event filter = %v", out.Route.EventTypes)
	}

	// Another member (the user the caller tried to name) cannot manage
	// someone else's personal route: 403 route_not_self.
	del := withURLParams(newRequestAs(other, "DELETE", "/api/message-routes/"+out.Route.ID, nil), "routeId", out.Route.ID)
	code := testutil.Call(t, testHandler.DeleteMessageSourceRoute, del).Want(http.StatusForbidden)
	if !strings.Contains(code.Body.String(), "route_not_self") {
		t.Fatalf("cross-user delete body = %s", code.Body.String())
	}

	// The recipient manages their own route: 204.
	del = withURLParams(newRequest("DELETE", "/api/message-routes/"+out.Route.ID, nil), "routeId", out.Route.ID)
	testutil.Call(t, testHandler.DeleteMessageSourceRoute, del).Want(http.StatusNoContent)
}

// TestMessageSourceRoutes_TeamRequiresAdminAndApproval: a plain member gets
// 403 on team configuration and approvals; an admin approves the target and
// then creates the route — an automation's approval is not consulted.
func TestMessageSourceRoutes_TeamRequiresAdminAndApproval(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	fx := newSourceHTTPFixture(t, "team")
	member := plainMember(t, "md-src-plain")

	// Plain member: team route creation refused.
	req := newRequestAs(member, "POST", "/api/message-routes", map[string]any{
		"source_kind":     "activity",
		"installation_id": fx.installID,
		"target_type":     "group",
		"target_chat_id":  "oc_src_team",
	})
	code := testutil.Call(t, testHandler.CreateMessageSourceRoute, req).Want(http.StatusForbidden)
	if !strings.Contains(code.Body.String(), "message_target_admin_required") {
		t.Fatalf("plain member team create body = %s", code.Body.String())
	}

	// Plain member: approval endpoint refused by the same gate.
	req = newRequestAs(member, "POST", "/api/message-approved-targets", map[string]any{
		"source_kind":     "activity",
		"installation_id": fx.installID,
		"target_type":     "group",
		"target_chat_id":  "oc_src_team",
	})
	testutil.Call(t, testHandler.ApproveMessageSourceTarget, req).Want(http.StatusForbidden)

	// Admin approves the exact project range, then the route saves.
	projectID := dbfx.Project(t, "SRC http project")
	req = newRequest("POST", "/api/message-approved-targets", map[string]any{
		"source_kind":     "activity",
		"project_id":      projectID,
		"installation_id": fx.installID,
		"target_type":     "group",
		"target_chat_id":  "oc_src_team",
	})
	testutil.Call(t, testHandler.ApproveMessageSourceTarget, req).Want(http.StatusCreated)

	req = newRequest("POST", "/api/message-routes", map[string]any{
		"source_kind":     "activity",
		"installation_id": fx.installID,
		"target_type":     "group",
		"target_chat_id":  "oc_src_team",
		"project_id":      projectID,
	})
	created := testutil.Call(t, testHandler.CreateMessageSourceRoute, req).Want(http.StatusCreated)
	var out sourceRouteResponse
	created.JSON(&out)
	if out.Route.SourceKind != "activity" || !out.Route.Enabled {
		t.Fatalf("team route = %+v", out.Route)
	}

	// The route save itself is a duplicate → 409 (fresh body: the first
	// request's reader is drained).
	dupReq := newRequest("POST", "/api/message-routes", map[string]any{
		"source_kind":     "activity",
		"installation_id": fx.installID,
		"target_type":     "group",
		"target_chat_id":  "oc_src_team",
		"project_id":      projectID,
	})
	dup := testutil.Call(t, testHandler.CreateMessageSourceRoute, dupReq).Want(http.StatusConflict)
	if dup.Body == nil || !strings.Contains(dup.Body.String(), "route_already_exists") {
		t.Fatalf("duplicate create body = %s", dup.Body.String())
	}

	// A comment-scope approval does NOT cover an activity route to the same
	// chat (and vice versa): without a comment approval the save refuses.
	req = newRequest("POST", "/api/message-routes", map[string]any{
		"source_kind":     "comment",
		"installation_id": fx.installID,
		"target_type":     "group",
		"target_chat_id":  "oc_src_team",
	})
	code = testutil.Call(t, testHandler.CreateMessageSourceRoute, req).Want(http.StatusBadRequest)
	if !strings.Contains(code.Body.String(), "route_target_not_approved") {
		t.Fatalf("cross-scope approval body = %s", code.Body.String())
	}

	// Personal (inbox) scope never enters the team approval surface.
	req = newRequest("POST", "/api/message-approved-targets", map[string]any{
		"source_kind":     "inbox",
		"installation_id": fx.installID,
		"target_type":     "group",
		"target_chat_id":  "oc_src_team",
	})
	code = testutil.Call(t, testHandler.ApproveMessageSourceTarget, req).Want(http.StatusBadRequest)
	if !strings.Contains(code.Body.String(), "route_invalid") {
		t.Fatalf("inbox approval body = %s", code.Body.String())
	}
}

// TestMessageSourceRoutes_RevisionGuardAndEnable: the revision guard and the
// enable boundary behave like the automation surface.
func TestMessageSourceRoutes_RevisionGuardAndEnable(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	fx := newSourceHTTPFixture(t, "revision")
	dbfx.Insert(t, "channel_user_binding", testutil.Cols{
		"workspace_id":    testWorkspaceID,
		"multica_user_id": testUserID,
		"installation_id": fx.installID,
		"channel_type":    "feishu",
		"channel_user_id": "ou_src_revision",
	})

	req := newRequest("POST", "/api/message-routes", map[string]any{
		"source_kind":     "inbox",
		"installation_id": fx.installID,
		"target_type":     "member",
	})
	created := testutil.Call(t, testHandler.CreateMessageSourceRoute, req).Want(http.StatusCreated)
	var out sourceRouteResponse
	created.JSON(&out)

	// Stale revision → 409, never a silent overwrite.
	stale := withURLParams(newRequest("POST", "/api/message-routes/"+out.Route.ID+"/enable", map[string]any{
		"enabled":           false,
		"expected_revision": out.Route.Revision + 5,
	}), "routeId", out.Route.ID)
	code := testutil.Call(t, testHandler.SetMessageSourceRouteEnabled, stale).Want(http.StatusConflict)
	if !strings.Contains(code.Body.String(), "route_revision_conflict") {
		t.Fatalf("stale enable body = %s", code.Body.String())
	}

	// Current revision → disabled.
	ok := withURLParams(newRequest("POST", "/api/message-routes/"+out.Route.ID+"/enable", map[string]any{
		"enabled":           false,
		"expected_revision": out.Route.Revision,
	}), "routeId", out.Route.ID)
	testutil.Call(t, testHandler.SetMessageSourceRouteEnabled, ok).Want(http.StatusOK)

	// Run routes stay off this surface: 404 for the automation scope.
	agentID := createWebhookTestAgent(t, "SRC http agent")
	autopilotID := dbfx.Insert(t, "autopilot", testutil.Cols{
		"workspace_id":    testWorkspaceID,
		"title":           "SRC http autopilot",
		"assignee_id":     agentID,
		"status":          "active",
		"execution_mode":  "run_only",
		"created_by_type": "member",
		"created_by_id":   testUserID,
	})
	runRouteID := dbfx.Insert(t, "labrastro_message_route", testutil.Cols{
		"id":              testutil.Raw("gen_random_uuid()"),
		"workspace_id":    testWorkspaceID,
		"autopilot_id":    autopilotID,
		"installation_id": fx.installID,
		"channel_type":    "feishu",
		"target_type":     "member",
		"target_user_id":  testutil.Raw("'" + testUserID + "'::uuid"),
		"target_key":      "member:" + testUserID,
		"created_by":      testutil.Raw("'" + testUserID + "'::uuid"),
		"updated_by":      testutil.Raw("'" + testUserID + "'::uuid"),
	})
	req = withURLParams(newRequest("PUT", "/api/message-routes/"+runRouteID, map[string]any{
		"expected_revision": 1,
	}), "routeId", runRouteID)
	testutil.Call(t, testHandler.UpdateMessageSourceRoute, req).Want(http.StatusNotFound)
}

// TestMessageEventCatalog_ReturnsCatalogForMembers: the catalog a config UI
// renders is reachable for a plain member and names the shared taxonomy.
func TestMessageEventCatalog_ReturnsCatalogForMembers(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	member := plainMember(t, "md-src-catalog")
	req := newRequestAs(member, "GET", "/api/message-event-catalog", nil)
	resp := testutil.Call(t, testHandler.GetMessageEventCatalog, req).Want(http.StatusOK)
	var catalog struct {
		Personal struct {
			SourceKind string `json:"source_kind"`
			EventTypes []struct {
				Type  string `json:"type"`
				Group string `json:"group"`
			} `json:"event_types"`
		} `json:"personal"`
		Team []struct {
			SourceKind string `json:"source_kind"`
			Events     []struct {
				Event string `json:"event"`
			} `json:"events"`
		} `json:"team"`
	}
	resp.JSON(&catalog)
	if catalog.Personal.SourceKind != "inbox" || len(catalog.Personal.EventTypes) == 0 {
		t.Fatalf("personal catalog = %+v", catalog.Personal)
	}
	found := false
	for _, e := range catalog.Personal.EventTypes {
		if e.Type == "status_changed" && e.Group == "status_changes" {
			found = true
		}
	}
	if !found {
		t.Fatalf("status_changed missing from personal catalog: %+v", catalog.Personal.EventTypes)
	}
	if len(catalog.Team) != 2 {
		t.Fatalf("team catalog = %+v", catalog.Team)
	}
}

func TestMessageSourceRoutes_PrivateProjectAccessAcrossEndpoints(t *testing.T) {
	for _, scope := range []string{"activity", "comment"} {
		t.Run(scope, func(t *testing.T) {
			fx := newSourceHTTPFixture(t, "private-access-"+scope)
			project := dbfx.Project(t, "private source access")
			dbfx.Exec(t, "UPDATE project SET visibility='private' WHERE id=$1", project)
			dbfx.InsertNoID(t, "project_member", testutil.Cols{
				"workspace_id": testWorkspaceID, "project_id": project, "user_id": testUserID,
			}, "project_id=$1 AND user_id=$2", project, testUserID)
			payload := map[string]any{
				"source_kind": scope, "project_id": project, "installation_id": fx.installID,
				"target_type": "group", "target_chat_id": "oc_private_http_" + scope,
			}
			var approved struct {
				Target db.LabrastroMessageApprovedTarget `json:"approved_target"`
			}
			testutil.Call(t, testHandler.ApproveMessageSourceTarget,
				newRequest("POST", "/api/message-approved-targets", payload)).Want(http.StatusCreated).JSON(&approved)
			var created sourceRouteResponse
			testutil.Call(t, testHandler.CreateMessageSourceRoute,
				newRequest("POST", "/api/message-routes", payload)).Want(http.StatusCreated).JSON(&created)
			deliveryIDs := make([]string, 0, 2)
			for _, status := range []string{"queued", "failed"} {
				deliveryIDs = append(deliveryIDs, dbfx.Insert(t, "labrastro_message_delivery", testutil.Cols{
					"id": testutil.Raw("gen_random_uuid()"), "workspace_id": testWorkspaceID, "route_id": created.Route.ID,
					"source_ref_id": testutil.Raw("gen_random_uuid()"), "dedup_key": created.Route.ID + status,
					"source_kind": scope, "source_scope": scope, "source_project_id": project,
					"status": status, "content_snapshot": `{"body":"private HTTP comment"}`, "target_snapshot": "{}",
					"installation_id": fx.installID, "target_key": approved.Target.TargetKey,
				}))
			}
			// Leave one workspace approval visible to prove filtering is selective.
			delete(payload, "project_id")
			var public struct {
				Target db.LabrastroMessageApprovedTarget `json:"approved_target"`
			}
			testutil.Call(t, testHandler.ApproveMessageSourceTarget,
				newRequest("POST", "/api/message-approved-targets", payload)).Want(http.StatusCreated).JSON(&public)
			payload["project_id"] = project
			payload["expected_revision"] = created.Route.Revision
			payload["enabled"] = false
			admin := plainMember(t, "private-source-admin-"+scope)
			dbfx.Exec(t, "UPDATE member SET role='admin' WHERE workspace_id=$1 AND user_id=$2", testWorkspaceID, admin)
			dbfx.Exec(t, "DELETE FROM project_member WHERE project_id=$1 AND user_id=$2", project, testUserID)
			for _, actor := range []struct{ label, user string }{{"removed_owner", testUserID}, {"non_member_admin", admin}} {
				t.Run(actor.label, func(t *testing.T) {
					var targets struct {
						Rows []db.LabrastroMessageApprovedTarget `json:"approved_targets"`
					}
					testutil.Call(t, testHandler.ListMessageSourceApprovedTargets,
						newRequestAs(actor.user, "GET", "/api/message-approved-targets", nil)).Want(http.StatusOK).JSON(&targets)
					foundPublic := false
					for _, row := range targets.Rows {
						if row.ID == approved.Target.ID {
							t.Fatal("non-member can enumerate private approval")
						}
						foundPublic = foundPublic || row.ID == public.Target.ID
					}
					if !foundPublic {
						t.Fatal("workspace approval disappeared")
					}
					endpoints := []struct {
						method, suffix string
						handler        http.HandlerFunc
					}{
						{"PUT", "", testHandler.UpdateMessageSourceRoute},
						{"POST", "/enable", testHandler.SetMessageSourceRouteEnabled},
						{"POST", "/test-send", testHandler.TestMessageSourceRoute},
						{"GET", "/message-deliveries", testHandler.ListMessageRouteDeliveries},
						{"GET", "/message-deliveries/" + deliveryIDs[1], testHandler.GetMessageRouteDelivery},
						{"POST", "/message-deliveries/" + deliveryIDs[1] + "/retry", testHandler.RetryMessageRouteDelivery},
						{"DELETE", "", testHandler.DeleteMessageSourceRoute},
					}
					for _, endpoint := range endpoints {
						for _, id := range []string{created.Route.ID, "00000000-0000-0000-0000-000000000001"} {
							req := withURLParams(newRequestAs(actor.user, endpoint.method, "/api/message-routes/"+id+endpoint.suffix, payload), "routeId", id, "deliveryId", deliveryIDs[1])
							res := testutil.Call(t, endpoint.handler, req).Want(http.StatusNotFound)
							var body struct {
								Code string `json:"code"`
							}
							res.JSON(&body)
							if body.Code != "route_not_found" || strings.Contains(res.Body.String(), "private HTTP comment") {
								t.Fatalf("hidden route response: %s", res.Body.String())
							}
						}
					}
					// Disabled routes must not reveal their state through test-send.
					dbfx.Exec(t, "UPDATE labrastro_message_route SET enabled=false WHERE id=$1", created.Route.ID)
					req := withURLParams(newRequestAs(actor.user, "POST", "/api/message-routes/"+created.Route.ID+"/test-send", nil), "routeId", created.Route.ID)
					testutil.Call(t, testHandler.TestMessageSourceRoute, req).Want(http.StatusNotFound)
					dbfx.Exec(t, "UPDATE labrastro_message_route SET enabled=true WHERE id=$1", created.Route.ID)
					targetID := util.UUIDToString(approved.Target.ID)
					req = withURLParams(newRequestAs(actor.user, "DELETE", "/api/message-approved-targets/"+targetID, nil), "targetId", targetID)
					testutil.Call(t, testHandler.RevokeMessageSourceTarget, req).Want(http.StatusNotFound)
					calls := httpVerifier.calls.Load()
					for _, targetType := range []string{"group", "topic"} {
						payload["target_type"], payload["target_message_id"] = targetType, "om_private_anchor"
						for _, endpoint := range []http.HandlerFunc{testHandler.CreateMessageSourceRoute, testHandler.ApproveMessageSourceTarget} {
							var previous string
							for _, id := range []string{project, "00000000-0000-0000-0000-000000000001"} {
								payload["project_id"] = id
								res := testutil.Call(t, endpoint, newRequestAs(actor.user, "POST", "/api/message-routes", payload)).Want(http.StatusBadRequest)
								if previous != "" && previous != res.Body.String() {
									t.Fatalf("hidden vs missing project responses differ: %s / %s", previous, res.Body.String())
								}
								previous = res.Body.String()
							}
						}
					}
					payload["project_id"], payload["target_type"] = project, "group"
					if httpVerifier.calls.Load() != calls {
						t.Fatal("unauthorized request contacted Feishu")
					}
				})
			}
			if n := dbfx.Count(t, "SELECT count(*) FROM labrastro_message_route WHERE id=$1 AND enabled AND revision=$2", created.Route.ID, created.Route.Revision); n != 1 {
				t.Fatal("denied operation changed route")
			}
			if n := dbfx.Count(t, "SELECT count(*) FROM labrastro_message_approved_target WHERE id=$1 AND revoked_at IS NULL", approved.Target.ID); n != 1 {
				t.Fatal("denied revoke changed approval")
			}
			for i, status := range []string{"queued", "failed"} {
				if n := dbfx.Count(t, "SELECT count(*) FROM labrastro_message_delivery WHERE id=$1 AND status=$2", deliveryIDs[i], status); n != 1 {
					t.Fatal("denied operation changed delivery")
				}
			}
			// Rejoining restores access to the frozen snapshot.
			dbfx.Exec(t, "INSERT INTO project_member (workspace_id,project_id,user_id) VALUES ($1,$2,$3)", testWorkspaceID, project, testUserID)
			req := withURLParams(newRequest("GET", "/api/message-routes/"+created.Route.ID+"/message-deliveries/"+deliveryIDs[0], nil), "routeId", created.Route.ID, "deliveryId", deliveryIDs[0])
			res := testutil.Call(t, testHandler.GetMessageRouteDelivery, req).Want(http.StatusOK)
			if !strings.Contains(res.Body.String(), "private HTTP comment") {
				t.Fatal("project member cannot read snapshot")
			}
		})
	}
}
