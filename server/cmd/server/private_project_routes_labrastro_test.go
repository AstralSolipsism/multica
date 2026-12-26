package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"

	dbfx "github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func init() {
	projectScopedRouteParams["baseline-bindings/{bindingId}"] = func(f *privateRouteFixture, _ string) string { return f.baselineBinding() }
	projectScopedRouteParams["environment-proxy/{environmentId}"] = func(f *privateRouteFixture, _ string) string { return f.environment() }
	projectScopedRouteParams["tips/{tipId}"] = func(f *privateRouteFixture, _ string) string { return f.tip() }
	// A team notification rule, its records and its approvals are scoped to a
	// project. The automation surface reaches the same-named children through
	// its autopilot, which the autopilots/{id} parameter already names.
	projectScopedRouteParams["message-routes/{routeId}"] = func(f *privateRouteFixture, _ string) string { return f.messageRoute("team") }
	projectScopedRouteParams["message-deliveries/{deliveryId}"] = func(f *privateRouteFixture, _ string) string { return f.messageDelivery("team") }
	projectScopedRouteParams["message-approved-targets/{targetId}"] = func(f *privateRouteFixture, _ string) string { return f.messageApproval("team") }
	automationOwned := map[string]privateRouteResolver{
		"message-routes/{routeId}":            func(f *privateRouteFixture, _ string) string { return f.messageRoute("automation") },
		"message-deliveries/{deliveryId}":     func(f *privateRouteFixture, _ string) string { return f.messageDelivery("automation") },
		"message-approved-targets/{targetId}": func(f *privateRouteFixture, _ string) string { return f.messageApproval("automation") },
	}
	revision := func(*privateRouteFixture, string) string { return `{"expected_revision":1}` }
	reenable := func(*privateRouteFixture, string) string { return `{"enabled":true,"expected_revision":1}` }
	privateProjectRouteRequests["PUT /api/message-routes/{routeId}/"] = privateRouteRequest{body: revision}
	privateProjectRouteRequests["POST /api/message-routes/{routeId}/enable"] = privateRouteRequest{body: reenable}
	privateProjectRouteRequests["PUT /api/autopilots/{id}/message-routes/{routeId}/"] = privateRouteRequest{body: revision, params: automationOwned}
	privateProjectRouteRequests["DELETE /api/autopilots/{id}/message-routes/{routeId}/"] = privateRouteRequest{params: automationOwned}
	privateProjectRouteRequests["POST /api/autopilots/{id}/message-routes/{routeId}/enable"] = privateRouteRequest{body: reenable, params: automationOwned}
	privateProjectRouteRequests["POST /api/autopilots/{id}/message-routes/{routeId}/test-send"] = privateRouteRequest{params: automationOwned}
	privateProjectRouteRequests["GET /api/autopilots/{id}/message-deliveries/{deliveryId}/"] = privateRouteRequest{params: automationOwned}
	privateProjectRouteRequests["POST /api/autopilots/{id}/message-deliveries/{deliveryId}/retry"] = privateRouteRequest{params: automationOwned}
	privateProjectRouteRequests["DELETE /api/autopilots/{id}/message-approved-targets/{targetId}"] = privateRouteRequest{params: automationOwned}
	routeParamsOutsideProjects["agent-folders/{folderId}"] = outsideProjectParam{why: "a workspace folder of agents"}
	routeParamsOutsideProjects["agent-placements/{agentId}"] = outsideProjectParam{why: "a workspace agent moved between folders"}
	routeParamsOutsideProjects["agent-squad-placements/{squadId}"] = outsideProjectParam{why: "a workspace squad moved between folders"}
	routeParamsOutsideProjects["skill-folders/{folderId}"] = outsideProjectParam{why: "a workspace folder of skills"}
	routeParamsOutsideProjects["skill-packages/{packageId}"] = outsideProjectParam{why: "a workspace skill package"}
	routeParamsOutsideProjects["skill-placements/{skillId}"] = outsideProjectParam{why: "a workspace skill moved between folders"}
	routeParamsOutsideProjects["chats/{chatId}"] = outsideProjectParam{why: "a Lark chat of the workspace's installation"}
	routeParamsOutsideProjects["jobs/{id}"] = outsideProjectParam{why: "the caller's own media job"}
	routeParamsOutsideProjects["inputs/{attachmentID}"] = outsideProjectParam{why: "an input attachment named by the caller's own media job"}
	routeParamsOutsideProjects["quota-sources/{id}"] = outsideProjectParam{why: "the caller's own quota source"}
	routeParamsOutsideProjects["workspaces/{workspaceId}"] = outsideProjectParam{why: "the workspace itself"}
	routeParamsOutsideProjects["items/{platform}"] = outsideProjectParam{why: "a platform of the inspiration library in the external kb service; the proxy checks workspace membership itself and kb decides item visibility"}
	routeParamsOutsideProjects["items/{platformItemID}"] = outsideProjectParam{why: "an inspiration library item in the external kb service"}
	routeParamsOutsideProjects["media/{variant}"] = outsideProjectParam{why: "a derived media variant of an inspiration library item in the external kb service"}
	routePrefixesNotProbed["/api/projects/{id}/baseline/"] = "engineering baseline routes are children of the projects/{id} gate probed here; TestLabrastroPrivateProjectEngineeringHTTP covers hidden pages and threads"
	privateProjectRoutesNotProbed["GET /api/environment-proxy/{environmentId}/launch"] = "the launch route needs a live environment proxy, which the shared fixture does not stand up; existence is hidden by the environments/{environmentId} gate probed here"
	privateProjectRouteRequests["POST /api/tips/{tipId}/state"] = privateRouteRequest{body: func(*privateRouteFixture, string) string { return `{"state":"known"}` }}
	privateProjectRouteRequests["PATCH /api/projects/{id}/engineering/issue-milestones"] = privateRouteRequest{
		body: func(f *privateRouteFixture, _ string) string {
			return `{"issue_ids":["` + f.issue() + `"],"milestone":1}`
		},
	}
}

