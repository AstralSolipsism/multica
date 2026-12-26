package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/multica-ai/multica/server/pkg/agent"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (d *Daemon) mediaExecutor(provider, profileID string) mediaExecutor {
	if d.cfg.MediaExecutor != nil {
		return d.cfg.MediaExecutor(provider, profileID)
	}
	if profileID != "" {
		return nil
	}
	d.nativeMediaMu.Lock()
	defer d.nativeMediaMu.Unlock()
	return d.nativeMediaExecutors[provider]
}

func builtinMediaFromPayload(entries []map[string]string) map[string]string {
	result := map[string]string{}
	for _, entry := range entries {
		if entry["profile_id"] == "" {
			result[entry["type"]] = entry["native_media_capability"]
		}
	}
	return result
}

// mediaExecutor is the adapter boundary. Adapters own provider invocation;
// the daemon owns scoped input downloads and output uploads.
//
// Login and Probe belong to native discovery of the built-in adapters: Login
// reads local files only, Probe starts the provider CLI. An executor injected
// through Config.MediaExecutor is never discovered and leaves both unused.
type mediaExecutor interface {
	Capabilities() []string
	// Submit writes the completed artifact inside dir. Implementations must honor
	// cancellation and must not retry a model invocation after an ambiguous error.
	Submit(ctx context.Context, request protocol.MediaRequest, inputs []mediaInput, dir string) (mediaArtifact, error)
	Login() error
	Probe(ctx context.Context) error
}

type mediaInput struct{ Role, Path string }

type mediaArtifact struct{ Path string }

type mediaRateLimitError struct{ RetryAfter int64 }

// mediaRequestError contains an adapter-owned validation message, without
// provider diagnostics, credentials, or user-supplied prompt content.
type mediaRequestError struct{ Message string }

func (e *mediaRequestError) Error() string { return e.Message }

func (e *mediaRateLimitError) Error() string {
	return fmt.Sprintf("provider rate limited (retry after %ds)", e.RetryAfter)
}

// nativeMediaProbeKey is the local state a native media verdict was taken
// against.
type nativeMediaProbeKey struct {
	path, version, home string
}

type nativeMediaVerdict struct {
	key        nativeMediaProbeKey
	capability string
}

// Discovery runs with the existing CLI inspection cadence, never on the WS
// reader. Only built-in identities are eligible; a protocol-compatible custom
// profile does not establish native provider support or subscription identity.
//
// A probe starts the provider CLI, and the CLI contacts its provider while it
// starts even though no job runs. Probing on every round would keep an idle
// host talking to the provider, so a verdict, ready or not, stands until the
// resolved executable, its version or the credential home changes. The login
// is still checked locally on every round: losing it withdraws the capability
// and discards the verdict, so the next login is probed once.
func (d *Daemon) probeNativeMedia(ctx context.Context, provider string, entry AgentEntry) string {
	if !d.cfg.DiscoverNativeMedia || d.cfg.MediaExecutor != nil || (provider != "codex" && provider != "antigravity") {
		return ""
	}
	// Publish only complete probe results to workers.
	d.nativeMediaMu.Lock()
	defer d.nativeMediaMu.Unlock()
	resolved, version := d.resolveAgentEntry(ctx, provider, entry)
	if d.nativeMediaExecutors == nil {
		d.nativeMediaExecutors = map[string]mediaExecutor{}
	}
	if d.nativeMediaVerdicts == nil {
		d.nativeMediaVerdicts = map[string]nativeMediaVerdict{}
	}
	adapter, home, capability := builtinNativeMediaAdapter(provider, agent.NewCommand(resolved.Path, nil))
	if adapter == nil || adapter.Login() != nil {
		delete(d.nativeMediaExecutors, provider)
		delete(d.nativeMediaVerdicts, provider)
		return ""
	}
	key := nativeMediaProbeKey{path: resolved.Path, version: version, home: home}
	if verdict, ok := d.nativeMediaVerdicts[provider]; ok && verdict.key == key {
		return verdict.capability
	}
	delete(d.nativeMediaExecutors, provider)
	delete(d.nativeMediaVerdicts, provider)
	err := adapter.Probe(ctx)
	if ctx.Err() != nil {
		// The round was cancelled mid-probe; that is no verdict to keep.
		return ""
	}
	verdict := nativeMediaVerdict{key: key}
	if err == nil {
		d.nativeMediaExecutors[provider] = adapter
		verdict.capability = capability
		d.logger.Info("native media verified", "provider", provider, "version", version, "capability", capability)
	} else {
		d.logger.Info("native media unavailable until the CLI, its version or the login changes, or the daemon restarts",
			"provider", provider, "version", version, "error", err)
	}
	d.nativeMediaVerdicts[provider] = verdict
	return verdict.capability
}

