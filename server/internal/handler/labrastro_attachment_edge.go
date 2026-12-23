package handler

import (
	"io"
	"log/slog"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// Attachment edge cache (OL-1782).
//
// ATTACHMENT_EDGE_STATE_FILE names a small health file an external prober
// maintains. While it is unset this file is inert and attachment routing is
// exactly upstream's. While it is set, the file decides per request:
//
//	up                      the edge is healthy: serve CloudFront-signed
//	                        https://<CLOUDFRONT_DOMAIN>/<object key> URLs
//	up https://<edge-host>   the same on the named host, so the edge can be
//	                        switched without restarting the server
//	anything else           fail safe to ATTACHMENT_EDGE_FALLBACK_MODE
//
// "Anything else" is a `down` line, a missing or unreadable file, a line that
// does not parse, or a file older than ATTACHMENT_EDGE_STATE_MAX_AGE: a hung
// prober must not keep the edge pinned as up.
//
// The signed URL is assembled from the object key, never from the stored
// attachment URL, because rows may hold an internal object-store URL or a
// previous edge's URL and all of them name the same object.
//
// List responses keep the stable /api/attachments/{id}/download path while
// this is on: the edge can fail after a list is rendered, so a pre-signed edge
// URL in it would be a dead link. Only the routes that answer a hit —
// download, single-attachment metadata, avatar — sign, and they re-decide.

const (
	// attachmentEdgeCacheTTL is how long one reading of the state file serves
	// every request, bounding disk I/O on the download hot path.
	attachmentEdgeCacheTTL = 2 * time.Second
	// attachmentEdgeDefaultMaxAge is the default for ATTACHMENT_EDGE_STATE_MAX_AGE.
	attachmentEdgeDefaultMaxAge = 60 * time.Second
	// attachmentEdgeStateMaxBytes caps one read of the state file, whose
	// protocol is a single short line: read() asks for one byte more, to tell
	// an oversized file from one that fits.
	attachmentEdgeStateMaxBytes = 4 << 10
)

// attachmentEdge reads the edge health file for the dynamic edge. Build it
// with newAttachmentEdgeFromEnv; the zero value is not usable.
type attachmentEdge struct {
	path        string
	maxAge      time.Duration
	defaultHost string
	fallback    attachmentDownloadMode
	now         func() time.Time

	mu       sync.Mutex
	state    attachmentEdgeState
	expires  time.Time
	reported bool
	lastHost string
}

// attachmentEdgeState is one reading of the state file. A healthy edge names
// its host; host is empty exactly while the edge is down, and reason says why.
type attachmentEdgeState struct {
	host   string
	reason string
}

// newAttachmentEdgeFromEnv returns nil when ATTACHMENT_EDGE_STATE_FILE is unset
// or blank, which leaves attachment routing to upstream.
func newAttachmentEdgeFromEnv() *attachmentEdge {
	path := strings.TrimSpace(os.Getenv("ATTACHMENT_EDGE_STATE_FILE"))
	if path == "" {
		return nil
	}
	maxAge := attachmentEdgeDefaultMaxAge
	if raw := os.Getenv("ATTACHMENT_EDGE_STATE_MAX_AGE"); raw != "" {
		if parsed, err := time.ParseDuration(raw); err == nil && parsed > 0 {
			maxAge = parsed
		} else {
			slog.Warn("invalid ATTACHMENT_EDGE_STATE_MAX_AGE, using default", "value", raw, "default", maxAge.String())
		}
	}
	rawFallback := os.Getenv("ATTACHMENT_EDGE_FALLBACK_MODE")
	fallback := attachmentDownloadModeProxy
	// A fallback has to name a mode of its own: auto resolves back to the
	// edge that just went down, and a blank value is no choice.
	if mode, ok := normalizeAttachmentDownloadMode(rawFallback); ok && mode != attachmentDownloadModeAuto {
		fallback = mode
	} else if rawFallback != "" {
		slog.Warn("invalid ATTACHMENT_EDGE_FALLBACK_MODE, using proxy", "value", rawFallback)
	}
	defaultHost, _ := parseEdgeHost(os.Getenv("CLOUDFRONT_DOMAIN"))
	slog.Info("attachment edge state file enabled",
		"path", path, "max_age", maxAge.String(), "fallback_mode", fallback)
	return &attachmentEdge{
		path:        path,
		maxAge:      maxAge,
		defaultHost: defaultHost,
		fallback:    fallback,
		now:         time.Now,
	}
}

// current is the cached reading of the state file, refreshed at most once per
// attachmentEdgeCacheTTL. A change of edge health, or of the healthy host, is
// logged here once instead of on every request that observes it.
func (e *attachmentEdge) current() attachmentEdgeState {
	e.mu.Lock()
	defer e.mu.Unlock()
	if now := e.now(); !now.Before(e.expires) {
		e.state, e.expires = e.read(), now.Add(attachmentEdgeCacheTTL)
		if !e.reported || e.lastHost != e.state.host {
			e.reported, e.lastHost = true, e.state.host
			if e.state.host == "" {
				slog.Warn("attachment edge down", "reason", e.state.reason, "fallback_mode", e.fallback)
			} else {
				slog.Info("attachment edge up", "host", e.state.host)
			}
		}
	}
	return e.state
}

// read parses the state file afresh. Every failure is a down state. Content
// and modification time come from one open handle, so a file replaced between
// the two cannot lend a fresh timestamp to stale content; at most one byte
// past attachmentEdgeStateMaxBytes is ever read, which is how an oversized
// file tells itself apart.
func (e *attachmentEdge) read() attachmentEdgeState {
	down := func(reason string) attachmentEdgeState { return attachmentEdgeState{reason: reason} }
	f, err := os.Open(e.path)
	if err != nil {
		return down("unreadable")
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return down("unreadable")
	}
	if e.now().Sub(info.ModTime()) > e.maxAge {
		return down("stale")
	}
	data, err := io.ReadAll(io.LimitReader(f, attachmentEdgeStateMaxBytes+1))
	if err != nil {
		return down("unreadable")
	}
	if len(data) > attachmentEdgeStateMaxBytes {
		return down("invalid")
	}
	firstLine, _, _ := strings.Cut(string(data), "\n")
	fields := strings.Fields(firstLine)
	if len(fields) == 0 {
		return down("invalid")
	}
	if fields[0] == "down" {
		return down("down")
	}
	// `up` takes nothing or exactly one host; a longer line is not the protocol.
	if len(fields) > 2 || fields[0] != "up" {
		return down("invalid")
	}
	host := e.defaultHost
	if len(fields) == 2 {
		named, ok := parseEdgeHost(fields[1])
		if !ok {
			return down("invalid")
		}
		host = named
	}
	if host == "" {
		return down("invalid")
	}
	return attachmentEdgeState{host: host}
}

// parseEdgeHost reads the host out of the token after `up`: a bare host, read
// as https, or https://<host> with nothing else but an optional trailing
// slash. ok is false for any other shape — another scheme, a missing host
// name, credentials, a path, a query or a fragment.
func parseEdgeHost(token string) (string, bool) {
	if !strings.Contains(token, "/") {
		token = "https://" + token
	}
	u, err := url.Parse(token)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" {
		return "", false
	}
	if u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return "", false
	}
	return u.Host, true
}

