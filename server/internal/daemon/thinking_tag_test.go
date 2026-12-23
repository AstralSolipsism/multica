package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/agent"
)

// The fixed-level badge reads metadata.thinking off the raw message stream:
// the run's first transcript message and every thinking message carry the
// level, nothing else does, and a run on the runtime default carries no tag.
func TestTagThinkingMessage(t *testing.T) {
	t.Parallel()
	existing := map[string]any{"request_id": "req-1"}
	messages := []agent.Message{
		{Type: agent.MessageStatus, Metadata: existing},                   // not a transcript message: skipped, never "first"
		{Type: agent.MessageText, Content: "working", Metadata: existing}, // the run's first message
		{Type: agent.MessageToolUse},                                      // a later message of the run
		{Type: agent.MessageThinking},                                     // empty thinking carries nothing
		{Type: agent.MessageThinking, Content: "why"},                     // every thinking message
	}
	want := []bool{false, true, false, false, true}

	ctx := withThinkingLevel(context.Background(), "high")
	for i, msg := range messages {
		thinking, tagged := tagThinkingMessage(ctx, msg).Metadata["thinking"]
		if tagged != want[i] {
			t.Fatalf("message %d (%s) tagged = %v, want %v", i, msg.Type, tagged, want[i])
		}
		if tagged && !reflect.DeepEqual(thinking, map[string]any{"mode": "fixed", "level": "high"}) {
			t.Fatalf("message %d thinking = %+v", i, thinking)
		}
	}
	if !maps.Equal(existing, map[string]any{"request_id": "req-1"}) {
		t.Fatalf("tagging mutated the source metadata: %v", existing)
	}

	for name, ctx := range map[string]context.Context{
		"runtime default": withThinkingLevel(context.Background(), ""),
		"no level":        context.Background(),
	} {
		if got := tagThinkingMessage(ctx, agent.Message{Type: agent.MessageText, Content: "x"}); got.Metadata != nil {
			t.Fatalf("%s: tagged %v", name, got.Metadata)
		}
	}
}

// This one crosses the daemon's task launch: the level the fake CLI receives
// and the tag on the transcript it reports both follow the agent's setting. A
// fixed level is injected and tagged; the runtime default is neither.
func TestRunTaskThinkingLevel(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fake CLI")
	}
	redirectTestHome(t, t.TempDir())
	for _, scenario := range []struct {
		name, level string
	}{
		{"fixed level", "high"},
		{"runtime default", ""},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			stubModelDiscovery(t, map[string]agent.Catalog{"claude": {Models: []agent.Model{{ID: "test/model", Default: true, Thinking: &agent.ModelThinking{
				SupportedLevels: []agent.ThinkingLevel{{Value: "low"}, {Value: "high"}, {Value: "max"}},
			}}}}})
			var mu sync.Mutex
			var messages []TaskMessageData
			var decodeErr error
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/messages") {
					var batch struct {
						Messages []TaskMessageData `json:"messages"`
					}
					mu.Lock()
					defer mu.Unlock()
					if decodeErr = json.NewDecoder(r.Body).Decode(&batch); decodeErr == nil {
						messages = append(messages, batch.Messages...)
					}
				}
				fmt.Fprint(w, `{}`)
			}))
			defer srv.Close()
			capture := filepath.Join(t.TempDir(), "argv")
			fake := filepath.Join(t.TempDir(), "claude")
			writeTestExecutable(t, fake, []byte(`#!/bin/sh
case "$*" in *--version*) echo '2.1.304'; exit 0;; esac
printf '%s\n' "$*" >> "$CAPTURE_FILE"
printf '%s\n' '{"type":"assistant","message":{"id":"one","content":[{"type":"text","text":"working"},{"type":"thinking","thinking":"reasoning"}]}}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"session_id":"old","result":"done"}'
`))
			d := &Daemon{client: NewClient(srv.URL), logger: quietTaskLog(),
				workspaces: map[string]*workspaceState{}, runtimeIndex: map[string]Runtime{"rt": {ID: "rt", Provider: "claude"}}, activeEnvRoots: map[string]int{},
				cfg: Config{WorkspacesRoot: t.TempDir(), AgentTimeout: 5 * time.Second, ServerBaseURL: srv.URL, Agents: map[string]AgentEntry{"claude": {Path: fake}}},
			}
			task := Task{ID: "test-task", WorkspaceID: "test-ws", RuntimeID: "rt", IssueID: "issue", AgentID: "agent", AuthToken: "mat_thinking_test",
				Agent: &AgentData{ID: "agent", Name: "test", Model: "test/model", ThinkingLevel: scenario.level, CustomEnv: map[string]string{"CAPTURE_FILE": capture}},
			}
			result, err := d.runTask(t.Context(), task, "claude", 0, quietTaskLog())
			if err != nil || result.Status != "completed" || result.Comment != "done" {
				t.Fatalf("run failed: %+v %v", result, err)
			}
			raw, err := os.ReadFile(capture)
			if err != nil {
				t.Fatal(err)
			}
			argv := string(raw)
			if strings.Contains(argv, "--effort high") != (scenario.level == "high") {
				t.Fatalf("incorrect injection: %s", argv)
			}
			mu.Lock()
			defer mu.Unlock()
			if decodeErr != nil {
				t.Fatal(decodeErr)
			}
			// The run's first message and every thinking message carry the tag.
			var want any
			if scenario.level == "high" {
				want = map[string]any{"mode": "fixed", "level": "high"}
			}
			tagged, eligible := 0, 0
			for _, message := range messages {
				if message.Seq != 1 && message.Type != "thinking" {
					continue
				}
				eligible++
				if reflect.DeepEqual(message.Metadata["thinking"], want) {
					tagged++
				}
			}
			if eligible == 0 || tagged != eligible {
				t.Fatalf("%d of %d transcript messages tagged %v: %+v", tagged, eligible, want, messages)
			}
		})
	}
}