func (f *privateRouteFixture) baselineBinding() string {
	return f.once("baselineBinding", func() string {
		ws := f.fx.WorkspaceID
		project := "/api/projects/" + f.projectID
		f.t.Cleanup(func() {
			_ = db.New(f.fx.Pool).LabrastroDeleteProjectEngineering(context.Background(), db.LabrastroDeleteProjectEngineeringParams{
				WorkspaceID: ppUUID(ws), ProjectID: ppUUID(f.projectID),
			})
		})
		if res := privateRouteCall(testServer.Config.Handler, ws, testToken, http.MethodPatch, project+"/engineering", `{"enabled":true}`); res.status != http.StatusOK {
			f.t.Fatalf("enable private project engineering: %v", res)
		}
		page := privateRouteCall(testServer.Config.Handler, ws, testToken, http.MethodPost, project+"/baseline/pages",
			`{"title":"Rules","slug":"rules","content_markdown":"## [BR-1] Release rule"}`)
		if page.status != http.StatusCreated {
			f.t.Fatalf("create private baseline page: %v", page)
		}
		var clause, version string
		f.fx.QueryRow(f.t, `SELECT id, effective_version_id FROM project_baseline_clause
			WHERE workspace_id = $1 AND project_id = $2 AND clause_key = 'BR-1'`, ws, f.projectID).Scan(&clause, &version)
		return f.fx.Insert(f.t, "issue_baseline_clause_binding", dbfx.Cols{
			"workspace_id": ws, "issue_id": f.issue(), "issue_project_id": f.projectID, "target_project_id": f.projectID,
			"clause_id": clause, "relation_kind": "follows", "target_clause_version_id": version,
		})
	})
}

func (f *privateRouteFixture) tip() string {
	return f.once("tip", func() string {
		return f.fx.Insert(f.t, "labrastro_issue_tip", dbfx.Cols{
			"workspace_id": f.fx.WorkspaceID, "issue_id": f.issue(), "task_id": f.issueRun(),
			"agent_id": f.shared.agentID, "tag": "you_should_know",
			"line": "Private route probe tip", "title": "Probe", "explanation": "Private route probe tip explanation",
		})
	})
}

