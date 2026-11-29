package handler

import (
	"net/http"
	"testing"
)

// TestServeAvatar_ETagConditionalShortCircuit — the proxy path answers a
// matching If-None-Match with 304 and must not read the object from storage
// at all: that is the whole point of the ETag on an immutable body. Covers
// single tags, weak (W/) tags, comma-separated lists, and *.
func TestServeAvatar_ETagConditionalShortCircuit(t *testing.T) {
	store := &mockStorage{}
	withAvatarStorage(t, store, "")
	testHandler.cfg.AttachmentDownloadMode = "proxy"
	key := seedAvatarObject(t, avatarObjectOpts{})
	store.put(key, []byte("PNGBYTES"))
	etag := avatarETag(key)

	for _, header := range []string{
		etag,
		"W/" + etag,
		`"other", ` + etag,
		"W/" + etag + `, "other"`,
		"*",
	} {
		w := serveAvatarRequestWithHeaders(t, signAvatarKey(key), key, map[string]string{"If-None-Match": header})
		if w.Code != http.StatusNotModified {
			t.Errorf("If-None-Match %q: status = %d, want 304", header, w.Code)
		}
		if w.Body.Len() != 0 {
			t.Errorf("If-None-Match %q: body = %q, want empty", header, w.Body.String())
		}
		if got := w.Header().Get("ETag"); got != etag {
			t.Errorf("If-None-Match %q: ETag = %q, want %q", header, got, etag)
		}
		if got := w.Header().Get("Cache-Control"); got != "private, max-age=86400" {
			t.Errorf("If-None-Match %q: Cache-Control = %q, want a 24h private max-age", header, got)
		}
	}
	if getReader, _ := store.streamCopyCalls(); getReader != 0 {
		t.Fatalf("GetReader called %d times on 304 path, want 0", getReader)
	}
}

// TestServeAvatar_ETagMismatchStreamsBody — a stale or unrelated If-None-Match
// must fall through to a normal 200 with the body.
func TestServeAvatar_ETagMismatchStreamsBody(t *testing.T) {
	store := &mockStorage{}
	withAvatarStorage(t, store, "")
	testHandler.cfg.AttachmentDownloadMode = "proxy"
	key := seedAvatarObject(t, avatarObjectOpts{})
	store.put(key, []byte("PNGBYTES"))

	for _, header := range []string{"", `"stale"`, "W/\"stale\"", `"a", "b"`} {
		w := serveAvatarRequestWithHeaders(t, signAvatarKey(key), key, map[string]string{"If-None-Match": header})
		if w.Code != http.StatusOK {
			t.Errorf("If-None-Match %q: status = %d, want 200", header, w.Code)
		}
		if w.Body.String() != "PNGBYTES" {
			t.Errorf("If-None-Match %q: body = %q, want the stored object", header, w.Body.String())
		}
	}
}

// ---------------------------------------------------------------------------
// Authorization boundary (MUL-5393 review)
// ---------------------------------------------------------------------------
//
// Naming a storage object is not permission to publish it. These cover the
// reproduced escalation: a private image attached to an issue must not become
// a permanently public, unauthenticated avatar link — on the read side or the
// write side, in this workspace or any other.
