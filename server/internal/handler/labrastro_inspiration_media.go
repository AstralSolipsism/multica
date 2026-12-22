package handler

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Inspiration media placement (OL-1806). A browser always asks one
// same-origin path, which carries its session cookie; the edge host never
// does:
//
//	GET /api/inspiration/items/{platform}/{platform_item_id}/media/{variant}
//
// The proxy decides once per request:
//
//	302 Found      the edge is healthy (edgeHost), this deployment signs URLs
//	              only (no cookie domain), a bucket is named, `kb` reports
//	              the variant synced to object storage, and the client did
//	              not ask for ?fallback=1: answer with a short-lived signed
//	              edge URL. No cookie is ever set on it.
//	200 / 206      anything else, including a down or stale edge state file:
//	              stream the bytes from `kb`, passing Range and If-Range
//	              through untouched.
//
// `kb` checks the caller's visibility on /meta and on the stream alike, so an
// item the caller may not see is its 404 either way.

// inspirationMediaRequestHeaders are forwarded on the stream so `kb` answers
// the client's own range request.
var inspirationMediaRequestHeaders = []string{"Range", "If-Range", "If-None-Match", "If-Modified-Since", "Accept"}

// inspirationMediaResponseHeaders are copied back from the stream.
var inspirationMediaResponseHeaders = []string{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified", "ETag", "Cache-Control", "Expires"}

type inspirationEdgeOutcome int

const (
	// inspirationEdgeStream serves the bytes from `kb`.
	inspirationEdgeStream inspirationEdgeOutcome = iota
	// inspirationEdgeRedirect wrote the signed edge URL.
	inspirationEdgeRedirect
	// inspirationEdgeRefused copied `kb`'s own 403 or 404 through.
	inspirationEdgeRefused
)

func (h *Handler) LabrastroInspirationMedia(w http.ResponseWriter, r *http.Request) {
	caller, ok := h.resolveInspirationCaller(w, r)
	if !ok {
		return
	}
	if !h.requireInspirationConfigured(w) {
		return
	}
	// The decoded, canonical path: chi matched the raw one, and an id with a
	// character that needed encoding must reach kb decoded. The canonical
	// form has to still name a media variant, so a path that only matched
	// the route through `..` or an encoded slash is not a media request.
	subpath, ok := inspirationCanonicalSubpath(r.URL.Path)
	if !ok || !inspirationMediaSubpath(subpath) {
		http.NotFound(w, r)
		return
	}
	if r.URL.Query().Get("fallback") != "1" {
		switch h.inspirationEdgePlacement(w, r, caller, subpath) {
		case inspirationEdgeRedirect, inspirationEdgeRefused:
			return
		}
	}
	h.streamInspirationMedia(w, r, caller, subpath)
}

// inspirationMediaSubpath reports whether a canonical subpath names a media
// variant, items/{platform}/{platform_item_id}/media/{variant}.
func inspirationMediaSubpath(subpath string) bool {
	segments := strings.Split(subpath, "/")
	return len(segments) == 5 && segments[0] == "items" && segments[3] == "media"
}

// inspirationEdgePlacement decides between the edge and the stream for one
// media request. Unless the outcome is inspirationEdgeStream, it has written
// the response.
func (h *Handler) inspirationEdgePlacement(w http.ResponseWriter, r *http.Request, caller inspirationCaller, subpath string) inspirationEdgeOutcome {
	if h.inspiration.edgePrefix == "" || !h.inspiration.urlOnly {
		return inspirationEdgeStream
	}
	host, healthy := h.edgeHost()
	if !healthy {
		return inspirationEdgeStream
	}
	ctx, cancel := context.WithTimeout(r.Context(), inspirationMetaTimeout)
	defer cancel()
	resp, err := h.inspiration.do(ctx, inspirationRequest{method: http.MethodGet, subpath: subpath + "/meta"}, caller)
	if err != nil {
		slog.Warn("inspiration: media placement lookup failed, streaming instead", "path", subpath, "error", err)
		return inspirationEdgeStream
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusNotFound {
		copyInspirationHeaders(w.Header(), resp.Header, inspirationMediaResponseHeaders)
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
		return inspirationEdgeRefused
	}
	var meta struct {
		S3Synced  bool   `json:"s3_synced"`
		ObjectKey string `json:"object_key"`
	}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&meta) != nil || !meta.S3Synced || meta.ObjectKey == "" {
		return inspirationEdgeStream
	}
	resource := url.URL{Scheme: "https", Host: host, Path: h.inspiration.edgePrefix + "/" + meta.ObjectKey}
	// The signed URL is short-lived and user-specific, so only private caches
	// may reuse the redirect, and only briefly. Workspace slugs take priority
	// over IDs during caller resolution, so both selectors partition the cache.
	w.Header().Set("Cache-Control", "private, max-age=300")
	w.Header().Add("Vary", "Cookie, Authorization, X-Workspace-Slug, X-Workspace-ID")
	// Auth and CloudFront middleware stage renewal cookies before the handler
	// runs. This cacheable redirect must never double as a session refresh.
	w.Header().Del("Set-Cookie")
	http.Redirect(w, r, h.CFSigner.SignedURL(resource.String(), time.Now().Add(h.attachmentDownloadURLTTL())), http.StatusFound)
	return inspirationEdgeRedirect
}

// streamInspirationMedia proxies `kb`'s media stream, keeping the range
// exchange byte for byte.
func (h *Handler) streamInspirationMedia(w http.ResponseWriter, r *http.Request, caller inspirationCaller, subpath string) {
	headers := make(map[string]string, len(inspirationMediaRequestHeaders))
	for _, name := range inspirationMediaRequestHeaders {
		if value := r.Header.Get(name); value != "" {
			headers[name] = value
		}
	}
	resp, err := h.inspiration.do(r.Context(), inspirationRequest{method: r.Method, subpath: subpath, headers: headers}, caller)
	if err != nil {
		slog.Warn("inspiration: media upstream failed", "path", subpath, "error", err)
		writeError(w, http.StatusBadGateway, "inspiration library unavailable")
		return
	}
	defer resp.Body.Close()
	copyInspirationHeaders(w.Header(), resp.Header, inspirationMediaResponseHeaders)
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(resp.StatusCode)
	if _, err := io.Copy(w, resp.Body); err != nil {
		// The status is sent; a client that seeked away mid-stream is routine.
		slog.Debug("inspiration: media stream ended early", "path", subpath, "error", err)
	}
}

func copyInspirationHeaders(dst, src http.Header, names []string) {
	for _, name := range names {
		if values := src.Values(name); len(values) > 0 {
			dst[name] = values
		}
	}
}
