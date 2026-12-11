package handler

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func searchIndexSnapshotPage(t *testing.T, wsID, ifNoneMatch string) *httptest.ResponseRecorder {
	t.Helper()
	req := searchIndexRequest(http.MethodGet, "/api/search-index/snapshot", wsID, nil)
	req.Header.Set("If-None-Match", ifNoneMatch)
	w := httptest.NewRecorder()
	testHandler.GetSearchIndexSnapshot(w, req)
	return w
}

// TestGetSearchIndexSnapshot_ETagConditionalCache — an unchanged page answers
// a weak, strong, or listed If-None-Match with 304 and no body, and a page
// whose data changed gets a new ETag (OL-1578).
func TestGetSearchIndexSnapshot_ETagConditionalCache(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	wsID := searchIndexWorkspace(t, "SET")
	issue := dbfx.Issue(t, "Conditional issue", testutil.Cols{"workspace_id": wsID})
	comment := dbfx.Comment(t, issue, "conditional comment", testutil.Cols{"workspace_id": wsID})

	first := searchIndexSnapshotPage(t, wsID, "")
	etag := first.Header().Get("ETag")
	if first.Code != http.StatusOK || first.Body.Len() == 0 || !strings.HasPrefix(etag, `W/"`) {
		t.Fatalf("first page: status = %d, body = %d bytes, ETag = %q", first.Code, first.Body.Len(), etag)
	}
	if cc, vary := first.Header().Get("Cache-Control"), first.Header().Get("Vary"); cc != "private, no-cache" || !strings.Contains(vary, "X-Workspace-ID") {
		t.Fatalf("Cache-Control = %q, Vary = %q", cc, vary)
	}

	for _, header := range []string{etag, strings.TrimPrefix(etag, "W/"), `"stale", ` + etag} {
		w := searchIndexSnapshotPage(t, wsID, header)
		if w.Code != http.StatusNotModified || w.Body.Len() != 0 {
			t.Fatalf("If-None-Match %q: status = %d, body = %q, want 304 with no body", header, w.Code, w.Body.String())
		}
		if got, cc := w.Header().Get("ETag"), w.Header().Get("Cache-Control"); got != etag || cc != "private, no-cache" {
			t.Fatalf("If-None-Match %q: ETag = %q, Cache-Control = %q, want %q and private, no-cache", header, got, cc, etag)
		}
	}

	dbfx.Exec(t, `UPDATE comment SET content = 'edited comment' WHERE id = $1`, comment)
	changed := searchIndexSnapshotPage(t, wsID, etag)
	newETag := changed.Header().Get("ETag")
	if changed.Code != http.StatusOK || newETag == etag {
		t.Fatalf("after a data change: status = %d, ETag = %q, want 200 and a new ETag", changed.Code, newETag)
	}
	if w := searchIndexSnapshotPage(t, wsID, newETag); w.Code != http.StatusNotModified {
		t.Fatalf("new ETag: status = %d, want 304", w.Code)
	}
}

// TestSearchIndex_ETagIgnoresCommentOrder — the comments query has no ORDER
// BY, so a page must hash the same whatever order it reads in.
func TestSearchIndex_ETagIgnoresCommentOrder(t *testing.T) {
	page := SearchIndexSnapshotResponse{Comments: []SearchIndexComment{{ID: "b"}, {ID: "a"}}}
	etag := func() string {
		w := httptest.NewRecorder()
		writeSearchIndexSnapshot(w, newRequest(http.MethodGet, "/", nil), page)
		return w.Header().Get("ETag")
	}
	first := etag()
	slices.Reverse(page.Comments)
	if second := etag(); second != first {
		t.Fatalf("ETag changed with comment order: %q vs %q", second, first)
	}
}
