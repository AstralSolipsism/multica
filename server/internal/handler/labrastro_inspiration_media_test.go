package handler

import (
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/cors"
	"github.com/golang-jwt/jwt/v5"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/testutil"
)

const (
	inspirationMediaPath = "/api/inspiration/items/douyin/abc/media/audio"
	inspirationMediaKB   = "/v1/inspiration/items/douyin/abc/media/audio"
	inspirationMediaKey  = "kb/items/douyin/abc/audio-0123456789ab.m4a"
)

// inspirationMediaMeta is what kb's /meta answers for the fixture's variant.
type inspirationMediaMeta struct {
	status int
	body   string
}

func syncedInspirationMeta() inspirationMediaMeta {
	return inspirationMediaMeta{http.StatusOK, `{"available":true,"s3_synced":true,"object_key":"` + inspirationMediaKey + `","content_type":"audio/mp4"}`}
}

func inspirationMediaSessionToken(t *testing.T, userID string, ttl time.Duration) string {
	t.Helper()
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub": userID, "exp": time.Now().Add(ttl).Unix(),
	}).SignedString(auth.JWTSecret())
	if err != nil {
		t.Fatalf("sign media session: %v", err)
	}
	return token
}

// inspirationMediaFixture is the proxy fixture under a healthy dynamic edge,
// with kb answering /meta from meta and streaming the fixture's bytes.
type inspirationMediaFixture struct {
	*inspirationFixture
	edge   *edgeTestEnv
	signer *auth.CloudFrontSigner
	meta   inspirationMediaMeta
}

func newInspirationMediaFixture(t *testing.T) *inspirationMediaFixture {
	t.Helper()
	edge := withAttachmentEdge(t)
	edge.writeState(t, "up")
	f := &inspirationMediaFixture{inspirationFixture: newInspirationFixture(t), edge: edge}
	f.signer = f.h.CFSigner
	f.reset(t)
	return f
}

// reset restores a healthy edge and a synced variant for the next case.
func (f *inspirationMediaFixture) reset(t *testing.T) {
	t.Helper()
	f.edge.writeState(t, "up")
	f.meta = syncedInspirationMeta()
	f.h.CFSigner = f.signer
	f.h.inspiration.urlOnly, f.h.inspiration.edgePrefix = true, "kb-media"
	f.kb.setAnswer(func(call inspirationKBCall) (int, http.Header, string) {
		switch call.Path {
		case inspirationMediaKB + "/meta":
			return f.meta.status, http.Header{"Content-Type": {"application/json"}}, f.meta.body
		case inspirationMediaKB:
		default:
			return http.StatusNotFound, http.Header{"Content-Type": {"application/json"}}, `{"code":"item_not_found"}`
		}
		header := http.Header{"Content-Type": {"audio/mp4"}, "Accept-Ranges": {"bytes"}, "X-Kb-Extra": {"not forwarded"}}
		if call.Header.Get("Range") == "bytes=2-5" {
			header.Set("Content-Range", "bytes 2-5/10")
			header.Set("Content-Length", "4")
			return http.StatusPartialContent, header, "2345"
		}
		header.Set("Content-Length", "10")
		return http.StatusOK, header, "0123456789"
	})
}

// rangeRequest asks for bytes 2-5 of the fixture's audio as a player would.
func (f *inspirationMediaFixture) rangeRequest(t *testing.T, query string) *testutil.Response {
	t.Helper()
	req := newRequestAs(f.member, http.MethodGet, inspirationMediaPath+query, nil)
	req.Header.Set("Range", "bytes=2-5")
	req.Header.Set("If-Range", `"abc"`)
	return f.call(t, req)
}