// builtinNativeMediaAdapter returns a built-in provider's native adapter, the
// credential home it reads and the capability it advertises once verified.
func builtinNativeMediaAdapter(provider string, command agent.Command) (mediaExecutor, string, string) {
	switch provider {
	case "antigravity":
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, "", ""
		}
		return &mediaAntigravity{Command: command, Home: home}, home, "media-image-agy-v1"
	case "codex":
		home := os.Getenv("CODEX_HOME")
		if home == "" {
			if userHome, err := os.UserHomeDir(); err == nil {
				home = filepath.Join(userHome, ".codex")
			}
		}
		if home != "" {
			return &mediaCodex{Command: command, Home: home}, home, "media-image-codex-v1"
		}
	}
	return nil, "", ""
}

// mediaAntigravity is the Antigravity native image adapter.
type mediaAntigravity struct {
	Command agent.Command
	Home    string
}

// Login checks the host's consumer login without starting the CLI.
func (e *mediaAntigravity) Login() error {
	return agent.CheckAntigravityImageLogin(e.Home)
}

// Probe runs `agy models`, which fetches the remote model catalog.
func (e *mediaAntigravity) Probe(ctx context.Context) error {
	return agent.ProbeAntigravityImages(ctx, e.Command, e.Home)
}

func (e *mediaAntigravity) Capabilities() []string { return []string{"media-image-agy-v1"} }

func (e *mediaAntigravity) Submit(ctx context.Context, request protocol.MediaRequest, inputs []mediaInput, dir string) (mediaArtifact, error) {
	if request.Capability != "image-generate" && request.Capability != "image-edit" {
		return mediaArtifact{}, &mediaRequestError{Message: "unsupported Antigravity image operation"}
	}
	if request.Model != "" || request.Duration != 0 {
		return mediaArtifact{}, &mediaRequestError{Message: "Antigravity native image tools do not expose model or duration selection"}
	}
	if request.Capability == "image-edit" && len(inputs) == 0 {
		return mediaArtifact{}, &mediaRequestError{Message: "image editing requires a reference image"}
	}
	var prompt strings.Builder
	if request.Capability == "image-edit" {
		prompt.WriteString("Edit the supplied reference images.\n")
	}
	if request.Size != "" {
		fmt.Fprintf(&prompt, "Requested image size: %s.\n", request.Size)
	}
	if request.Aspect != "" {
		fmt.Fprintf(&prompt, "Requested aspect ratio: %s.\n", request.Aspect)
	}
	paths := make([]string, 0, len(inputs))
	for i, input := range inputs {
		paths = append(paths, input.Path)
		fmt.Fprintf(&prompt, "Reference image %d role: %s.\n", i+1, input.Role)
	}
	prompt.WriteString(request.Prompt)
	result, err := agent.GenerateAntigravityImage(ctx, e.Command, e.Home, dir, prompt.String(), paths)
	if err != nil {
		return mediaArtifact{}, err
	}
	if result.RateLimited {
		return mediaArtifact{}, &mediaRateLimitError{}
	}
	return mediaArtifact{Path: result.Path}, nil
}

// mediaCodex is the Codex native image adapter.
type mediaCodex struct {
	Command agent.Command
	Home    string
}

// Login checks the host's file-backed login without starting the CLI.
func (e *mediaCodex) Login() error {
	info, err := os.Stat(filepath.Join(e.Home, "auth.json"))
	if err != nil || !info.Mode().IsRegular() {
		return fmt.Errorf("file-backed Codex login unavailable")
	}
	return nil
}

