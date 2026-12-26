package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gorilla/websocket"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// mediaClaimTransport serves the worker's media RPCs without a network and
// records the fake-clock time of every claim and receipt, so a worker can
// run under testing/synctest. setAnswers scripts the bodies of the claims
// that follow it (the last body repeats); every other route answers an
// empty object.
type mediaClaimTransport struct {
	mu          sync.Mutex
	claims      []time.Time
	receipts    []time.Time
	answers     []string
	answersFrom int
}

func (tr *mediaClaimTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	body := "{}"
	tr.mu.Lock()
	switch {
	case strings.HasSuffix(req.URL.Path, "/media/claim"):
		tr.claims = append(tr.claims, time.Now())
		if len(tr.answers) > 0 {
			body = tr.answers[min(len(tr.claims)-1-tr.answersFrom, len(tr.answers)-1)]
		}
	case strings.HasSuffix(req.URL.Path, "/media/result"):
		tr.receipts = append(tr.receipts, time.Now())
	}
	tr.mu.Unlock()
	return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body)), Request: req}, nil
}

// gapsSince returns the time between consecutive claims from the nth one on.
func (tr *mediaClaimTransport) gapsSince(n int) []time.Duration {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	var out []time.Duration
	for i := n + 1; i < len(tr.claims); i++ {
		out = append(out, tr.claims[i].Sub(tr.claims[i-1]))
	}
	return out
}

func (tr *mediaClaimTransport) claimCount() int {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	return len(tr.claims)
}

func (tr *mediaClaimTransport) receiptCount() int {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	return len(tr.receipts)
}

func (tr *mediaClaimTransport) setAnswers(answers ...string) {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.answers, tr.answersFrom = answers, len(tr.claims)
}

// failingMediaExecutor ends an assignment at once without producing output.
type failingMediaExecutor struct{ injectedMediaExecutor }

func (failingMediaExecutor) Capabilities() []string { return []string{"media-image-codex-v1"} }
func (failingMediaExecutor) Submit(context.Context, protocol.MediaRequest, []mediaInput, string) (mediaArtifact, error) {
	return mediaArtifact{}, errors.New("no model")
}

// startSynctestMediaWorker runs one media worker against a claim transport.
// connected attaches a WebSocket; capable marks its server as sending
// daemon:media_available hints. The returned stop must be called before the
// bubble ends. Call inside testing/synctest.
func startSynctestMediaWorker(t *testing.T, connected, capable bool) (*Daemon, *mediaClaimTransport, func()) {
	t.Helper()
	tr := &mediaClaimTransport{}
	d := &Daemon{
		cfg:    Config{MediaExecutor: func(string, string) mediaExecutor { return failingMediaExecutor{} }},
		client: NewClient("http://daemon.test"),
		wsRPC:  newWSRPCClient(wsRPCResponseGrace),
	}
	d.client.client = &http.Client{Transport: tr}
	if connected {
		generation := d.wsRPC.attach(func([]byte) (*wsOutbound, error) { return nil, errWSRPCUnavailable })
		if capable {
			d.wsRPC.markMediaAvailableHintsSupported(generation)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.mediaWorker(ctx, Runtime{ID: "runtime", Provider: "antigravity"}, "ws-1")
	}()
	return d, tr, func() { cancel(); <-done }
}

// injectedMediaExecutor satisfies the discovery half of mediaExecutor, which
// an executor injected through Config.MediaExecutor never goes through.
type injectedMediaExecutor struct{}

func (injectedMediaExecutor) Login() error { return nil }

func (injectedMediaExecutor) Probe(context.Context) error { return nil }

type cancellingMediaExecutor struct {
	injectedMediaExecutor
	calls int
	dir   string
}

func (e *cancellingMediaExecutor) Capabilities() []string { return []string{"media-image-codex-v1"} }
func (e *cancellingMediaExecutor) Submit(ctx context.Context, _ protocol.MediaRequest, _ []mediaInput, dir string) (mediaArtifact, error) {
	e.calls++
	e.dir = dir
	<-ctx.Done()
	return mediaArtifact{}, ctx.Err()
}

func TestMediaCancellationStopsSubmitAndCleansFiles(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/media/jobs/job/status" {
			t.Errorf("unexpected transfer: %s", r.URL.Path)
		}
		w.WriteHeader(409)
	}))
	defer server.Close()
	executor := &cancellingMediaExecutor{}
	d := &Daemon{cfg: Config{MediaExecutor: func(string, string) mediaExecutor { return executor }}, client: NewClient(server.URL)}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	result := d.executeMedia(ctx, Runtime{ID: "runtime", Provider: "codex"}, protocol.MediaAssignment{Job: protocol.MediaJob{ID: "job", ExpiresAt: time.Now().Add(time.Minute)}})
	if result.Error == "" || executor.calls != 1 || ctx.Err() != nil {
		t.Fatal("remote cancellation did not stop one Submit promptly")
	}
	if _, err := os.Stat(executor.dir); !os.IsNotExist(err) {
		t.Fatal("cancelled job left temporary files")
	}
}

