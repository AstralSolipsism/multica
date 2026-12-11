package handler

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
)

// writeSearchIndexSnapshot serves a snapshot page with a weak ETag and private
// revalidation caching (OL-1578). A workspace page can reach several MB, and
// the client's HTTP cache re-requests it with If-None-Match, so an unchanged
// page answers 304 without the body.
func writeSearchIndexSnapshot(w http.ResponseWriter, r *http.Request, resp SearchIndexSnapshotResponse) {
	// ListSearchIndexCommentsByIssues has no ORDER BY, so the row order is not
	// stable across requests; sorting keeps an unchanged page byte-identical.
	slices.SortFunc(resp.Comments, func(a, b SearchIndexComment) int { return strings.Compare(a.ID, b.ID) })

	// Same bytes as writeJSON, so the ETag covers exactly what it would send.
	body, err := json.Marshal(resp)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to encode response")
		return
	}
	body = append(body, '\n')
	// Weak: gzip and identity representations of one page must share a tag.
	etag := fmt.Sprintf(`W/"%x"`, sha256.Sum256(body))

	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("ETag", etag)
	// The same URL answers per viewer and per workspace; Add keeps CORS's
	// Vary: Origin.
	w.Header().Add("Vary", "Authorization, Cookie, X-Workspace-Slug, X-Workspace-ID")
	if ifNoneMatch(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}