// Probe starts the App Server, which contacts the provider while it starts.
// Discovery calls Login right before, so the probe does not repeat it.
func (e *mediaCodex) Probe(ctx context.Context) error {
	return agent.ProbeCodexImages(ctx, e.Command, e.Home)
}

func (e *mediaCodex) Capabilities() []string { return []string{"media-image-codex-v1"} }

func (e *mediaCodex) Submit(ctx context.Context, request protocol.MediaRequest, inputs []mediaInput, dir string) (mediaArtifact, error) {
	if request.Capability != "image-generate" && request.Capability != "image-edit" {
		return mediaArtifact{}, &mediaRequestError{Message: "unsupported Codex image operation"}
	}
	if request.Model != "" || request.Duration != 0 {
		return mediaArtifact{}, &mediaRequestError{Message: "Codex native image tools do not expose model or duration selection"}
	}
	if request.Capability == "image-edit" && len(inputs) == 0 {
		return mediaArtifact{}, &mediaRequestError{Message: "image editing requires a reference image"}
	}
	var prompt strings.Builder
	prompt.WriteString("Generate exactly one final image.\n")
	if request.Capability == "image-edit" {
		prompt.WriteString("Edit the supplied reference images.\n")
	}
	if request.Size != "" {
		fmt.Fprintf(&prompt, "Requested image size: %s.\n", request.Size)
	}
	if request.Aspect != "" {
		fmt.Fprintf(&prompt, "Requested aspect ratio: %s.\n", request.Aspect)
	}
	paths := make([]string, 0, len(inputs))
	for i, input := range inputs {
		paths = append(paths, input.Path)
		fmt.Fprintf(&prompt, "Reference image %d role: %s.\n", i+1, input.Role)
	}
	prompt.WriteString("Image description:\n")
	prompt.WriteString(request.Prompt)
	result, err := agent.GenerateCodexImage(ctx, e.Command, e.Home, dir, prompt.String(), paths)
	if err != nil {
		return mediaArtifact{}, err
	}
	if result.RateLimited {
		return mediaArtifact{}, &mediaRateLimitError{RetryAfter: result.RetryAfter}
	}
	return mediaArtifact{Path: result.Path}, nil
}

func (d *Daemon) withMediaCapabilities(entries []map[string]string) []map[string]any {
	result := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		out := make(map[string]any, len(entry)+1)
		for k, v := range entry {
			if k == "native_media_capability" {
				continue
			}
			out[k] = v
		}
		caps := []string{}
		if d.cfg.MediaExecutor == nil {
			if cap := entry["native_media_capability"]; entry["profile_id"] == "" && protocol.ValidMediaTag(entry["type"], cap) {
				caps = append(caps, cap)
			}
		} else if executor := d.mediaExecutor(entry["type"], entry["profile_id"]); executor != nil {
			for _, cap := range executor.Capabilities() {
				if protocol.ValidMediaTag(entry["type"], cap) && !slices.Contains(caps, cap) {
					caps = append(caps, cap)
				}
			}
		}
		out["media_capabilities"] = caps
		result = append(result, out)
	}
	return result
}