// edgeConfigured reports whether the dynamic edge is switched on.
func (h *Handler) edgeConfigured() bool { return h.attachmentEdge != nil }

// objectURLOwner is a storage that recognises its own object URLs under an
// addressing form it no longer writes.
type objectURLOwner interface {
	OwnsObjectURL(rawURL, key string) bool
}

// edgeOwnsStorageURL reports whether rawURL is one of this deployment's own
// object URLs for key in the form the object store itself mints. Only the
// dynamic edge needs this: its signer requires CLOUDFRONT_DOMAIN, which makes
// ObjectURL answer with the CDN form while every row written before keeps the
// object store's internal one, and upstream's ownership check compares against
// ObjectURL alone. With the edge off that check stands as it is.
func (h *Handler) edgeOwnsStorageURL(rawURL, key string) bool {
	owner, ok := h.Storage.(objectURLOwner)
	return ok && h.edgeConfigured() && owner.OwnsObjectURL(rawURL, key)
}

// edgeHost is the healthy edge's host. ok is false while the edge is down, and
// also when this deployment cannot sign for it — no signer, or no storage to
// take the object key from — which fails safe exactly like a down state.
func (h *Handler) edgeHost() (string, bool) {
	if h.attachmentEdge == nil || h.CFSigner == nil || h.Storage == nil {
		return "", false
	}
	host := h.attachmentEdge.current().host
	return host, host != ""
}

// edgeDownloadMode is the download mode under the dynamic edge: cloudfront
// while the edge is healthy, the configured fallback while it is not. ok is
// false when the dynamic edge is off and the configured mode should stand.
func (h *Handler) edgeDownloadMode() (attachmentDownloadMode, bool) {
	if !h.edgeConfigured() {
		return "", false
	}
	if _, healthy := h.edgeHost(); healthy {
		return attachmentDownloadModeCloudFront, true
	}
	return h.attachmentEdge.fallback, true
}

// attachmentSignResource is the URL to CloudFront-sign for the object stored
// at rawURL: its https://<edge host>/<object key> URL while the edge is
// healthy, rawURL itself in every other case.
func (h *Handler) attachmentSignResource(rawURL string) string {
	host, healthy := h.edgeHost()
	if !healthy {
		return rawURL
	}
	return (&url.URL{Scheme: "https", Host: host, Path: h.Storage.KeyFromURL(rawURL)}).String()
}

// signEdgeDownloadURL gives the single-attachment response its inline-intent
// signed edge URL, which attachmentToResponse deliberately leaves as the
// stable path while the dynamic edge is on. A no-op while the edge is down.
func (h *Handler) signEdgeDownloadURL(resp *AttachmentResponse, rawURL string) {
	if _, healthy := h.edgeHost(); !healthy {
		return
	}
	resp.DownloadURL = h.CFSigner.SignedURL(h.attachmentSignResource(rawURL), time.Now().Add(h.attachmentDownloadURLTTL()))
}