func TestInspirationMedia_CommentVariantsUseEdgeAndStreamFallback(t *testing.T) {
	f := newInspirationMediaFixture(t)
	for _, size := range []string{"thumb", "display"} {
		variant := "comment-" + strings.Repeat("a", 64) + "-" + size
		path := "/items/douyin/abc/media/" + variant
		key := "kb/items/douyin/abc/" + variant + ".webp"
		f.kb.setAnswer(func(call inspirationKBCall) (int, http.Header, string) {
			switch call.Path {
			case "/v1/inspiration" + path + "/meta":
				return http.StatusOK, nil, `{"available":true,"s3_synced":true,"object_key":"` + key + `","content_type":"image/webp"}`
			case "/v1/inspiration" + path:
				return http.StatusOK, http.Header{"Content-Type": {"image/webp"}}, size
			}
			return http.StatusNotFound, nil, ""
		})
		resp := f.human(t, f.member, http.MethodGet, "/api/inspiration"+path, nil).Want(http.StatusFound)
		requireEdgeSignedURL(t, resp.Header().Get("Location"), edgeTestDefaultHost, "/kb-media/"+key)
		res := f.human(t, f.member, http.MethodGet, "/api/inspiration"+path+"?fallback=1", nil).Want(http.StatusOK)
		if res.Text() != size || res.Header().Get("Content-Type") != "image/webp" {
			t.Fatalf("wrong %s stream: %s %v", size, res.Text(), res.Header())
		}
	}
}

func TestInspirationMedia_EdgeUpRedirectsToSignedURL(t *testing.T) {
	f := newInspirationMediaFixture(t)
	resp := f.human(t, f.member, http.MethodGet, inspirationMediaPath, nil).Want(http.StatusFound)
	requireEdgeSignedURL(t, resp.Header().Get("Location"), edgeTestDefaultHost, "/kb-media/"+inspirationMediaKey)
	if resp.Header().Get("Set-Cookie") != "" {
		t.Fatalf("the redirect set a cookie: %v", resp.Header().Values("Set-Cookie"))
	}
	if got := resp.Header().Get("Cache-Control"); got != "private, max-age=300" {
		t.Fatalf("Cache-Control = %q, want private, max-age=300", got)
	}
	if got := resp.Header().Get("Vary"); got != "Cookie, Authorization, X-Workspace-Slug, X-Workspace-ID" {
		t.Fatalf("Vary = %q, want identity and both workspace selectors", got)
	}
	calls := f.kb.recorded()
	if len(calls) != 1 || calls[0].Method != http.MethodGet || calls[0].Path != inspirationMediaKB+"/meta" {
		t.Fatalf("kb calls = %+v, want only the placement lookup", calls)
	}
	if h := calls[0].Header; h.Get("Authorization") != "Bearer kb_service_token" || h.Get("X-KB-Caller-User-ID") != f.member || h.Get("X-KB-Caller-Role") != "member" || h.Get("X-KB-Actor") != "human:"+f.member {
		t.Fatalf("placement lookup headers = %v", h)
	}
	if len(f.updates) != 0 {
		t.Fatalf("a media read published %+v", f.updates)
	}

	// A URL prefix takes the place of the bucket name on the edge.
	f.h.inspiration.edgePrefix = "edge-media/kb"
	resp = f.human(t, f.member, http.MethodGet, inspirationMediaPath, nil).Want(http.StatusFound)
	requireEdgeSignedURL(t, resp.Header().Get("Location"), edgeTestDefaultHost, "/edge-media/kb/"+inspirationMediaKey)
	f.h.inspiration.edgePrefix = "kb-media"

	// The host the state file names wins over the configured one.
	f.edge.writeState(t, "up "+edgeTestAltHost)
	resp = f.human(t, f.member, http.MethodGet, inspirationMediaPath, nil).Want(http.StatusFound)
	requireEdgeSignedURL(t, resp.Header().Get("Location"), edgeTestAltHost, "/kb-media/"+inspirationMediaKey)
}

