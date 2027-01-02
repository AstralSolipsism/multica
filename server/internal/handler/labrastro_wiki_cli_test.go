package handler

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/multica-ai/multica/server/internal/middleware"
)

// The candidate job supplies its own executable. Never inherit the invoking
// task's credentials, server, working directory or profile.
func TestWikiSettingsCLI(t *testing.T) {
	binary := os.Getenv("LABRASTRO_TEST_CLI")
	if binary == "" {
		t.Skip("set LABRASTRO_TEST_CLI to the candidate binary")
	}
	for _, scenario := range []string{"private", "lead", "competing"} {
		t.Run(scenario, func(t *testing.T) {
			a, _, sent := newWikiSettingsInput(t, scenario == "lead")
			markTaskRunning(t, t.Context(), sent.TaskID)
			token := inboxTaskCredential(t, sent.TaskID, a.agent, testWorkspaceID, testUserID)
			handler := middleware.Auth(testHandler.Queries, nil, nil)(middleware.RequireWorkspaceMember(testHandler.Queries)(a.route))
			var patches atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPatch && patches.Add(1) == 1 && scenario == "private" {
					// Commit the real write and drop only its response.
					handler.ServeHTTP(httptest.NewRecorder(), r)
					panic(http.ErrAbortHandler)
				}
				handler.ServeHTTP(w, r)
			}))
			defer srv.Close()
			home := t.TempDir()
			run := func(action, failure string, args ...string) map[string]any {
				t.Helper()
				cmd := exec.CommandContext(t.Context(), binary, append([]string{"project", "wiki-agent", action, a.project, "--output", "json"}, args...)...)
				cmd.Dir = home
				cmd.Env = []string{
					"HOME=" + home, "GORACE=atexit_sleep_ms=0",
					"MULTICA_SERVER_URL=" + srv.URL, "MULTICA_TOKEN=" + token,
					"MULTICA_WORKSPACE_ID=" + testWorkspaceID,
				}
				var stderr bytes.Buffer
				cmd.Stderr = &stderr
				out, err := cmd.Output()
				if failure != "" {
					if err == nil || !strings.Contains(stderr.String(), failure) {
						t.Fatalf("want %s: %s", failure, &stderr)
					}
					return nil
				}
				var result map[string]any
				if err != nil || json.Unmarshal(out, &result) != nil {
					t.Fatalf("%s: %v: %s %s", action, err, &stderr, out)
				}
				return result
			}
			if before := run("get", ""); before["can_manage"] != true || before["binding_epoch"] != float64(0) || before["current_input_id"] != sent.MessageID {
				t.Fatal(before)
			}
			args := []string{"--agent", a.agent, "--decision-input", sent.MessageID, "--binding-epoch", "0"}
			if scenario == "competing" {
				other := dbfx.Agent(t, "Concurrent maintainer", testRuntimeID)
				a.call("session", "PATCH", "", map[string]any{"wiki_agent_id": other}).Want(200)
				run("set", "409", args...)
				if current := run("get", ""); current["wiki_agent_id"] != other || current["binding_epoch"] != float64(1) {
					t.Fatal(current)
				}
				if got := run("set", "", append(args, "--if-unbound")...); got["result"] != "skipped" || run("get", "")["wiki_agent_id"] != other {
					t.Fatal(got)
				}
				return
			}
			if scenario == "private" {
				run("set", "get "+a.project+" --decision-input "+sent.MessageID, args...)
			} else if got := run("set", "", args...); got["result"] != "applied" {
				t.Fatal(got)
			}
			receipt := run("get", "", "--decision-input", sent.MessageID)
			if patches.Load() != 1 || receipt["result"] != "applied" || receipt["task_id"] != sent.TaskID || receipt["wiki_agent_id"] != a.agent {
				t.Fatal(patches.Load(), receipt)
			}
			if got := run("set", "", args...); got["result"] != "replayed" || got["binding_epoch"] != float64(1) {
				t.Fatal(got)
			}
		})
	}
}
