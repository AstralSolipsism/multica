package handler

import (
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/storage"
	"github.com/multica-ai/multica/server/internal/testutil"
)

const (
	edgeTestDefaultHost = "media.example.com"
	edgeTestAltHost     = "alt-media.example.com"
	// edgeTestObjectURL is the internal object-store URL older rows hold.
	edgeTestObjectURL = "http://minio:9000/multica/"
)

// edgeTestStorage serves object bytes from memory and otherwise behaves like
// the S3 backend in front of a CDN domain: keys and object URLs come from the
// real S3Storage.
type edgeTestStorage struct {
	mockStorageNoCdn
	s3 *storage.S3Storage
}

func (s *edgeTestStorage) KeyFromURL(rawURL string) string { return s.s3.KeyFromURL(rawURL) }
func (s *edgeTestStorage) ObjectURL(key string) string     { return s.s3.ObjectURL(key) }
func (s *edgeTestStorage) CdnDomain() string               { return s.s3.CdnDomain() }

func (s *edgeTestStorage) OwnsObjectURL(rawURL, key string) bool {
	return s.s3.OwnsObjectURL(rawURL, key)
}

// edgeTestEnv is the shared test handler switched to dynamic edge mode, shaped
// like the deployment the feature targets: objects on an internal object-store
// endpoint, a CloudFront signer, proxy as the configured download mode.
type edgeTestEnv struct {
	store *edgeTestStorage
	edge  *attachmentEdge
	path  string
	now   time.Time
}

func withAttachmentEdge(t *testing.T) *edgeTestEnv {
	t.Helper()
	origStorage, origCfg, origSigner, origEdge := testHandler.Storage, testHandler.cfg, testHandler.CFSigner, testHandler.attachmentEdge
	t.Cleanup(func() {
		testHandler.Storage, testHandler.cfg, testHandler.CFSigner, testHandler.attachmentEdge = origStorage, origCfg, origSigner, origEdge
	})

	t.Setenv("S3_BUCKET", "multica")
	t.Setenv("AWS_ENDPOINT_URL", "http://minio:9000")
	signer := testCloudFrontSigner(t) // also pins CLOUDFRONT_DOMAIN, so override it after
	t.Setenv("CLOUDFRONT_DOMAIN", edgeTestDefaultHost)
	path := filepath.Join(t.TempDir(), "state")
	t.Setenv("ATTACHMENT_EDGE_STATE_FILE", path)
	env := &edgeTestEnv{
		store: &edgeTestStorage{s3: storage.NewS3StorageFromEnv()},
		edge:  newAttachmentEdgeFromEnv(),
		path:  path,
		now:   time.Now(),
	}
	env.edge.now = func() time.Time { return env.now }
	testHandler.Storage = env.store
	testHandler.cfg.AttachmentDownloadMode = "proxy"
	testHandler.CFSigner = signer
	testHandler.attachmentEdge = env.edge
	return env
}

// writeState replaces the health file and moves the test clock past the cache
// TTL, so the next request reads the new content — as a fresh file.
func (e *edgeTestEnv) writeState(t *testing.T, content string) {
	t.Helper()
	e.now = e.now.Add(attachmentEdgeCacheTTL + time.Second)
	if err := os.WriteFile(e.path, []byte(content), 0o644); err != nil {
		t.Fatalf("write edge state: %v", err)
	}
	if err := os.Chtimes(e.path, e.now, e.now); err != nil {
		t.Fatalf("set edge state mtime: %v", err)
	}
}

// requireEdgeSignedURL asserts raw is a CloudFront-signed URL for path on host
// and returns its query.
func requireEdgeSignedURL(t *testing.T, raw, host, path string) url.Values {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("parse signed URL %q: %v", raw, err)
	}
	if u.Scheme != "https" || u.Host != host || u.Path != path {
		t.Fatalf("signed URL = %q, want https://%s%s", raw, host, path)
	}
	q := u.Query()
	if q.Get("Key-Pair-Id") != "KTEST" || q.Get("Policy") == "" || q.Get("Signature") == "" {
		t.Fatalf("signed URL %q is missing Policy/Signature/Key-Pair-Id", raw)
	}
	return q
}