type artifactMediaExecutor struct {
	injectedMediaExecutor
	path func(string) (string, error)
}

func (e artifactMediaExecutor) Capabilities() []string {
	return []string{"media-image-agy-v1"}
}
func (e artifactMediaExecutor) Submit(_ context.Context, _ protocol.MediaRequest, _ []mediaInput, dir string) (mediaArtifact, error) {
	path, err := e.path(dir)
	return mediaArtifact{Path: path}, err
}

func TestMediaOutputCannotEscapeJobDirectory(t *testing.T) {
	outside := filepath.Join(t.TempDir(), "private-fixture.txt")
	if err := os.WriteFile(outside, []byte("fixture only; must never be transferred"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, symlink := range []bool{false, true} {
		name := "absolute path"
		if symlink {
			name = "symlink"
		}
		t.Run(name, func(t *testing.T) {
			var uploads atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { uploads.Add(1); w.Write([]byte(`{"id":"unexpected"}`)) }))
			defer server.Close()
			executor := artifactMediaExecutor{path: func(dir string) (string, error) {
				if symlink {
					p := filepath.Join(dir, "output.png")
					return p, os.Symlink(outside, p)
				}
				return outside, nil
			}}
			d := &Daemon{cfg: Config{MediaExecutor: func(string, string) mediaExecutor { return executor }}, client: NewClient(server.URL)}
			result := d.executeMedia(t.Context(), Runtime{ID: "runtime", Provider: "antigravity"}, protocol.MediaAssignment{Job: protocol.MediaJob{ID: "job", ExpiresAt: time.Now().Add(time.Minute)}})
			if result.Error != "media output must be inside job directory" || uploads.Load() != 0 {
				t.Fatalf("host file escaped: error=%s uploads=%d", result.Error, uploads.Load())
			}
		})
	}
}

func TestMediaEmbeddedCapabilitiesUseExistingRuntime(t *testing.T) {
	executor := artifactMediaExecutor{}
	d := &Daemon{cfg: Config{MediaExecutor: func(provider, profile string) mediaExecutor {
		if provider == "antigravity" && profile == "verified" {
			return executor
		}
		return nil
	}}}
	entries := d.withMediaCapabilities([]map[string]string{{"type": "antigravity", "profile_id": "verified"}, {"type": "antigravity", "profile_id": "unavailable"}, {"type": "codex"}})
	for i, entry := range entries {
		got := entry["media_capabilities"].([]string)
		if i == 0 && !slices.Equal(got, executor.Capabilities()) || i != 0 && len(got) != 0 {
			t.Fatalf("verified embedded capabilities: %v", entries)
		}
	}
}

func TestMediaNativeSnapshotDoesNotBroadcastToProfiles(t *testing.T) {
	d := &Daemon{}
	entries := d.withMediaCapabilities([]map[string]string{
		{"type": "codex", "native_media_capability": "media-image-codex-v1"},
		{"type": "antigravity", "native_media_capability": "media-image-codex-v1"},
		{"type": "codex", "profile_id": "custom", "native_media_capability": "media-image-codex-v1"},
	})
	for i, entry := range entries {
		caps := entry["media_capabilities"].([]string)
		if (len(caps) == 1) != (i == 0) {
			t.Fatalf("capability crossed runtime boundary: %v", entries)
		}
		if _, ok := entry["native_media_capability"]; ok {
			t.Fatal("internal snapshot leaked into registration")
		}
	}
}

