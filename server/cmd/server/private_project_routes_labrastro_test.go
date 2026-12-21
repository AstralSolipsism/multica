package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"

	dbfx "github.com/multica-ai/multica/server/internal/testutil"
)

func init() {
	projectScopedRouteParams["environment-proxy/{environmentId}"] = func(f *privateRouteFixture, _ string) string { return f.environment() }
	projectScopedRouteParams["tips/{tipId}"] = func(f *privateRouteFixture, _ string) string { return f.tip() }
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
	routeParamsOutsideProjects["message-routes/{routeId}"] = outsideProjectParam{why: "a personal/team notification route of the caller"}
	routeParamsOutsideProjects["message-deliveries/{deliveryId}"] = outsideProjectParam{why: "a delivery of the caller's own notification route"}
	routeParamsOutsideProjects["message-approved-targets/{targetId}"] = outsideProjectParam{why: "an approved external target of the caller's own notification route"}
	routeParamsOutsideProjects["items/{platform}"] = outsideProjectParam{why: "a platform of the inspiration library in the external kb service; the proxy checks workspace membership itself and kb decides item visibility"}
	routeParamsOutsideProjects["items/{platformItemID}"] = outsideProjectParam{why: "an inspiration library item in the external kb service"}
	routeParamsOutsideProjects["media/{variant}"] = outsideProjectParam{why: "a derived media variant of an inspiration library item in the external kb service"}
	routePrefixesNotProbed["/api/projects/{id}/baseline/"] = "engineering baseline routes are children of the projects/{id} gate probed here; TestLabrastroPrivateProjectEngineeringHTTP covers hidden pages and threads"
	privateProjectRoutesNotProbed["PUT /api/autopilots/{id}/message-routes/{routeId}/"] = "a route child of the autopilots/{id} gate probed here; the route is loaded through that autopilot"
	privateProjectRoutesNotProbed["DELETE /api/autopilots/{id}/message-routes/{routeId}/"] = "a route child of the autopilots/{id} gate probed here; the route is loaded through that autopilot"
	privateProjectRoutesNotProbed["POST /api/autopilots/{id}/message-routes/{routeId}/enable"] = "a route child of the autopilots/{id} gate probed here; the route is loaded through that autopilot"
	privateProjectRoutesNotProbed["POST /api/autopilots/{id}/message-routes/{routeId}/test-send"] = "a route child of the autopilots/{id} gate probed here; the route is loaded through that autopilot"
	privateProjectRoutesNotProbed["GET /api/autopilots/{id}/message-deliveries/{deliveryId}/"] = "a delivery child of the autopilots/{id} gate probed here; the delivery is loaded through that autopilot"
	privateProjectRoutesNotProbed["POST /api/autopilots/{id}/message-deliveries/{deliveryId}/retry"] = "a delivery child of the autopilots/{id} gate probed here; the delivery is loaded through that autopilot"
	privateProjectRoutesNotProbed["DELETE /api/autopilots/{id}/message-approved-targets/{targetId}"] = "a target child of the autopilots/{id} gate probed here; the approval is loaded through that autopilot"
	privateProjectRoutesNotProbed["GET /api/environment-proxy/{environmentId}/launch"] = "the launch route needs a live environment proxy, which the shared fixture does not stand up; existence is hidden by the environments/{environmentId} gate probed here"
	privateProjectRouteRequests["POST /api/tips/{tipId}/state"] = privateRouteRequest{body: func(*privateRouteFixture, string) string { return `{"state":"known"}` }}
	privateProjectRouteRequests["PATCH /api/projects/{id}/engineering/issue-milestones"] = privateRouteRequest{
		body: func(f *privateRouteFixture, _ string) string {
			return `{"issue_ids":["` + f.issue() + `"],"milestone":1}`
		},
	}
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