func TestInspirationMedia_RedirectCacheKeyFollowsAuthAndWorkspaceResolution(t *testing.T) {
	f := newInspirationMediaFixture(t)
	router := chi.NewRouter()
	f.h.RegisterLabrastroInspirationRoutes(router)
	handler := cors.Handler(cors.Options{
		AllowedOrigins:   []string{"https://app.example.com", "https://admin.example.com"},
		AllowedMethods:   []string{http.MethodGet},
		AllowCredentials: true,
	})(middleware.Auth(f.h.Queries, nil, f.h.CFSigner)(router))
	cookieToken := inspirationMediaSessionToken(t, f.member, auth.AuthRenewThreshold()*2)
	bearerToken := inspirationMediaSessionToken(t, f.admin, auth.AuthRenewThreshold()*2)
	workspace, err := f.h.Queries.GetWorkspace(t.Context(), parseUUID(f.WorkspaceID))
	if err != nil {
		t.Fatalf("load workspace: %v", err)
	}

	request := func() *http.Request {
		req := newRequest(http.MethodGet, inspirationMediaPath, nil)
		req.Header.Set("Origin", "https://app.example.com")
		req.Header.Set("X-Workspace-ID", f.WorkspaceID)
		req.AddCookie(&http.Cookie{Name: auth.AuthCookieName, Value: cookieToken})
		return req
	}
	cacheKey := func(req *http.Request, vary string) string {
		var key strings.Builder
		for _, name := range strings.Split(vary, ", ") {
			key.WriteString(name)
			key.WriteByte('=')
			key.WriteString(req.Header.Get(name))
			key.WriteByte('\n')
		}
		return key.String()
	}
	call := func(req *http.Request, wantUser string) (string, string) {
		t.Helper()
		before := len(f.kb.recorded())
		resp := testutil.Call(t, handler.ServeHTTP, req).Want(http.StatusFound)
		if got := resp.Header().Get("Cache-Control"); got != "private, max-age=300" {
			t.Fatalf("Cache-Control = %q", got)
		}
		if got := resp.Header().Values("Set-Cookie"); len(got) != 0 {
			t.Fatalf("cacheable redirect Set-Cookie = %q", got)
		}
		var varyFields []string
		for _, value := range resp.Header().Values("Vary") {
			for _, field := range strings.Split(value, ",") {
				field = strings.TrimSpace(field)
				if field != "" && !slices.Contains(varyFields, field) {
					varyFields = append(varyFields, field)
				}
			}
		}
		slices.Sort(varyFields)
		wantVary := []string{"Authorization", "Cookie", "Origin", "X-Workspace-ID", "X-Workspace-Slug"}
		if !slices.Equal(varyFields, wantVary) {
			t.Fatalf("Vary fields = %q, want %q", varyFields, wantVary)
		}
		vary := strings.Join(varyFields, ", ")
		calls := f.kb.recorded()
		if len(calls) != before+1 || calls[before].Header.Get("X-KB-Caller-User-ID") != wantUser || calls[before].Header.Get("X-KB-Workspace-ID") != f.WorkspaceID {
			t.Fatalf("resolved caller = %+v, want user %s in workspace %s", calls[before:], wantUser, f.WorkspaceID)
		}
		return cacheKey(req, vary), vary
	}

	baseReq := request()
	baseKey, baseVary := call(baseReq, f.member)
	repeatKey, repeatVary := call(request(), f.member)
	if repeatKey != baseKey || repeatVary != baseVary {
		t.Fatal("the same cookie session, origin, and workspace must retain the redirect cache key")
	}
	otherOriginReq := request()
	otherOriginReq.Header.Set("Origin", "https://admin.example.com")
	otherOriginKey, _ := call(otherOriginReq, f.member)
	if otherOriginKey == baseKey {
		t.Fatal("a different allowed origin must not share the redirect cache key")
	}

	bearerReq := request()
	bearerReq.Header.Set("Authorization", "Bearer "+bearerToken)
	bearerKey, _ := call(bearerReq, f.admin)
	if bearerKey == baseKey {
		t.Fatal("Bearer overriding the cookie identity must change the redirect cache key")
	}

	slugReq := request()
	slugReq.Header.Set("X-Workspace-Slug", workspace.Slug)
	slugReq.Header.Set("X-Workspace-ID", "00000000-0000-0000-0000-000000000000")
	slugKey, _ := call(slugReq, f.member)
	if slugKey == baseKey {
		t.Fatal("switching workspace selection from ID to higher-priority slug must change the redirect cache key")
	}
}