func TestMediaWorkerReportsDuringShutdown(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	reported := make(chan protocol.MediaResult, 1)
	var claims atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/daemon/media/claim":
			claims.Add(1)
			json.NewEncoder(w).Encode(protocol.MediaClaimResponse{Assignment: &protocol.MediaAssignment{Job: protocol.MediaJob{ID: "job", ExpiresAt: time.Now().Add(time.Minute)}, Attempt: "attempt"}})
		case "/api/daemon/media/result":
			var result protocol.MediaResult
			if err := json.NewDecoder(r.Body).Decode(&result); err != nil {
				t.Error(err)
			}
			reported <- result
			w.Write([]byte(`{}`))
		default:
			t.Errorf("unexpected request: %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	executor := artifactMediaExecutor{path: func(string) (string, error) { cancel(); return "", context.Canceled }}
	d := &Daemon{cfg: Config{MediaExecutor: func(string, string) mediaExecutor { return executor }}, client: NewClient(server.URL), wsRPC: newWSRPCClient(wsRPCResponseGrace)}
	done := make(chan struct{})
	go func() { defer close(done); d.mediaWorker(ctx, Runtime{ID: "runtime", Provider: "antigravity"}, "ws-1") }()
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("worker did not finish shutdown")
	}
	select {
	case result := <-reported:
		if result.JobID != "job" || result.Attempt != "attempt" || result.Error == "" {
			t.Fatal("invalid shutdown receipt", result)
		}
	default:
		t.Fatal("cancelled worker did not report independently")
	}
	if claims.Load() != 1 {
		t.Fatal("shutdown claimed another job")
	}
}

// With hints negotiated, idle claims back off exponentially from the base
// interval to a minute and stay there: the hint, not the poll, is the fast
// path to a job.
func TestMediaWorkerIdlesBackoffWhenHintsReachIt(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		_, tr, stop := startSynctestMediaWorker(t, true, true)
		defer stop()
		synctest.Wait()
		time.Sleep(15 * time.Minute)
		synctest.Wait()
		gaps := tr.gapsSince(0)
		want := []time.Duration{3 * time.Second, 6 * time.Second, 12 * time.Second, 24 * time.Second, 48 * time.Second}
		if !slices.Equal(gaps[:len(want)], want) {
			t.Fatalf("first idle steps = %v, want %v", gaps[:len(want)], want)
		}
		for _, gap := range gaps[len(want):] {
			if gap != time.Minute {
				t.Fatalf("capped idle step = %v, want 1m (gaps %v)", gap, gaps)
			}
		}
	})
}

// Without hints — no connection, or a server older than the hint — a poll is
// the only way a job reaches the worker, so it keeps its historical fixed
// pace instead of backing off.
func TestMediaWorkerKeepsFixedPaceWithoutHints(t *testing.T) {
	for name, tc := range map[string]struct{ connected, capable bool }{
		"no connection":       {false, false},
		"server without hint": {true, false},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				_, tr, stop := startSynctestMediaWorker(t, tc.connected, tc.capable)
				defer stop()
				synctest.Wait()
				time.Sleep(59 * time.Second)
				synctest.Wait()
				gaps := tr.gapsSince(0)
				if len(gaps) != 19 {
					t.Fatalf("claims in an idle minute = %d, want the fixed pace's 20", len(gaps)+1)
				}
				for _, gap := range gaps {
					if gap != 3*time.Second {
						t.Fatalf("idle gap = %v, want 3s (gaps %v)", gap, gaps)
					}
				}
			})
		})
	}
}