// Each runtime has its own worker; generation and HTTP transfers never run on
// the heartbeat/WS reader. Join workers on shutdown so temporary files are gone.
// The 3-second reconcile only reads local state: it starts and stops workers
// as media-capable runtimes come and go; the claim cadence lives in the
// worker.
func (d *Daemon) mediaLoop(ctx context.Context) {
	workers := map[string]context.CancelFunc{}
	var wg sync.WaitGroup
	defer func() {
		for _, cancel := range workers {
			cancel()
		}
		wg.Wait()
	}()
	ticker := time.NewTicker(3 * time.Second)
	defer ticker.Stop()
	for {
		type mediaTarget struct {
			runtime   Runtime
			workspace string
		}
		var targets []mediaTarget
		d.mu.Lock()
		for workspaceID, ws := range d.workspaces {
			for _, rid := range ws.runtimeIDs {
				if rt, ok := d.runtimeIndex[rid]; ok {
					targets = append(targets, mediaTarget{runtime: rt, workspace: workspaceID})
				}
			}
		}
		d.mu.Unlock()
		live := map[string]bool{}
		for _, target := range targets {
			rt := target.runtime
			if d.mediaExecutor(rt.Provider, rt.ProfileID) == nil {
				continue
			}
			live[rt.ID] = true
			if _, exists := workers[rt.ID]; exists {
				continue
			}
			workerCtx, cancel := context.WithCancel(ctx)
			workers[rt.ID] = cancel
			wg.Add(1)
			go func(t mediaTarget) { defer wg.Done(); d.mediaWorker(workerCtx, t.runtime, t.workspace) }(target)
		}
		for id, cancel := range workers {
			if !live[id] {
				cancel()
				delete(workers, id)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// The worker's claim cadence. A claim that returns work or a transport error
// retries after the base interval. Only an EMPTY answer is idling, and what
// idling costs depends on whether daemon:media_available hints reach this
// daemon (wsRPC.supportsMediaAvailableHints):
//   - with hints, idle claims back off exponentially: a claimable job wakes
//     the worker, and a lost hint costs at most one backoff step;
//   - without them (no connection, or a server older than the hint) the
//     worker keeps its historical fixed pace, because a poll is then the
//     only way a job ever reaches it.
//
// An empty answer right after a hint is retried through SelectMediaClaim's
// best-runtime priority window at the retry pace: inside the window only the
// best runtime may claim, and a lower-ranked claimant holding the row lock
// (the rows are read FOR UPDATE SKIP LOCKED) makes every concurrent claim
// come back empty. Retrying hands the job to the best runtime as soon as
// the lock frees, and lets any idle runtime take over once the window ends.
const (
	mediaClaimMinInterval = 3 * time.Second
	mediaClaimMaxInterval = time.Minute
	mediaPriorityRetry    = time.Second
	mediaPriorityWindow   = 10 * time.Second
)

func (d *Daemon) mediaRPC(ctx context.Context, method string, request, response any) error {
	status, err := d.wsRPC.CallIfRPCV1Supported(ctx, method, 10*time.Second, request, response)
	if err == nil {
		return nil
	}
	if status != 0 || errors.Is(err, errWSRPCUncertain) {
		return err
	}
	if !errors.Is(err, errWSRPCUnavailable) && !errors.Is(err, errWSRPCWriteBufferFull) {
		return err
	}
	return d.client.postJSON(ctx, "/api/daemon/media/"+strings.TrimPrefix(method, "media."), request, response)
}

func (d *Daemon) mediaWorker(ctx context.Context, rt Runtime, workspaceID string) {
	// daemon:media_available is the fast path to a claimable job; the backoff
	// poll below only covers a lost hint (no WebSocket, or a publish that
	// never landed).
	wake, unsubscribe := d.mediaAvailable.subscribe(workspaceID)
	defer unsubscribe()
	idle := time.Duration(0)     // current backoff step; zero until the first empty claim
	next := time.Duration(0)     // claim once right away on start
	priorityUntil := time.Time{} // end of the post-hint retry window; zero when none
	for {
		var woken bool
		if next > 0 {
			timer := time.NewTimer(next)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-wake:
				woken = true
			case <-timer.C:
			}
			timer.Stop()
			// A hint that arrived while the worker was busy in the last
			// iteration claims now too; one hint, one claim.
			select {
			case <-wake:
				woken = true
			default:
			}
		}
		var claim protocol.MediaClaimResponse
		err := d.mediaRPC(ctx, "media.claim", protocol.MediaClaimRequest{RuntimeID: rt.ID}, &claim)
		if err == nil && claim.Assignment != nil {
			result := d.executeMedia(ctx, rt, *claim.Assignment)
			// Shutdown cancels Submit/transfers, but must still send the receipt.
			reportCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			for i := range 3 {
				if d.mediaRPC(reportCtx, "media.result", result, nil) == nil {
					break
				}
				if i < 2 && !waitContext(reportCtx, time.Duration(i+1)*time.Second) {
					break
				}
			}
			cancel()
			idle, next, priorityUntil = 0, mediaClaimMinInterval, time.Time{}
			continue
		}
		if err != nil {
			// Transport error: the historical retry pace; only an EMPTY
			// answer is idling.
			next, priorityUntil = mediaClaimMinInterval, time.Time{}
			continue
		}
		now := time.Now()
		if woken {
			// Only a hint on a connection whose server sends them announces a
			// job; the reconnect and detach nudges do not open a retry window.
			priorityUntil = time.Time{}
			if d.wsRPC.supportsMediaAvailableHints() {
				priorityUntil = now.Add(mediaPriorityWindow)
			}
		}
		if now.Before(priorityUntil) {
			next = mediaPriorityRetry
			continue
		}
		priorityUntil = time.Time{}
		if !d.wsRPC.supportsMediaAvailableHints() {
			next = mediaClaimMinInterval
			continue
		}
		if idle == 0 {
			idle = mediaClaimMinInterval
		} else {
			idle = min(idle*2, mediaClaimMaxInterval)
		}
		next = idle
	}
}

// waitContext sleeps for duration or until ctx ends; false when ctx ended.
func waitContext(ctx context.Context, duration time.Duration) bool {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func (d *Daemon) executeMedia(parent context.Context, rt Runtime, assignment protocol.MediaAssignment) protocol.MediaResult {
	result := protocol.MediaResult{RuntimeID: rt.ID, JobID: assignment.Job.ID, Attempt: assignment.Attempt}
	ctx, cancel := context.WithDeadline(parent, assignment.Job.ExpiresAt)
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		for waitContext(ctx, 3*time.Second) {
			req, err := d.mediaRequest(ctx, http.MethodGet, assignment, "/status", nil)
			if err != nil {
				return
			}
			resp, err := d.client.client.Do(req)
			if err != nil {
				continue
			}
			resp.Body.Close()
			if resp.StatusCode == 409 || resp.StatusCode == 401 || resp.StatusCode == 403 {
				cancel()
				return
			}
		}
	}()
	defer func() { cancel(); <-done }()
	dir, err := os.MkdirTemp("", "multica-media-")
	if err != nil {
		result.Error = "create media temporary directory failed"
		return result
	}
	defer os.RemoveAll(dir)
	// macOS commonly exposes TempDir through /var -> /private/var. Compare
	// canonical paths on both sides when enforcing the artifact boundary.
	dir, err = filepath.EvalSymlinks(dir)
	if err != nil {
		result.Error = "resolve media temporary directory failed"
		return result
	}
	inputs, err := d.downloadMediaInputs(ctx, assignment, dir)
	if err != nil {
		result.Error = "download media input failed"
		return result
	}
	executor := d.mediaExecutor(rt.Provider, rt.ProfileID)
	if executor == nil {
		result.Error = "media executor unavailable"
		return result
	}
	// Submit is deliberately outside the upload retry loop.
	artifact, err := executor.Submit(ctx, assignment.Job.Request, inputs, dir)
	if err != nil {
		var limited *mediaRateLimitError
		var invalid *mediaRequestError
		if errors.As(err, &limited) {
			result.RateLimited, result.RetryAfter = true, limited.RetryAfter
		} else if errors.As(err, &invalid) {
			result.Error = invalid.Message
		} else {
			result.Error = "media executor failed"
		}
		return result
	}
	resolved, err := filepath.EvalSymlinks(artifact.Path)
	if err != nil {
		result.Error = "media output missing"
		return result
	}
	relative, err := filepath.Rel(dir, resolved)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		result.Error = "media output must be inside job directory"
		return result
	}
	for attempt := 0; attempt < 3; attempt++ {
		err = d.uploadMediaOutput(ctx, assignment, resolved)
		if err == nil {
			return result
		}
		var reqErr *requestError
		if errors.As(err, &reqErr) && reqErr.StatusCode < 500 && reqErr.StatusCode != 429 {
			break
		}
		if !waitContext(ctx, time.Duration(attempt+1)*time.Second) {
			break
		}
	}
	result.Error = "media upload failed after local-file retries"
	return result
}

func (d *Daemon) mediaRequest(ctx context.Context, method string, assignment protocol.MediaAssignment, suffix string, body io.Reader) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, d.client.baseURL+"/api/media/jobs/"+url.PathEscape(assignment.Job.ID)+suffix, body)
	if err == nil {
		req.Header.Set("Authorization", "Bearer "+assignment.Token)
		d.client.setIdentityHeaders(req)
	}
	return req, err
}

