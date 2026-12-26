package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"

	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// shortenMediaClaimCadence makes the worker's claim pacing test-fast.
func shortenMediaClaimCadence(t *testing.T, min, max, takeover time.Duration) {
	t.Helper()
	oldMin, oldMax, oldTakeover := mediaClaimMinInterval, mediaClaimMaxInterval, mediaTakeoverRecheck
	mediaClaimMinInterval, mediaClaimMaxInterval, mediaTakeoverRecheck = min, max, takeover
	t.Cleanup(func() {
		mediaClaimMinInterval, mediaClaimMaxInterval, mediaTakeoverRecheck = oldMin, oldMax, oldTakeover
	})
}

// runIdleMediaWorker serves empty claims, counts them, and returns the
// daemon:media_available notify function of the worker's daemon.
func runIdleMediaWorker(t *testing.T, workspaceID string) (func(string), *atomic.Int64) {
	t.Helper()
	var claims atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/daemon/media/claim":
			claims.Add(1)
			w.Write([]byte(`{}`))
		default:
			t.Errorf("unexpected request: %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(server.Close)
	d := &Daemon{cfg: Config{MediaExecutor: func(string, string) mediaExecutor {
		return artifactMediaExecutor{}
	}}, client: NewClient(server.URL), wsRPC: newWSRPCClient(wsRPCResponseGrace)}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.mediaWorker(ctx, Runtime{ID: "runtime", Provider: "antigravity"}, workspaceID)
	}()
	t.Cleanup(func() { cancel(); <-done })
	return d.mediaAvailable.notify, &claims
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

// An empty claim is idling: claims back off instead of keeping the worker's
// historical fixed pace, but never stop.
func TestMediaWorkerIdlesBackoff(t *testing.T) {
	shortenMediaClaimCadence(t, 20*time.Millisecond, 80*time.Millisecond, 30*time.Millisecond)
	_, claims := runIdleMediaWorker(t, "ws-1")

	waitForQuotaCondition(t, "first claim", func() bool { return claims.Load() >= 1 })
	// With a fixed 20ms pace this window would see ~13 claims; the backing
	// off worker manages well under that but stays alive.
	time.Sleep(250 * time.Millisecond)
	if got := claims.Load(); got < 3 || got > 7 {
		t.Fatalf("idle claims in 250ms = %d, want between 3 and 7", got)
	}
}

// A daemon:media_available hint claims immediately, not after the idle
// backoff, and an empty hint-caused claim re-checks after the takeover
// window rather than a full backoff step.
func TestMediaWorkerWakesOnAvailableHint(t *testing.T) {
	shortenMediaClaimCadence(t, 200*time.Millisecond, time.Second, 30*time.Millisecond)
	notify, claims := runIdleMediaWorker(t, "ws-1")

	// The worker claims once right away on start.
	waitForQuotaCondition(t, "first claim", func() bool { return claims.Load() >= 1 })

	// Idle: the next claim would wait the 200ms base interval; a hint claims
	// right away.
	before := claims.Load()
	started := time.Now()
	notify("ws-1")
	waitForQuotaCondition(t, "woken claim", func() bool { return claims.Load() > before })
	if elapsed := time.Since(started); elapsed > 150*time.Millisecond {
		t.Fatalf("woken claim took %v, want it to beat the 200ms idle step", elapsed)
	}

	// The empty hint-caused claim re-checks after the ~30ms takeover window,
	// not after another full idle step.
	before = claims.Load()
	started = time.Now()
	waitForQuotaCondition(t, "takeover recheck", func() bool { return claims.Load() > before })
	if elapsed := time.Since(started); elapsed > 150*time.Millisecond {
		t.Fatalf("takeover recheck took %v, want the takeover window pace", elapsed)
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
