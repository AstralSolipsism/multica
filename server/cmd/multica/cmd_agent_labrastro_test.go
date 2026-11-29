package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/spf13/cobra"
)

// TestAgentCreateSendsThinkingLevel verifies `agent create --thinking-level`
// puts the value on the top-level `thinking_level` key of the POST body —
// the same field the web inspector and HTTP API already accept. The value is
// passed through verbatim; provider-level validation is the server's job
// (IsKnownThinkingValue), exactly as `--model` defers model validation.
func TestAgentCreateSendsThinkingLevelLabrastro(t *testing.T) {
	const level = "_adapt"
	var gotMethod, gotPath string
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			t.Errorf("decode request body: %v", err)
		}
		json.NewEncoder(w).Encode(map[string]any{"id": "agent-123", "name": "TestAgent", "thinking_level": level})
	}))
	defer srv.Close()

	t.Setenv("MULTICA_SERVER_URL", srv.URL)
	t.Setenv("MULTICA_WORKSPACE_ID", "ws-1")
	t.Setenv("MULTICA_TOKEN", "test-token")
	t.Setenv("MULTICA_AGENT_ID", "")
	t.Setenv("MULTICA_TASK_ID", "")

	cmd := &cobra.Command{Use: "create"}
	cmd.Flags().String("name", "", "")
	cmd.Flags().String("runtime-id", "", "")
	cmd.Flags().String("description", "", "")
	cmd.Flags().String("instructions", "", "")
	cmd.Flags().String("thinking-level", "", "")
	cmd.Flags().String("output", "json", "")
	cmd.Flags().String("profile", "", "")
	_ = cmd.Flags().Set("name", "TestAgent")
	_ = cmd.Flags().Set("runtime-id", "runtime-1")
	_ = cmd.Flags().Set("thinking-level", level)

	if err := runAgentCreate(cmd, nil); err != nil {
		t.Fatalf("runAgentCreate: %v", err)
	}
	if gotMethod != http.MethodPost {
		t.Fatalf("method = %s, want POST", gotMethod)
	}
	if gotPath != "/api/agents" {
		t.Fatalf("path = %q, want /api/agents", gotPath)
	}
	if gotBody["thinking_level"] != level {
		t.Fatalf("thinking_level body = %v, want %q", gotBody["thinking_level"], level)
	}
}

func TestAgentUpdateSendsThinkingLevelLabrastro(t *testing.T) {
	const level = "_adapt"
	var gotMethod, gotPath string
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			t.Errorf("decode request body: %v", err)
		}
		json.NewEncoder(w).Encode(map[string]any{"id": "agent-123", "name": "TestAgent", "thinking_level": level})
	}))
	defer srv.Close()

	t.Setenv("MULTICA_SERVER_URL", srv.URL)
	t.Setenv("MULTICA_WORKSPACE_ID", "ws-1")
	t.Setenv("MULTICA_TOKEN", "test-token")
	t.Setenv("MULTICA_AGENT_ID", "")
	t.Setenv("MULTICA_TASK_ID", "")

	cmd := &cobra.Command{Use: "update"}
	cmd.Flags().String("thinking-level", "", "")
	cmd.Flags().String("output", "json", "")
	cmd.Flags().String("profile", "", "")
	if err := cmd.Flags().Set("thinking-level", level); err != nil {
		t.Fatal(err)
	}

	if err := runAgentUpdate(cmd, []string{"agent-123"}); err != nil {
		t.Fatalf("runAgentUpdate: %v", err)
	}
	if gotMethod != http.MethodPut {
		t.Fatalf("method = %s, want PUT", gotMethod)
	}
	if gotPath != "/api/agents/agent-123" {
		t.Fatalf("path = %q, want /api/agents/agent-123", gotPath)
	}
	v, ok := gotBody["thinking_level"]
	if !ok {
		t.Fatalf("body missing thinking_level key; got %v", gotBody)
	}
	if v != level {
		t.Fatalf("thinking_level body = %v, want %q", v, level)
	}
}