// With no state file every configured mode must resolve exactly as upstream:
// the signer picks cloudfront only under auto, and never overrides an explicit
// mode.
func TestAttachmentEdge_UnconfiguredKeepsConfiguredModes(t *testing.T) {
	withAvatarStorage(t, &mockStorage{}, "")
	withCloudFrontSigner(t)
	for _, tc := range []struct {
		configured string
		want       attachmentDownloadMode
	}{
		{"auto", attachmentDownloadModeCloudFront},
		{"cloudfront", attachmentDownloadModeCloudFront},
		{"presign", attachmentDownloadModePresign},
		{"proxy", attachmentDownloadModeProxy},
	} {
		t.Run(tc.configured, func(t *testing.T) {
			testHandler.cfg.AttachmentDownloadMode = tc.configured
			if got := testHandler.resolveAttachmentDownloadMode("https://cdn.example.com/a.png"); got != tc.want {
				t.Fatalf("mode = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestNewAttachmentEdgeFromEnv_Config(t *testing.T) {
	t.Setenv("ATTACHMENT_EDGE_STATE_FILE", "")
	if got := newAttachmentEdgeFromEnv(); got != nil {
		t.Fatalf("edge = %+v, want off without ATTACHMENT_EDGE_STATE_FILE", got)
	}
	t.Setenv("ATTACHMENT_EDGE_STATE_FILE", " /run/edge/state ")
	t.Setenv("ATTACHMENT_EDGE_STATE_MAX_AGE", "soon")
	// auto would resolve straight back to the edge that went down, and a
	// blank or unknown value names no fallback at all.
	for _, fallback := range []string{"edge", "auto", " AUTO ", "  "} {
		t.Setenv("ATTACHMENT_EDGE_FALLBACK_MODE", fallback)
		got := newAttachmentEdgeFromEnv()
		if got == nil || got.path != "/run/edge/state" || got.maxAge != attachmentEdgeDefaultMaxAge || got.fallback != attachmentDownloadModeProxy {
			t.Fatalf("ATTACHMENT_EDGE_FALLBACK_MODE=%q must fall back to the defaults, got %+v", fallback, got)
		}
	}
	t.Setenv("ATTACHMENT_EDGE_STATE_MAX_AGE", "5m")
	t.Setenv("ATTACHMENT_EDGE_FALLBACK_MODE", " Presign ")
	if got := newAttachmentEdgeFromEnv(); got.maxAge != 5*time.Minute || got.fallback != attachmentDownloadModePresign {
		t.Fatalf("valid settings not honored: %+v", got)
	}
}

// A healthy edge serves the object key on the state file's host, whichever URL
// shape the row holds and whichever way the host is spelled.
func TestDownloadAttachment_EdgeUpSignsObjectKeyOnEdgeHost(t *testing.T) {
	env := withAttachmentEdge(t)
	key := "workspaces/" + testWorkspaceID + "/report.md"

	for _, tc := range []struct {
		name, state, storedURL, host string
	}{
		{"internal object-store row on the default host", "  up \n", edgeTestObjectURL + key, edgeTestDefaultHost},
		{"earlier edge row on the default host", "up", "https://" + edgeTestDefaultHost + "/" + key, edgeTestDefaultHost},
		{"https host switches the edge", "up https://" + edgeTestAltHost + "\n", edgeTestObjectURL + key, edgeTestAltHost},
		{"https host with a trailing slash", "up https://" + edgeTestAltHost + "/\n", edgeTestObjectURL + key, edgeTestAltHost},
		{"https host with a port", "up https://" + edgeTestAltHost + ":8443\n", edgeTestObjectURL + key, edgeTestAltHost + ":8443"},
		{"bare host switches the edge", "up " + edgeTestAltHost, edgeTestObjectURL + key, edgeTestAltHost},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env.writeState(t, tc.state)
			id := seedAttachmentURL(t, tc.storedURL, "report.md", "text/markdown", 10)
			req, w := newDownloadRequest(t, id, testWorkspaceID)
			testHandler.DownloadAttachment(w, req)
			if w.Code != http.StatusFound {
				t.Fatalf("status = %d, want 302; body=%s", w.Code, w.Body.String())
			}
			q := requireEdgeSignedURL(t, w.Header().Get("Location"), tc.host, "/"+key)
			if got := q.Get("response-content-disposition"); got != `attachment; filename="report.md"` {
				t.Fatalf("response-content-disposition = %q, want the forced download disposition", got)
			}
		})
	}
}

// The single-attachment endpoint feeds the CLI, desktop and inline re-sign
// callers: a healthy edge answers with both intents signed for it, and the
// moment the edge drops it answers exactly as proxy mode does.
func TestAttachmentMetadata_FollowsEdgeHealth(t *testing.T) {
	env := withAttachmentEdge(t)
	key := "workspaces/" + testWorkspaceID + "/guide.pdf"
	env.writeState(t, "up")
	id := seedAttachmentURL(t, edgeTestObjectURL+key, "guide.pdf", "application/pdf", 10)

	var resp AttachmentResponse
	req, _ := newDownloadRequest(t, id, testWorkspaceID)
	testutil.Call(t, testHandler.GetAttachmentForDownload, req).Want(http.StatusOK).JSON(&resp)
	if q := requireEdgeSignedURL(t, resp.DownloadURL, edgeTestDefaultHost, "/"+key); strings.HasPrefix(q.Get("response-content-disposition"), "attachment") {
		t.Fatalf("download_url must stay load-intent, got %q", resp.DownloadURL)
	}
	q := requireEdgeSignedURL(t, resp.AttachmentDownloadURL, edgeTestDefaultHost, "/"+key)
	if got := q.Get("response-content-disposition"); got != `attachment; filename="guide.pdf"` {
		t.Fatalf("attachment_download_url disposition = %q, want the forced download disposition", got)
	}
	if resp.MarkdownURL != "/api/attachments/"+id+"/download" {
		t.Fatalf("markdown_url = %q, want the stable API path", resp.MarkdownURL)
	}

	env.writeState(t, "down")
	req, _ = newDownloadRequest(t, id, testWorkspaceID)
	testutil.Call(t, testHandler.GetAttachmentForDownload, req).Want(http.StatusOK).JSON(&resp)
	capability := "/api/attachments/" + id + "/signed-download?"
	if !strings.HasPrefix(resp.DownloadURL, capability) || !strings.HasSuffix(resp.AttachmentDownloadURL, "&dl=1") {
		t.Fatalf("edge down: download_url = %q, attachment_download_url = %q; want 60s capability links", resp.DownloadURL, resp.AttachmentDownloadURL)
	}
}

// While the dynamic edge is on, a list response never carries an edge URL:
// the edge can drop after the list is rendered, and that link must still work.
func TestAttachmentToResponse_EdgeModeKeepsStableDownloadURL(t *testing.T) {
	env := withAttachmentEdge(t)
	id := seedAttachmentURL(t, edgeTestObjectURL+"workspaces/"+testWorkspaceID+"/plan.png", "plan.png", "image/png", 3)
	att := loadTestAttachment(t, id)
	for _, state := range []string{"up", "down"} {
		env.writeState(t, state)
		resp := testHandler.attachmentToResponse(att, attachmentURLModeSigned)
		if resp.DownloadURL != "/api/attachments/"+id+"/download" || strings.Contains(resp.MarkdownURL, edgeTestDefaultHost) {
			t.Fatalf("state %q: download_url = %q, markdown_url = %q; want the stable API path", state, resp.DownloadURL, resp.MarkdownURL)
		}
	}
	// Control: the same deployment without the state file pre-signs the stored URL.
	testHandler.attachmentEdge = nil
	if resp := testHandler.attachmentToResponse(att, attachmentURLModeSigned); !strings.Contains(resp.DownloadURL, "Key-Pair-Id=") {
		t.Fatalf("without a state file download_url = %q, want the upstream pre-signed URL", resp.DownloadURL)
	}
}

// Every way the edge can be unavailable fails safe to the fallback mode, on
// each of the three routes that would otherwise sign.
func TestAttachmentEdge_UnavailableStatesFallBackToProxy(t *testing.T) {
	env := withAttachmentEdge(t)
	key := "workspaces/" + testWorkspaceID + "/fallback.md"
	id := seedAttachmentURL(t, edgeTestObjectURL+key, "fallback.md", "text/markdown", 5)
	env.store.put(key, []byte("BODY"))
	avatarKey := seedAvatarObject(t, avatarObjectOpts{})
	env.store.put(avatarKey, []byte("AVATAR"))

	for _, tc := range []struct {
		name  string
		cause func(t *testing.T)
	}{
		{"down line", func(t *testing.T) { env.writeState(t, "down\n") }},
		{"missing file", func(t *testing.T) {
			env.writeState(t, "up")
			if err := os.Remove(env.path); err != nil {
				t.Fatalf("remove edge state: %v", err)
			}
		}},
		{"stale file", func(t *testing.T) {
			env.writeState(t, "up")
			stale := env.now.Add(-2 * time.Minute)
			if err := os.Chtimes(env.path, stale, stale); err != nil {
				t.Fatalf("backdate edge state: %v", err)
			}
		}},
		{"malformed line", func(t *testing.T) { env.writeState(t, "maybe\n") }},
		{"unparsable host", func(t *testing.T) { env.writeState(t, "up https://"+edgeTestDefaultHost+"/nested\n") }},
		{"http host", func(t *testing.T) { env.writeState(t, "up http://"+edgeTestAltHost+"\n") }},
		{"scheme-less host", func(t *testing.T) { env.writeState(t, "up //"+edgeTestAltHost+"\n") }},
		{"host without a name", func(t *testing.T) { env.writeState(t, "up https://:443\n") }},
		{"extra field after the host", func(t *testing.T) { env.writeState(t, "up "+edgeTestAltHost+" extra\n") }},
		{"oversized file", func(t *testing.T) { env.writeState(t, "up\n"+strings.Repeat("x", attachmentEdgeStateMaxBytes)) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.cause(t)
			req, w := newDownloadRequest(t, id, testWorkspaceID)
			testHandler.DownloadAttachment(w, req)
			if w.Code != http.StatusOK || w.Body.String() != "BODY" || w.Header().Get("Location") != "" {
				t.Fatalf("download: status %d, body %q, Location %q; want the proxied body", w.Code, w.Body.String(), w.Header().Get("Location"))
			}

			var resp AttachmentResponse
			req, _ = newDownloadRequest(t, id, testWorkspaceID)
			testutil.Call(t, testHandler.GetAttachmentForDownload, req).Want(http.StatusOK).JSON(&resp)
			capability := "/api/attachments/" + id + "/signed-download?"
			if !strings.HasPrefix(resp.DownloadURL, capability) || !strings.HasPrefix(resp.AttachmentDownloadURL, capability) || !strings.HasSuffix(resp.AttachmentDownloadURL, "&dl=1") {
				t.Fatalf("metadata: download_url = %q, attachment_download_url = %q; want 60s capability links", resp.DownloadURL, resp.AttachmentDownloadURL)
			}

			w = serveAvatarRequest(t, signAvatarKey(avatarKey), avatarKey)
			if w.Code != http.StatusOK || w.Body.String() != "AVATAR" {
				t.Fatalf("avatar: status %d, body %q, Location %q; want the proxied body", w.Code, w.Body.String(), w.Header().Get("Location"))
			}
		})
	}
}

func TestServeAvatar_EdgeUpRedirectsToSignedEdgeURL(t *testing.T) {
	env := withAttachmentEdge(t)
	env.writeState(t, "up")
	key := seedAvatarObject(t, avatarObjectOpts{})

	w := serveAvatarRequest(t, signAvatarKey(key), key)
	if w.Code != http.StatusFound {
		t.Fatalf("status = %d, want 302; body=%s", w.Code, w.Body.String())
	}
	q := requireEdgeSignedURL(t, w.Header().Get("Location"), edgeTestDefaultHost, "/"+key)
	if got := q.Get("response-content-disposition"); got != "" {
		t.Fatalf("response-content-disposition = %q, want a URL that renders inline", got)
	}
}

// The edge needs CLOUDFRONT_DOMAIN, which moves ObjectURL to the CDN form
// while every avatar stored before keeps the object store's internal URL.
// Those rows must still be recognised as this deployment's and served — from
// the edge while it is up, proxied once it drops — or every stored avatar
// would break the moment the edge is switched on.
func TestAvatar_LegacyInternalRowsStayOwnedInEdgeMode(t *testing.T) {
	env := withAttachmentEdge(t)
	key := seedAvatarObject(t, avatarObjectOpts{})
	raw := edgeTestObjectURL + key
	env.store.put(key, []byte("AVATAR"))

	if got, want := testHandler.resolveAvatarURL(raw), testHandler.absolutizeAvatarPath(avatarURLPath(key)); got != want {
		t.Fatalf("resolveAvatarURL(%q) = %q, want the signed avatar path %q", raw, got, want)
	}
	env.writeState(t, "up")
	w := serveAvatarRequest(t, signAvatarKey(key), key)
	if w.Code != http.StatusFound {
		t.Fatalf("edge up: status = %d, want 302; body=%s", w.Code, w.Body.String())
	}
	requireEdgeSignedURL(t, w.Header().Get("Location"), edgeTestDefaultHost, "/"+key)

	env.writeState(t, "down")
	if w := serveAvatarRequest(t, signAvatarKey(key), key); w.Code != http.StatusOK || w.Body.String() != "AVATAR" {
		t.Fatalf("edge down: status %d, body %q; want the proxied avatar", w.Code, w.Body.String())
	}

	external := "https://lh3.googleusercontent.com/a.png"
	if got := testHandler.resolveAvatarURL(external); got != external {
		t.Fatalf("resolveAvatarURL(%q) = %q, want a picture hosted elsewhere untouched", external, got)
	}
	// With no state file upstream's ownership answer stands: the internal URL
	// is not recognised and passes through as before.
	testHandler.attachmentEdge = nil
	if got := testHandler.resolveAvatarURL(raw); got != raw {
		t.Fatalf("edge off: resolveAvatarURL(%q) = %q, want upstream's untouched passthrough", raw, got)
	}
}

// The write-side guard keys on the same ownership: a legacy internal URL of an
// issue attachment is this deployment's object and must still be refused, not
// waved through as a third-party link.
func TestAcceptAvatarURL_LegacyInternalBoundRowStillForbiddenInEdgeMode(t *testing.T) {
	withAttachmentEdge(t)
	key := seedAvatarObject(t, avatarObjectOpts{boundToIssue: true})

	if _, status := acceptAvatarURL(t, edgeTestObjectURL+key, ""); status != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 for an issue attachment", status)
	}
}

// One reading of the state file serves every request until the TTL passes, and
// a log line is written only when the observed edge changes.
func TestAttachmentEdge_CachesReadingAndLogsTransitionsOnly(t *testing.T) {
	env := withAttachmentEdge(t)
	logs := &quotaTestLogBuffer{}
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	edgeLines := func(msg string) int { return strings.Count(logs.String(), "msg=\""+msg+"\"") }
	edgeIsUp := func() bool {
		_, up := testHandler.edgeHost()
		return up
	}

	env.writeState(t, "up")
	for range 3 {
		if !edgeIsUp() {
			t.Fatal("edge reported down with an up file")
		}
	}
	if got := edgeLines("attachment edge up"); got != 1 {
		t.Fatalf("%d up log lines, want exactly one", got)
	}

	// Rewriting the file inside the TTL changes nothing: the cached reading stands.
	if err := os.WriteFile(env.path, []byte("down"), 0o644); err != nil {
		t.Fatalf("rewrite edge state: %v", err)
	}
	if !edgeIsUp() {
		t.Fatal("state file was re-read before the cache TTL passed")
	}
	env.now = env.now.Add(attachmentEdgeCacheTTL)
	for range 3 {
		if edgeIsUp() {
			t.Fatal("edge reported up after the TTL exposed a down file")
		}
	}
	if up, down := edgeLines("attachment edge up"), edgeLines("attachment edge down"); up != 1 || down != 1 {
		t.Fatalf("%d up and %d down log lines, want one each", up, down)
	}
}
