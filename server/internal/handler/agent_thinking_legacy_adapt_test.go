package handler

import (
	"context"
	"maps"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestAgentNativeAutoUnaffected(t *testing.T) {
	for _, provider := range []string{"reasonix", "dim"} {
		t.Run(provider, func(t *testing.T) {
			runtimeID := dbfx.Runtime(t, "native auto", testutil.Cols{"provider": provider})
			h := *testHandler
			h.ModelCatalogCache = NewInMemoryModelCatalogCache()
			id := dbfx.Agent(t, "native auto", runtimeID, testutil.Cols{"thinking_level": "auto"})
			var created AgentResponse
			testutil.Call(t, h.CreateAgent, newRequest(http.MethodPost, "/api/agents", map[string]any{
				"name": "native auto create", "runtime_id": runtimeID, "visibility": "private", "max_concurrent_tasks": 1, "thinking_level": "auto",
			})).Want(http.StatusCreated).JSON(&created)
			t.Cleanup(func() { dbfx.Exec(t, "DELETE FROM agent WHERE id=$1", created.ID) })
			if created.ThinkingLevel != "auto" {
				t.Fatalf("native auto create changed to %q", created.ThinkingLevel)
			}
			for _, patch := range []map[string]any{{"description": "updated"}, {"model": "unknown"}, {"thinking_level": "auto"}, {"runtime_id": runtimeID}} {
				var response AgentResponse
				testutil.Call(t, h.UpdateAgent, withURLParam(newRequest(http.MethodPatch, "/api/agents/"+id, patch), "id", id)).Want(http.StatusOK).JSON(&response)
				if response.ThinkingLevel != "auto" {
					t.Fatalf("native auto changed to %q", response.ThinkingLevel)
				}
			}
		})
	}
}

// Rows written before OL-1846 retired the adaptive mode still carry its
// reserved thinking_level. Nothing may refuse such a row: a claim hands the
// daemon the runtime default in its place, and an update clears the stale
// value instead of validating it as a level.
func TestLegacyAdaptThinkingLevel(t *testing.T) {
	t.Run("claim delivers the runtime default and leaves the row alone", func(t *testing.T) {
		runtimeID := dbfx.Runtime(t, "legacy adapt claim", testutil.Cols{"provider": "claude"})
		agentID := dbfx.Agent(t, "legacy adapt claim", runtimeID, testutil.Cols{"thinking_level": "_adapt"})
		issueID := dbfx.Issue(t, "legacy adapt claim", testutil.Cols{"description": "decision summary"})
		taskID := dbfx.Task(t, agentID, testutil.Cols{"issue_id": issueID, "runtime_id": runtimeID, "status": "dispatched"})
		task, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(taskID))
		if err != nil {
			t.Fatal(err)
		}
		rt, err := testHandler.Queries.GetAgentRuntime(context.Background(), parseUUID(runtimeID))
		if err != nil {
			t.Fatal(err)
		}
		resp, _, _, _, _, failure := testHandler.buildClaimedTaskResponse(httptest.NewRequest(http.MethodPost, "/claim", nil), &task, rt, runtimeID, testWorkspaceID)
		if failure != nil || resp.Agent == nil {
			t.Fatalf("build claim: %+v", failure)
		}
		if resp.Agent.ThinkingLevel != "" {
			t.Fatalf("claim delivered the retired level %q, want the runtime default", resp.Agent.ThinkingLevel)
		}
		var stored string
		dbfx.QueryRow(t, "SELECT thinking_level FROM agent WHERE id=$1", agentID).Scan(&stored)
		if stored != "_adapt" {
			t.Fatalf("claim rewrote persisted thinking_level: %q", stored)
		}
	})

	t.Run("create rejects the retired value", func(t *testing.T) {
		runtimeID := dbfx.Runtime(t, "legacy adapt create", testutil.Cols{"provider": "claude"})
		var response map[string]any
		testutil.Call(t, testHandler.CreateAgent, newRequest(http.MethodPost, "/api/agents", map[string]any{
			"name": "legacy adapt create", "runtime_id": runtimeID, "visibility": "private", "max_concurrent_tasks": 1, "thinking_level": "_adapt",
		})).Want(http.StatusBadRequest).JSON(&response)
		if response["error"] != thinkingLevelRejection("claude", "_adapt") {
			t.Fatalf("error = %v", response["error"])
		}
	})

	for _, tc := range []struct {
		name  string
		patch map[string]any
	}{
		{"unrelated edit clears", map[string]any{"description": "new description"}},
		{"runtime change clears", map[string]any{"runtime_id": "target"}},
		{"explicit clear", map[string]any{"thinking_level": ""}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runtimeID := dbfx.Runtime(t, "legacy adapt update", testutil.Cols{"provider": "claude"})
			targetRuntimeID := dbfx.Runtime(t, "legacy adapt target", testutil.Cols{"provider": "codex"})
			id := dbfx.Agent(t, "legacy adapt update", runtimeID, testutil.Cols{"thinking_level": "_adapt"})
			patch := maps.Clone(tc.patch)
			if patch["runtime_id"] == "target" {
				patch["runtime_id"] = targetRuntimeID
			}
			var response AgentResponse
			testutil.Call(t, testHandler.UpdateAgent, withURLParam(newRequest(http.MethodPatch, "/api/agents/"+id, patch), "id", id)).Want(http.StatusOK).JSON(&response)
			var stored string
			dbfx.QueryRow(t, "SELECT COALESCE(thinking_level, '') FROM agent WHERE id=$1", id).Scan(&stored)
			if response.ThinkingLevel != "" || stored != "" {
				t.Fatalf("retired level survived the update: response=%q stored=%q", response.ThinkingLevel, stored)
			}
		})
	}

	// Qoder agents refuse every level, so the switch validates the stored value
	// before the update clears it. The CLI sends the runtime change alone.
	switchToQoder := func(t *testing.T, stored string, body map[string]any) (string, *testutil.Response) {
		runtimeID := dbfx.Runtime(t, "legacy adapt qoder", testutil.Cols{"provider": "claude"})
		qoderRuntimeID := dbfx.Runtime(t, "legacy adapt qoder target", testutil.Cols{"provider": "qoder_cloud"})
		id := dbfx.Agent(t, "legacy adapt qoder", runtimeID, testutil.Cols{"thinking_level": stored})
		body["runtime_id"] = qoderRuntimeID
		body["runtime_config"] = map[string]any{"qoder_agent_id": "agent_1"}
		return id, testutil.Call(t, testHandler.UpdateAgent, withURLParam(newRequest(http.MethodPut, "/api/agents/"+id, body), "id", id))
	}
	storedLevel := func(t *testing.T, id string) string {
		var stored string
		dbfx.QueryRow(t, "SELECT COALESCE(thinking_level, '') FROM agent WHERE id=$1", id).Scan(&stored)
		return stored
	}

	t.Run("runtime change to Qoder Cloud clears", func(t *testing.T) {
		id, response := switchToQoder(t, "_adapt", map[string]any{})
		var updated AgentResponse
		response.Want(http.StatusOK).JSON(&updated)
		if stored := storedLevel(t, id); updated.ThinkingLevel != "" || stored != "" {
			t.Fatalf("retired level survived the switch: response=%q stored=%q", updated.ThinkingLevel, stored)
		}
	})

	for _, tc := range []struct {
		name, stored string
		body         map[string]any
	}{
		{"explicit retired value", "_adapt", map[string]any{"thinking_level": "_adapt"}},
		{"real level the target refuses", "high", map[string]any{}},
	} {
		t.Run("still rejected: "+tc.name, func(t *testing.T) {
			id, response := switchToQoder(t, tc.stored, tc.body)
			response.Want(http.StatusBadRequest)
			if stored := storedLevel(t, id); stored != tc.stored {
				t.Fatalf("rejected switch rewrote thinking_level: %q", stored)
			}
		})
	}

	// Deleting a runtime keeps its agents and only clears the binding, so a
	// later edit must not need the runtime to settle the stale level.
	t.Run("unrelated edit on an unbound agent clears", func(t *testing.T) {
		runtimeID := dbfx.Runtime(t, "legacy adapt unbound", testutil.Cols{"provider": "claude"})
		id := dbfx.Agent(t, "legacy adapt unbound", runtimeID, testutil.Cols{"thinking_level": "_adapt"})
		if _, err := testHandler.Queries.UnbindUserAgentsFromRuntime(context.Background(), parseUUID(runtimeID)); err != nil {
			t.Fatal(err)
		}
		var response AgentResponse
		testutil.Call(t, testHandler.UpdateAgent, withURLParam(newRequest(http.MethodPut, "/api/agents/"+id, map[string]any{"description": "edited"}), "id", id)).
			Want(http.StatusOK).JSON(&response)
		if response.Description != "edited" || storedLevel(t, id) != "" {
			t.Fatalf("unbound edit: description=%q stored level=%q", response.Description, storedLevel(t, id))
		}
	})
}