// messageInstallation is the bot every message fixture pins. No installation
// row is needed: a probe stops before the platform is contacted.
func (f *privateRouteFixture) messageInstallation() string {
	return f.once("messageInstallation", uuid.NewString)
}

// messageRoute is a team notification rule scoped to the private project or,
// for the automation surface, a rule of the fixture's autopilot.
func (f *privateRouteFixture) messageRoute(surface string) string {
	return f.once("messageRoute:"+surface, func() string {
		cols := dbfx.Cols{
			"id": uuid.NewString(), "workspace_id": f.fx.WorkspaceID, "installation_id": f.messageInstallation(),
			"target_type": "group", "target_chat_id": "oc_probe", "target_key": "group:oc_probe",
			"created_by": f.shared.insiderID, "updated_by": f.shared.insiderID,
		}
		if surface == "automation" {
			cols["autopilot_id"] = f.autopilot()
		} else {
			cols["source_kind"], cols["project_id"] = "comment", f.projectID
		}
		return f.fx.Insert(f.t, "labrastro_message_route", cols)
	})
}

// messageDelivery is a failed, retryable record of messageRoute; the team one
// quotes the private issue.
func (f *privateRouteFixture) messageDelivery(surface string) string {
	return f.once("messageDelivery:"+surface, func() string {
		cols := dbfx.Cols{
			"id": uuid.NewString(), "workspace_id": f.fx.WorkspaceID, "route_id": f.messageRoute(surface), "route_revision": 1,
			"installation_id": f.messageInstallation(), "target_key": "group:oc_probe", "dedup_key": uuid.NewString(),
			"status": "failed", "content_snapshot": `{"body":"Private route probe notice"}`, "target_snapshot": "{}",
		}
		if surface == "automation" {
			cols["autopilot_id"], cols["run_id"] = f.autopilot(), f.autopilotRun()
			cols["source_kind"], cols["source_scope"] = "run_only", "run"
		} else {
			cols["source_kind"], cols["source_scope"] = "comment", "comment"
			cols["source_ref_id"], cols["source_project_id"] = f.comment(), f.projectID
			cols["source_ref"] = `{"issue_id":"` + f.issue() + `"}`
		}
		return f.fx.Insert(f.t, "labrastro_message_delivery", cols)
	})
}

// messageApproval is the workspace consent for messageRoute's destination.
func (f *privateRouteFixture) messageApproval(surface string) string {
	return f.once("messageApproval:"+surface, func() string {
		cols := dbfx.Cols{
			"workspace_id": f.fx.WorkspaceID, "installation_id": f.messageInstallation(),
			"target_type": "group", "target_key": "group:oc_probe", "approved_by": f.shared.insiderID,
		}
		if surface == "automation" {
			cols["autopilot_id"] = f.autopilot()
		} else {
			cols["source_kind"], cols["project_id"] = "comment", f.projectID
		}
		return f.fx.Insert(f.t, "labrastro_message_approved_target", cols)
	})
}

// privateRouteAdmin joins a fresh user to the workspace as an admin and
// returns its id and session token.
func privateRouteAdmin(fx *dbfx.Fixture, t *testing.T, workspaceID, name string) (string, string) {
	t.Helper()
	email := "private-routes-" + uuid.NewString() + "@example.test"
	id := fx.User(t, name, email)
	fx.Member(t, workspaceID, id, "admin")
	token, err := generateTestJWT(id, email, name)
	if err != nil {
		t.Fatalf("sign %s token: %v", name, err)
	}
	return id, token
}

// privateRouteCall sends a request as a member session of workspaceID: a JSON
// body for the methods that take one.
func privateRouteCall(router http.Handler, workspaceID, token, method, path, body string) routeAnswer {
	var req *http.Request
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch:
		if body == "" {
			body = "{}"
		}
		req = httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
	default:
		req = httptest.NewRequest(method, path, nil)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Workspace-ID", workspaceID)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return routeAnswer{rec.Code, rec.Body.String()}
}
