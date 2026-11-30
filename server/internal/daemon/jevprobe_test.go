package daemon

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/jev"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestJevProbeScheduler(t *testing.T) {
	ctx := context.Background()
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_, _ = w.Write([]byte(`{"answers":{"effort":{"choice":"high","confidence":0.9,"probabilities":{"low":0.1,"high":0.9}}}}`))
	}))
	defer server.Close()
	client := jev.New(jev.Options{Sources: []jev.Source{{Name: "local", BaseURL: server.URL}}})
	s := newJevProbeScheduler(client)
	now := time.Date(2026, 10, 21, 12, 0, 0, 0, time.UTC)
	s.now = func() time.Time { return now }
	assertTick := func(wantProbe bool, wantCalls int32) {
		t.Helper()
		if got := s.tick(ctx); got != wantProbe || calls.Load() != wantCalls {
			t.Fatalf("tick at %v: probe=%v calls=%d, want %v/%d", now, got, calls.Load(), wantProbe, wantCalls)
		}
	}
	decide := func() {
		t.Helper()
		_, err := client.Decide(ctx, jev.Request{State: "task", Instructions: "pick", Options: []jev.Option{
			{Value: "low", Description: "routine"}, {Value: "high", Description: "thorough"},
		}})
		if err != nil {
			t.Fatalf("decision: %v", err)
		}
	}

	assertTick(false, 0)
	decide()
	assertTick(false, 1)
	now = now.Add(9 * time.Minute)
	decide()
	assertTick(false, 2)
	now = now.Add(9 * time.Minute)
	assertTick(false, 2)
	now = now.Add(time.Minute)
	assertTick(true, 3)
	now = now.Add(9 * time.Minute)
	assertTick(false, 3)
	now = now.Add(time.Minute)
	assertTick(true, 4)
}

// TestHeartbeatExtrasForThinkingAdapt pins the attachment rule: the Jev
// snapshot rides the heartbeat only of runtimes whose provider has thinking
// control at all (agent.ThinkingControlSupported), and a disabled engine
// reports unavailable while a never-called one reports idle.
func TestHeartbeatExtrasForThinkingAdapt(t *testing.T) {
	newTestDaemon := func(opts jev.Options) *Daemon {
		d := &Daemon{
			workspaces:   map[string]*workspaceState{},
			runtimeIndex: map[string]Runtime{},
		}
		d.jevClient = jev.New(opts)
		return d
	}

	t.Run("attached on thinking-capable provider, absent otherwise", func(t *testing.T) {
		d := newTestDaemon(jev.Options{})
		d.runtimeIndex["rt-claude"] = Runtime{ID: "rt-claude", Provider: "claude"}
		d.runtimeIndex["rt-copilot"] = Runtime{ID: "rt-copilot", Provider: "copilot"}

		claude := d.heartbeatExtrasFor("rt-claude")
		if claude.ThinkingAdapt == nil {
			t.Fatal("thinking-capable runtime heartbeat carries no snapshot")
		}
		if claude.ThinkingAdapt.Status != jev.StatusIdle {
			t.Fatalf("never-called engine status = %q, want idle", claude.ThinkingAdapt.Status)
		}
		if copilot := d.heartbeatExtrasFor("rt-copilot"); copilot.ThinkingAdapt != nil {
			t.Fatalf("non-thinking runtime heartbeat carries a snapshot: %+v", copilot.ThinkingAdapt)
		}
	})

	t.Run("disabled engine reports unavailable", func(t *testing.T) {
		d := newTestDaemon(jev.Options{Disabled: true})
		d.runtimeIndex["rt-claude"] = Runtime{ID: "rt-claude", Provider: "claude"}
		if snap := d.heartbeatExtrasFor("rt-claude").ThinkingAdapt; snap == nil || snap.Status != jev.StatusUnavailable {
			t.Fatalf("disabled engine snapshot = %+v, want status=unavailable", snap)
		}
	})

	t.Run("unknown runtime id omits the field", func(t *testing.T) {
		d := newTestDaemon(jev.Options{})
		if snap := d.heartbeatExtrasFor("rt-missing").ThinkingAdapt; snap != nil {
			t.Fatalf("unknown runtime carries a snapshot: %+v", snap)
		}
	})
}

// TestSendWSHeartbeatsCarriesThinkingAdapt pins the WS wire (issue「要做 1」):
// the daemon:heartbeat frame assembled by sendWSHeartbeats carries the Jev
// snapshot for a thinking-capable runtime and omits it otherwise.
func TestSendWSHeartbeatsCarriesThinkingAdapt(t *testing.T) {
	d := &Daemon{
		workspaces:   map[string]*workspaceState{},
		runtimeIndex: map[string]Runtime{},
		logger:       slog.Default(),
	}
	d.jevClient = jev.New(jev.Options{})
	d.runtimeIndex["rt-claude"] = Runtime{ID: "rt-claude", Provider: "claude"}
	d.runtimeIndex["rt-copilot"] = Runtime{ID: "rt-copilot", Provider: "copilot"}

	writes := make(chan *wsOutbound, 4)
	d.sendWSHeartbeats(context.Background(), []string{"rt-claude", "rt-copilot"}, writes)
	close(writes)

	frames := map[string]protocol.DaemonHeartbeatRequestPayload{}
	for item := range writes {
		var msg protocol.Message
		if err := json.Unmarshal(item.data, &msg); err != nil {
			t.Fatalf("unmarshal frame: %v", err)
		}
		var payload protocol.DaemonHeartbeatRequestPayload
		if err := json.Unmarshal(msg.Payload, &payload); err != nil {
			t.Fatalf("unmarshal payload: %v", err)
		}
		frames[payload.RuntimeID] = payload
	}
	if len(frames) != 2 {
		t.Fatalf("frames = %v, want one per runtime", frames)
	}
	claude := frames["rt-claude"]
	if claude.ThinkingAdapt == nil || claude.ThinkingAdapt.Status != jev.StatusIdle {
		t.Fatalf("thinking-capable runtime WS heartbeat = %+v, want snapshot with idle", claude.ThinkingAdapt)
	}
	if copilot := frames["rt-copilot"]; copilot.ThinkingAdapt != nil {
		t.Fatalf("non-thinking runtime WS heartbeat carries a snapshot: %+v", copilot.ThinkingAdapt)
	}
}