// A hint claims at once, and a claim that comes back empty — the best
// runtime lost the row lock to a lower-ranked claimant that then yielded —
// is retried inside SelectMediaClaim's priority window rather than after
// it, so the best runtime still gets the job.
func TestMediaWorkerRetriesEmptyHintClaimInsidePriorityWindow(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		d, tr, stop := startSynctestMediaWorker(t, true, true)
		defer stop()
		synctest.Wait()
		// Idle past the first backoff steps, then a job arrives.
		time.Sleep(10 * time.Second)
		synctest.Wait()
		before := tr.claimCount()
		expires, _ := json.Marshal(time.Now().Add(time.Hour))
		tr.setAnswers(`{}`, `{}`, `{"assignment":{"job":{"id":"job","expires_at":`+string(expires)+`},"attempt":"a","token":"t"}}`)
		d.mediaAvailable.notify("ws-1")
		time.Sleep(3 * time.Second)
		synctest.Wait()
		gaps := tr.gapsSince(before)
		if len(gaps) != 2 || gaps[0] != time.Second || gaps[1] != time.Second {
			t.Fatalf("post-hint claims = %v, want retries every second until the job is won", gaps)
		}
		if tr.receiptCount() != 1 {
			t.Fatalf("receipts = %d, want the won job reported", tr.receiptCount())
		}
	})
}

// The post-hint retry burst is bounded by the priority window: empty
// answers retry every second for the window's length, then the idle backoff
// resumes instead of the one-second pace.
func TestMediaWorkerHintRetryBurstIsBoundedByPriorityWindow(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		d, tr, stop := startSynctestMediaWorker(t, true, true)
		defer stop()
		synctest.Wait()
		// Idle into the third backoff step (claims at 0s, 3s, 9s), then a
		// hint lands at 10s.
		time.Sleep(10 * time.Second)
		synctest.Wait()
		before := tr.claimCount()
		d.mediaAvailable.notify("ws-1")
		time.Sleep(9500 * time.Millisecond)
		synctest.Wait()
		if got := tr.claimCount() - before; got != 10 {
			t.Fatalf("claims inside the priority window = %d, want 10 (one per second)", got)
		}
		// 43.5s: the window closed at 20s with one more empty claim, and the
		// idle step that follows (doubled to 24s) puts the next claim at 44s
		// — nothing in between at the one-second pace.
		time.Sleep(24 * time.Second)
		synctest.Wait()
		if got := tr.claimCount() - before; got != 11 {
			t.Fatalf("claims after the window closed = %d, want the idle step, not the retry pace", got)
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if got := tr.claimCount() - before; got != 12 {
			t.Fatalf("claims after the idle step = %d, want one", got)
		}
	})
}

// A connection event nudges every worker at once, as runTaskWakeupConnection
// does on connect and detach: a worker deep in its idle backoff claims right
// away. With the connection gone no hint can arrive, so it returns to the
// fixed pace until the server advertises the hint again.
func TestMediaWorkerNudgedOnConnectionChanges(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		d, tr, stop := startSynctestMediaWorker(t, true, true)
		defer stop()
		synctest.Wait()
		time.Sleep(time.Hour)
		synctest.Wait()
		before := tr.claimCount()

		d.wsRPC.attach(nil)
		d.mediaAvailable.broadcast()
		synctest.Wait()
		if got := tr.claimCount() - before; got != 1 {
			t.Fatalf("claims right after the detach nudge = %d, want 1", got)
		}
		time.Sleep(9500 * time.Millisecond)
		synctest.Wait()
		if gaps := tr.gapsSince(before); len(gaps) != 3 || slices.ContainsFunc(gaps, func(gap time.Duration) bool { return gap != 3*time.Second }) {
			t.Fatalf("gaps while detached = %v, want the fixed 3s pace", gaps)
		}

		before = tr.claimCount()
		generation := d.wsRPC.attach(func([]byte) (*wsOutbound, error) { return nil, errWSRPCUnavailable })
		d.mediaAvailable.broadcast()
		synctest.Wait()
		if got := tr.claimCount() - before; got != 1 {
			t.Fatalf("claims right after the reconnect nudge = %d, want 1", got)
		}
		// The worker is in a fixed-pace sleep; the capability lands during it
		// and the claim that follows is the last one for a full idle step.
		d.wsRPC.markMediaAvailableHintsSupported(generation)
		time.Sleep(30 * time.Second)
		synctest.Wait()
		if got := tr.claimCount() - before; got != 2 {
			t.Fatalf("claims after the hint capability returned = %d, want one fixed-pace claim then backoff", got)
		}
	})
}