// The redirect goes through the same Auth and CDN middleware as production;
// only the ordinary API probe may carry their renewal cookies.
func TestInspirationMedia_RedirectDropsRenewalAndCloudFrontCookies(t *testing.T) {
	f := newInspirationMediaFixture(t)
	router := chi.NewRouter()
	f.h.RegisterLabrastroInspirationRoutes(router)
	router.Get("/api/renewal-probe", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	handler := middleware.Auth(f.h.Queries, nil, f.h.CFSigner)(
		middleware.RefreshCloudFrontCookies(f.h.CFSigner)(router),
	)
	request := func(path string) *http.Request {
		req := newRequest(http.MethodGet, path, nil)
		req.Header.Set("X-Workspace-ID", f.WorkspaceID)
		req.AddCookie(&http.Cookie{
			Name:  auth.AuthCookieName,
			Value: inspirationMediaSessionToken(t, f.member, auth.AuthRenewThreshold()/2),
		})
		return req
	}

	resp := testutil.Call(t, handler.ServeHTTP, request(inspirationMediaPath)).Want(http.StatusFound)
	if got := resp.Header().Values("Set-Cookie"); len(got) != 0 {
		t.Fatalf("media redirect set renewal cookies: %v", got)
	}

	other := testutil.Call(t, handler.ServeHTTP, request("/api/renewal-probe")).Want(http.StatusOK)
	var authRenewed, cloudFrontRenewed bool
	for _, cookie := range other.Result().Cookies() {
		authRenewed = authRenewed || cookie.Name == auth.AuthCookieName
		cloudFrontRenewed = cloudFrontRenewed || cookie.Name == "CloudFront-Policy"
	}
	if !authRenewed || !cloudFrontRenewed {
		t.Fatalf("ordinary API renewal changed: auth renewed = %v, CloudFront renewed = %v", authRenewed, cloudFrontRenewed)
	}
}

// Every way the edge can be unavailable, unknown or declined ends in the
// stream from kb, with the client's range exchange intact.
func TestInspirationMedia_FallsBackToStream(t *testing.T) {
	f := newInspirationMediaFixture(t)
	// lookups is how many /meta calls kb sees before the stream: an edge that
	// is off or down is decided without asking, a variant that is not synced
	// is learned from the lookup.
	for _, tc := range []struct {
		name    string
		query   string
		lookups int
		cause   func(t *testing.T)
	}{
		{"edge down", "", 0, func(t *testing.T) { f.edge.writeState(t, "down") }},
		{"edge state file missing", "", 0, func(t *testing.T) {
			if err := os.Remove(f.edge.path); err != nil {
				t.Fatalf("remove edge state: %v", err)
			}
		}},
		{"edge state file stale", "", 0, func(t *testing.T) {
			stale := f.edge.now.Add(-2 * time.Minute)
			if err := os.Chtimes(f.edge.path, stale, stale); err != nil {
				t.Fatalf("backdate edge state: %v", err)
			}
		}},
		{"not synced to object storage", "", 1, func(t *testing.T) {
			f.meta.body = `{"available":true,"s3_synced":false,"object_key":"","content_type":"audio/mp4"}`
		}},
		{"no object key", "", 1, func(t *testing.T) {
			f.meta.body = `{"available":true,"s3_synced":true,"object_key":"","content_type":"audio/mp4"}`
		}},
		{"placement lookup fails", "", 1, func(t *testing.T) {
			f.meta.status, f.meta.body = http.StatusInternalServerError, `{"code":"boom"}`
		}},
		{"player asked for the fallback", "?fallback=1", 0, func(*testing.T) {}},
		{"cookie domain configured", "", 0, func(t *testing.T) { f.h.inspiration.urlOnly = false }},
		{"no bucket", "", 0, func(t *testing.T) { f.h.inspiration.edgePrefix = "" }},
		{"no signer", "", 0, func(t *testing.T) { f.h.CFSigner = nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.reset(t)
			tc.cause(t)
			before := len(f.kb.recorded())
			resp := f.rangeRequest(t, tc.query).Want(http.StatusPartialContent)
			if resp.Text() != "2345" {
				t.Fatalf("body = %q, want the requested bytes", resp.Text())
			}
			for header, want := range map[string]string{"Content-Range": "bytes 2-5/10", "Accept-Ranges": "bytes", "Content-Type": "audio/mp4", "Content-Length": "4", "X-Accel-Buffering": "no"} {
				if got := resp.Header().Get(header); got != want {
					t.Errorf("%s = %q, want %q", header, got, want)
				}
			}
			if resp.Header().Get("Location") != "" || resp.Header().Get("X-Kb-Extra") != "" {
				t.Fatalf("stream response headers = %v, want neither a redirect nor kb's private headers", resp.Header())
			}
			calls := f.kb.recorded()
			stream := calls[len(calls)-1]
			if stream.Path != inspirationMediaKB || stream.Query != "" || stream.Header.Get("Range") != "bytes=2-5" || stream.Header.Get("If-Range") != `"abc"` ||
				stream.Header.Get("Authorization") != "Bearer kb_service_token" || stream.Header.Get("X-KB-Caller-User-ID") != f.member {
				t.Fatalf("stream request = %+v, want the client's range as the member", stream)
			}
			if want := before + tc.lookups + 1; len(calls) != want {
				t.Fatalf("kb calls = %+v, want %d placement lookups then the stream", calls, tc.lookups)
			}
		})
	}
}

func TestInspirationMedia_ServesTheWholeVariantWithoutARange(t *testing.T) {
	f := newInspirationMediaFixture(t)
	f.edge.writeState(t, "down")
	resp := f.human(t, f.member, http.MethodGet, inspirationMediaPath, nil).Want(http.StatusOK)
	if resp.Text() != "0123456789" || resp.Header().Get("Content-Length") != "10" || resp.Header().Get("Accept-Ranges") != "bytes" || resp.Header().Get("X-Accel-Buffering") != "no" {
		t.Fatalf("full response: status %d, headers %v, body %q", resp.Code, resp.Header(), resp.Text())
	}
	if last := f.kb.recorded()[0]; last.Header.Get("Range") != "" {
		t.Fatalf("stream request carried a range: %+v", last)
	}
}

// kb's visibility verdict stands: a 403 or 404 from the placement lookup is
// the client's answer, and the bytes are never asked for.
func TestInspirationMedia_KbRefusalIsPassedThrough(t *testing.T) {
	f := newInspirationMediaFixture(t)
	for _, tc := range []struct {
		status int
		body   string
	}{
		{http.StatusNotFound, `{"code":"item_not_found"}`},
		{http.StatusForbidden, `{"code":"forbidden"}`},
	} {
		f.reset(t)
		f.meta.status, f.meta.body = tc.status, tc.body
		before := len(f.kb.recorded())
		resp := f.human(t, f.member, http.MethodGet, inspirationMediaPath, nil).Want(tc.status)
		if resp.Text() != tc.body || resp.Header().Get("Location") != "" {
			t.Fatalf("status %d: headers %v, body %q, want kb's refusal as-is", tc.status, resp.Header(), resp.Text())
		}
		if calls := f.kb.recorded(); len(calls) != before+1 || calls[before].Path != inspirationMediaKB+"/meta" {
			t.Fatalf("kb calls = %+v, want only the placement lookup", calls)
		}
	}
}

func TestInspirationMedia_RefusesBeforeAskingKb(t *testing.T) {
	f := newInspirationMediaFixture(t)
	f.human(t, f.guest, http.MethodGet, inspirationMediaPath, nil).Want(http.StatusForbidden)
	f.human(t, f.outsider, http.MethodGet, inspirationMediaPath, nil).Want(http.StatusForbidden)
	if calls := f.kb.recorded(); len(calls) != 0 {
		t.Fatalf("kb was asked: %+v", calls)
	}
	f.h.inspiration = nil
	if got := f.human(t, f.member, http.MethodGet, inspirationMediaPath, nil).Want(http.StatusForbidden).Map(); got["code"] != "inspiration_not_configured" {
		t.Fatalf("unconfigured media: %v", got)
	}
	if got := f.human(t, f.member, http.MethodGet, "/api/inspiration/status", nil).Want(http.StatusForbidden).Map(); got["code"] != "inspiration_not_configured" {
		t.Fatalf("unconfigured proxy: %v", got)
	}
}

// An explicitly empty KB_MEDIA_EDGE_BUCKET turns the edge off even beside a
// URL prefix: under a healthy edge the request skips the placement lookup
// and the player's range is answered from the stream.
func TestInspirationMedia_EmptyBucketTurnsTheEdgeOff(t *testing.T) {
	f := newInspirationMediaFixture(t)
	t.Setenv("KB_API_BASE_URL", f.kb.srv.URL)
	t.Setenv("KB_API_SERVICE_TOKEN", "kb_service_token")
	t.Setenv("KB_MEDIA_EDGE_BUCKET", "")
	t.Setenv("KB_MEDIA_EDGE_URL_PREFIX", "/edge-media/kb")
	t.Setenv("COOKIE_DOMAIN", "")
	f.h.inspiration = newInspirationProxyFromEnv()

	resp := f.rangeRequest(t, "").Want(http.StatusPartialContent)
	if resp.Text() != "2345" || resp.Header().Get("Content-Range") != "bytes 2-5/10" || resp.Header().Get("Location") != "" {
		t.Fatalf("status %d, headers %v, body %q, want the range from the stream and no redirect", resp.Code, resp.Header(), resp.Text())
	}
	if calls := f.kb.recorded(); len(calls) != 1 || calls[0].Path != inspirationMediaKB || calls[0].Header.Get("Range") != "bytes=2-5" {
		t.Fatalf("kb calls = %+v, want the range streamed with no placement lookup", calls)
	}
}

// A media path chi's exact route does not catch (a trailing slash, a `..`)
// lands on the JSON proxy, which hands it back: the same placement decision
// and the same range handling, never the whole file read into memory.
func TestInspirationMedia_OddSpellingsTakeTheMediaDoor(t *testing.T) {
	f := newInspirationMediaFixture(t)
	for _, path := range []string{
		inspirationMediaPath + "/",
		"/api/inspiration/x/.." + inspirationMediaPath[len("/api/inspiration"):],
	} {
		resp := f.human(t, f.member, http.MethodGet, path, nil).Want(http.StatusFound)
		requireEdgeSignedURL(t, resp.Header().Get("Location"), edgeTestDefaultHost, "/kb-media/"+inspirationMediaKey)
		req := newRequestAs(f.member, http.MethodGet, path+"?fallback=1", nil)
		req.Header.Set("Range", "bytes=2-5")
		if resp := f.call(t, req); resp.Code != http.StatusPartialContent || resp.Text() != "2345" || resp.Header().Get("Content-Range") != "bytes 2-5/10" {
			t.Fatalf("%s: status %d, headers %v, body %q, want the range from the stream", path, resp.Code, resp.Header(), resp.Text())
		}
	}
	var paths []string
	for _, call := range f.kb.recorded() {
		paths = append(paths, call.Path)
	}
	if want := []string{inspirationMediaKB + "/meta", inspirationMediaKB, inspirationMediaKB + "/meta", inspirationMediaKB}; !slices.Equal(paths, want) {
		t.Fatalf("kb paths = %v, want a placement lookup then a stream per spelling", paths)
	}
}

// chi matches the media route on the raw path, so a path that names the
// route only through `..` and an encoded slash decodes to something else
// entirely: here the admin-only review list. It is not a media request.
func TestInspirationMedia_PathThatOnlyMatchedThroughDotsIsNotFound(t *testing.T) {
	f := newInspirationMediaFixture(t)
	f.human(t, f.member, http.MethodGet, "/api/inspiration/items/..%2Freview/decide/media/..%2F..", nil).Want(http.StatusNotFound)
	if calls := f.kb.recorded(); len(calls) != 0 {
		t.Fatalf("kb was asked: %+v", calls)
	}
}

func TestInspirationProxy_TransportPoolSettings(t *testing.T) {
	t.Setenv("KB_API_BASE_URL", "https://kb.example.com")
	t.Setenv("KB_API_SERVICE_TOKEN", "kb_service_token")
	proxy := newInspirationProxyFromEnv()
	transport, ok := proxy.client.Transport.(*http.Transport)
	if !ok || transport == http.DefaultTransport {
		t.Fatalf("transport = %T %p, want a clone of http.DefaultTransport", proxy.client.Transport, proxy.client.Transport)
	}
	if transport.MaxIdleConns != 128 || transport.MaxIdleConnsPerHost != 64 {
		t.Fatalf("idle pool = (%d, %d), want (128, 64)", transport.MaxIdleConns, transport.MaxIdleConnsPerHost)
	}
}

// The /meta route goes through the generic proxy as any other JSON route,
// and an id that needed encoding reaches kb decoded, as its own routing
// expects it.
func TestInspirationProxy_MetaRouteAndEncodedIDs(t *testing.T) {
	f := newInspirationMediaFixture(t)
	f.human(t, f.member, http.MethodGet, inspirationMediaPath+"/meta", nil).Want(http.StatusOK)
	resp := f.human(t, f.member, http.MethodGet, "/api/inspiration/items/douyin/%E4%B8%AD/media/cover", nil).Want(http.StatusNotFound)
	if resp.Text() != `{"code":"item_not_found"}` {
		t.Fatalf("unknown item: %s", resp.Text())
	}
	calls := f.kb.recorded()
	if len(calls) != 2 || calls[0].Path != inspirationMediaKB+"/meta" || calls[1].Path != "/v1/inspiration/items/douyin/中/media/cover/meta" {
		t.Fatalf("kb calls = %+v, want the meta route, then the decoded id's placement lookup", calls)
	}
}