var safeMediaExtension = regexp.MustCompile(`^\.[a-z0-9]{1,10}$`)

var standardMediaExtensions = map[string]string{
	"image/jpeg":      ".jpg",
	"image/png":       ".png",
	"image/webp":      ".webp",
	"image/gif":       ".gif",
	"video/mp4":       ".mp4",
	"video/webm":      ".webm",
	"video/quicktime": ".mov",
}

func mediaInputExtension(header http.Header) string {
	_, params, err := mime.ParseMediaType(header.Get("Content-Disposition"))
	if err == nil {
		if ext := strings.ToLower(filepath.Ext(params["filename"])); safeMediaExtension.MatchString(ext) {
			return ext
		}
	}
	contentType, _, _ := mime.ParseMediaType(header.Get("Content-Type"))
	if ext := standardMediaExtensions[contentType]; ext != "" {
		return ext
	}
	exts, _ := mime.ExtensionsByType(contentType)
	for _, ext := range exts {
		if safeMediaExtension.MatchString(ext) {
			return ext
		}
	}
	return ".bin"
}

func (d *Daemon) downloadMediaInputs(ctx context.Context, assignment protocol.MediaAssignment, dir string) ([]mediaInput, error) {
	inputs := make([]mediaInput, 0, len(assignment.Job.Request.Inputs))
	for i, input := range assignment.Job.Request.Inputs {
		req, err := d.mediaRequest(ctx, http.MethodGet, assignment, "/inputs/"+url.PathEscape(input.AttachmentID), nil)
		if err != nil {
			return nil, err
		}
		resp, err := d.client.bundleClient.Do(req)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode != 200 {
			resp.Body.Close()
			return nil, fmt.Errorf("input HTTP %d", resp.StatusCode)
		}
		ext := mediaInputExtension(resp.Header)
		filename := filepath.Join(dir, fmt.Sprintf("input-%d%s", i, ext))
		f, err := os.OpenFile(filename, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			resp.Body.Close()
			return nil, err
		}
		n, copyErr := io.Copy(f, io.LimitReader(resp.Body, protocol.MediaMaxBytes+1))
		closeErr := f.Close()
		resp.Body.Close()
		if copyErr != nil {
			return nil, copyErr
		}
		if closeErr != nil {
			return nil, closeErr
		}
		if n > protocol.MediaMaxBytes {
			return nil, fmt.Errorf("input too large")
		}
		inputs = append(inputs, mediaInput{Role: input.Role, Path: filename})
	}
	return inputs, nil
}

func (d *Daemon) uploadMediaOutput(ctx context.Context, assignment protocol.MediaAssignment, filename string) error {
	f, err := os.Open(filename)
	if err != nil {
		return err
	}
	defer f.Close()
	stat, err := f.Stat()
	if err != nil {
		return err
	}
	if !stat.Mode().IsRegular() || stat.Size() <= 0 || stat.Size() > protocol.MediaMaxBytes {
		return fmt.Errorf("invalid media output size/type")
	}
	req, err := d.mediaRequest(ctx, http.MethodPost, assignment, "/output?filename="+url.QueryEscape(filepath.Base(filename)), f)
	if err != nil {
		return err
	}
	req.ContentLength = stat.Size()
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := d.client.bundleClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return &requestError{StatusCode: resp.StatusCode, Body: "media upload failed"}
	}
	var receipt struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&receipt); err != nil {
		return err
	}
	if receipt.ID == "" {
		return fmt.Errorf("missing attachment receipt")
	}
	return nil
}