// The media hint capability belongs to one connection: a reconnect starts
// without it, an ack from the previous connection cannot grant it, and the
// heartbeat ack of the live one does.
func TestWSRPCClient_MediaAvailableHintsFollowConnection(t *testing.T) {
	d := freshDaemon("")
	d.wsRPC = newWSRPCClient(wsRPCResponseGrace)
	c := d.wsRPC
	send := func(frame []byte) (*wsOutbound, error) { return &wsOutbound{data: frame}, nil }
	if c.supportsMediaAvailableHints() {
		t.Fatal("detached client reports media hints")
	}
	first := c.attach(send)
	d.handleWSHeartbeatAckForConnection(context.Background(), &HeartbeatResponse{
		RuntimeID:          "runtime-1",
		ServerCapabilities: []string{protocol.DaemonCapabilityMediaAvailableHintV1},
	}, first)
	if !c.supportsMediaAvailableHints() {
		t.Fatal("the live connection's heartbeat ack did not grant media hints")
	}
	second := c.attach(send)
	c.markMediaAvailableHintsSupported(first)
	if c.supportsMediaAvailableHints() {
		t.Fatal("stale generation granted media hints to the new connection")
	}
	c.markMediaAvailableHintsSupported(second)
	c.attach(nil)
	if c.supportsMediaAvailableHints() {
		t.Fatal("detached client still reports media hints")
	}
}

// The control connection nudges every media worker on connect and detach,
// and routes daemon:media_available to the hinted workspace only.
func TestRunTaskWakeupConnectionRoutesMediaAvailable(t *testing.T) {
	upgrader := websocket.Upgrader{}
	hint := make(chan struct{})
	serverDone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		<-hint
		payload, _ := json.Marshal(protocol.MediaAvailablePayload{WorkspaceID: "ws-1"})
		_ = conn.WriteJSON(protocol.Message{Type: protocol.EventDaemonMediaAvailable, Payload: payload})
		<-serverDone
	}))
	defer srv.Close()

	d := New(Config{ServerBaseURL: srv.URL, HeartbeatInterval: time.Hour}, slog.Default())
	ws1, unsubscribe := d.mediaAvailable.subscribe("ws-1")
	defer unsubscribe()
	ws2, unsubscribeOther := d.mediaAvailable.subscribe("ws-2")
	defer unsubscribeOther()
	awaitNudge := func(what string, ch <-chan struct{}) {
		t.Helper()
		select {
		case <-ch:
		case <-time.After(2 * time.Second):
			t.Fatalf("ws worker was not nudged on %s", what)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	errCh := make(chan error, 1)
	go func() {
		_, err := d.runTaskWakeupConnection(ctx, []string{"runtime-1"}, make(chan taskWakeup, 2), make(chan struct{}))
		errCh <- err
	}()
	// Connect: hints published during the gap are gone, so every worker
	// claims once.
	awaitNudge("connect", ws1)
	awaitNudge("connect", ws2)

	close(hint)
	awaitNudge("hint", ws1)
	select {
	case <-ws2:
		t.Fatal("a hint for ws-1 nudged a ws-2 worker")
	case <-time.After(50 * time.Millisecond):
	}

	// The server hangs up: the teardown nudges both again, since no hint can
	// reach the daemon until it reconnects.
	close(serverDone)
	awaitNudge("detach", ws1)
	awaitNudge("detach", ws2)
	select {
	case <-errCh:
	case <-time.After(2 * time.Second):
		t.Fatal("websocket reader did not release after the hangup")
	}
}

func TestMediaInputExtension(t *testing.T) {
	for _, tc := range []struct{ name, mime, want string }{
		{"photo.JPEG", "image/jpeg", ".jpeg"},
		{"", "image/jpeg", ".jpg"},
		{"clip.bad-ext", "video/mp4; codecs=avc1", ".mp4"},
		{"clip.12345678901", "video/quicktime", ".mov"},
		{"file", "application/x-unknown-media", ".bin"},
	} {
		h := http.Header{}
		h.Set("Content-Type", tc.mime)
		if tc.name != "" {
			h.Set("Content-Disposition", "attachment; filename="+tc.name)
		}
		if got := mediaInputExtension(h); got != tc.want {
			t.Errorf("%q (%s): got %q, want %q", tc.name, tc.mime, got, tc.want)
		}
	}
}
