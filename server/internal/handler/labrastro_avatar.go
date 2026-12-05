package handler

import (
	"strings"
)

// avatarProxyMaxAge is the cache lifetime for a proxied avatar body. Avatars
// are immutable per key (every upload mints a fresh UUIDv7 key), so this is
// only bounded by how quickly a re-upload should win; revalidation is cheap
// because If-None-Match hits answer 304 without reading storage.
const avatarProxyMaxAge = 86400

// avatarETag is the entity tag for a proxied avatar body. Every upload mints
// a fresh UUIDv7 key, so the key — through its HMAC, already exposed in the
// URL path — identifies an immutable body without reading it.
func avatarETag(key string) string {
	return `"` + signAvatarKey(key) + `"`
}

// ifNoneMatch reports whether an If-None-Match header value matches etag.
// Handles "*" and comma-separated lists, comparing weakly (RFC 9110 §8.8.3):
// a W/ prefix on either side is ignored, so an intermediary that weakened our
// strong tag still hits the 304 path and a weak tag matches unweakened.
func ifNoneMatch(header, etag string) bool {
	weak := func(tag string) string { return strings.TrimPrefix(strings.TrimSpace(tag), "W/") }
	if header == "" || weak(etag) == "" {
		return false
	}
	if strings.TrimSpace(header) == "*" {
		return true
	}
	for _, tag := range strings.Split(header, ",") {
		if weak(tag) == weak(etag) {
			return true
		}
	}
	return false
}
