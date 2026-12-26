package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util/secretbox"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// withQuotaSourceBox installs a deterministic encryption box on a handler
// copy and returns it.
func withQuotaSourceBox(t *testing.T) *Handler {
	t.Helper()
	box, err := secretbox.New([]byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	h := *testHandler
	h.QuotaSourceBox = box
	return &h
}

// quotaSourceRequest builds an /api/me/quota-sources request for userID.
func quotaSourceRequest(method, path, userID string, body any) *http.Request {
	var req *http.Request
	if body != nil {
		raw, _ := json.Marshal(body)
		req = httptest.NewRequest(method, path, strings.NewReader(string(raw)))
		req.Header.Set("Content-Type", "application/json")
	} else {
		req = httptest.NewRequest(method, path, nil)
	}
	req.Header.Set("X-User-ID", userID)
	// id path param
	if parts := strings.Split(path, "/"); len(parts) >= 5 {
		req = withURLParam(req, "id", parts[4])
	}
	return req
}

// glmOKServer answers a passing GLM probe.
func glmOKServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"code":200,"success":true,"data":{"limits":[{"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":12,"nextResetTime":1790000000000}],"level":"max"}}`))
	}))
	t.Cleanup(srv.Close)
	return srv
}

const quotaSourceOtherUser = "00000000-0000-0000-0000-00000000face"

// Round-trip: create (probe passes) → list → patch visibility → refresh
// cooldown → delete. The probe never persists on failure.
func TestQuotaSourceLifecycle(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := withQuotaSourceBox(t)
	srv := glmOKServer(t)

	create := map[string]any{
		"kind": "glm", "name": "智谱 Max 主力号",
		"credential": "sk-test-key-123456",
		"base_url":   srv.URL,
	}
	// base_url host is the loopback test server: bypass the public-internet
	// policy the way plugin tests do, by registering it as a dev origin.
	t.Setenv("MULTICA_PLUGIN_DEV_ORIGINS", srv.URL)

	var created struct {
		ID             string                     `json:"id"`
		Kind           string                     `json:"kind"`
		CredentialHint string                     `json:"credential_hint"`
		Quota          *protocol.RuntimePlanQuota `json:"quota"`
	}
	resp := testutil.Call(t, h.CreateQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources", testUserID, create)).Want(http.StatusCreated)
	if err := json.Unmarshal([]byte(resp.Text()), &created); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if created.ID == "" || created.Kind != "glm" {
		t.Fatalf("created = %+v", created)
	}
	// Hint is the last 4 of the credential; the credential itself never
	// appears anywhere in the response.
	if created.CredentialHint != "3456" {
		t.Fatalf("credential_hint = %q, want 3456", created.CredentialHint)
	}
	if strings.Contains(resp.Text(), "sk-test-key-123456") {
		t.Fatal("credential plaintext leaked in response")
	}
	if created.Quota == nil || len(created.Quota.Windows) != 1 {
		t.Fatalf("probe snapshot missing: %+v", created.Quota)
	}
	t.Cleanup(func() {
		testutil.Call(t, h.DeleteQuotaSource, quotaSourceRequest(http.MethodDelete, "/api/me/quota-sources/"+created.ID, testUserID, nil))
	})

	// Owner list contains it.
	list := struct {
		EncryptionConfigured bool `json:"encryption_configured"`
		Sources              []struct {
			ID string `json:"id"`
		} `json:"sources"`
	}{}
	listResp := testutil.Call(t, h.ListQuotaSources, quotaSourceRequest(http.MethodGet, "/api/me/quota-sources", testUserID, nil)).Want(http.StatusOK)
	if err := json.Unmarshal([]byte(listResp.Text()), &list); err != nil {
		t.Fatal(err)
	}
	if !list.EncryptionConfigured || len(list.Sources) == 0 {
		t.Fatalf("list = %+v", list)
	}

	// Non-owner cannot see or mutate it: 404 across the board.
	other := quotaSourceRequest(http.MethodGet, "/api/me/quota-sources", quotaSourceOtherUser, nil)
	testutil.Call(t, h.ListQuotaSources, other).Want(http.StatusOK) // own (empty) list is fine
	testutil.Call(t, h.DeleteQuotaSource, quotaSourceRequest(http.MethodDelete, "/api/me/quota-sources/"+created.ID, quotaSourceOtherUser, nil)).Want(http.StatusNotFound)
	patch := quotaSourceRequest(http.MethodPatch, "/api/me/quota-sources/"+created.ID, quotaSourceOtherUser, map[string]any{"name": "hijack"})
	testutil.Call(t, h.UpdateQuotaSource, patch).Want(http.StatusNotFound)

	// Patch visibility without touching the credential: no probe needed.
	patched := testutil.Call(t, h.UpdateQuotaSource, quotaSourceRequest(http.MethodPatch, "/api/me/quota-sources/"+created.ID, testUserID, map[string]any{"visibility": "shared"})).Want(http.StatusOK)
	if !strings.Contains(patched.Text(), `"shared"`) {
		t.Fatalf("patch response: %s", patched.Text())
	}

	// Immediate refresh hits the 30s cooldown.
	testutil.Call(t, h.RefreshQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources/"+created.ID+"/refresh", testUserID, nil)).Want(http.StatusTooManyRequests)

	// Delete succeeds; second delete 404s.
	testutil.Call(t, h.DeleteQuotaSource, quotaSourceRequest(http.MethodDelete, "/api/me/quota-sources/"+created.ID, testUserID, nil)).Want(http.StatusNoContent)
	testutil.Call(t, h.DeleteQuotaSource, quotaSourceRequest(http.MethodDelete, "/api/me/quota-sources/"+created.ID, testUserID, nil)).Want(http.StatusNotFound)
}

// A failing probe never persists the row.
func TestQuotaSourceCreateProbeFailureNoRow(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := withQuotaSourceBox(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MULTICA_PLUGIN_DEV_ORIGINS", srv.URL)

	resp := testutil.Call(t, h.CreateQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources", testUserID, map[string]any{
		"kind": "glm", "name": "bad key", "credential": "sk-wrong-key-999", "base_url": srv.URL,
	})).Want(http.StatusUnprocessableEntity)
	if !strings.Contains(resp.Text(), "invalid_credential") {
		t.Fatalf("probe failure body: %s", resp.Text())
	}
	var count int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM quota_source WHERE owner_id = $1`, testUserID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	// Other tests' rows may exist; this test's row must not. Match by name.
	var this int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM quota_source WHERE owner_id = $1 AND name = 'bad key'`, testUserID).Scan(&this); err != nil {
		t.Fatal(err)
	}
	if this != 0 {
		t.Fatalf("failed probe persisted %d rows", this)
	}
	_ = count
}

// Without the encryption key every write path refuses with 503: no
// credential may ever be stored in plaintext.
func TestQuotaSourceEncryptionGate(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := *testHandler
	h.QuotaSourceBox = nil
	testutil.Call(t, h.CreateQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources", testUserID, map[string]any{
		"kind": "glm", "name": "x", "credential": "sk-123456789012",
	})).Want(http.StatusServiceUnavailable)
}

// A refresh collects end to end: one more fetch against the registered
// endpoint, snapshot stored, error cleared, invalidation event published to
// the owner only while the source is private.
func TestQuotaSourceRefreshPublishesUpdate(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := withQuotaSourceBox(t)
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		_, _ = w.Write([]byte(`{"code":200,"success":true,"data":{"limits":[{"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":9,"nextResetTime":1790000000000}],"level":"max"}}`))
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MULTICA_PLUGIN_DEV_ORIGINS", srv.URL)

	var created struct {
		ID string `json:"id"`
	}
	resp := testutil.Call(t, h.CreateQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources", testUserID, map[string]any{
		"kind": "glm", "name": "refreshed channel", "credential": "sk-refresh-123456", "base_url": srv.URL,
	})).Want(http.StatusCreated)
	if err := json.Unmarshal([]byte(resp.Text()), &created); err != nil {
		t.Fatalf("decode: %v", err)
	}
	t.Cleanup(func() {
		testPool.Exec(context.Background(), `DELETE FROM quota_source WHERE id = $1`, created.ID)
	})

	// Force a failure state first so the refresh's success path must clear it.
	if _, err := testPool.Exec(context.Background(), `
		UPDATE quota_source
		SET snapshot = NULL, last_error_code = 'provider_error', last_error_message = 'stale',
		    consecutive_failures = 1, last_polled_at = NULL
		WHERE id = $1
	`, created.ID); err != nil {
		t.Fatal(err)
	}
	h.Bus = events.New()
	var updates []events.Event
	h.Bus.SubscribeAll(func(e events.Event) {
		if e.WorkspaceID == testWorkspaceID {
			updates = append(updates, e)
		}
	})
	assertUpdate := func(wantPrivateUserID string) {
		t.Helper()
		if len(updates) != 1 || updates[0].Type != protocol.EventQuotaSourceUpdated || updates[0].MemberPrivateUserID != wantPrivateUserID {
			t.Fatalf("quota source events = %+v, want one %s with private recipient %q", updates, protocol.EventQuotaSourceUpdated, wantPrivateUserID)
		}
		if payload, err := json.Marshal(updates[0].Payload); err != nil || string(payload) != "{}" {
			t.Fatalf("quota source payload = %s (%v), want {}", payload, err)
		}
		updates = nil
	}
	req := quotaSourceRequest(http.MethodPost, "/api/me/quota-sources/"+created.ID+"/refresh", testUserID, nil)
	testutil.Call(t, h.RefreshQuotaSource, req).Want(http.StatusOK)
	assertUpdate(testUserID)
	if got := atomic.LoadInt32(&hits); got != 2 {
		t.Fatalf("endpoint hits = %d, want 2 (create probe + refresh)", got)
	}
	updated, err := h.Queries.GetQuotaSourceForOwner(context.Background(), db.GetQuotaSourceForOwnerParams{
		ID: mustUUID(t, created.ID), OwnerID: mustUUID(t, testUserID),
	})
	if err != nil {
		t.Fatal(err)
	}
	var snap protocol.QuotaSourceSnapshot
	if err := json.Unmarshal(updated.Snapshot, &snap); err != nil || len(snap.Windows) != 1 {
		t.Fatalf("post-refresh snapshot = %s (%v)", updated.Snapshot, err)
	}
	if code := textToPtr(updated.LastErrorCode); code != nil && *code != "" {
		t.Fatalf("last_error_code = %q, want cleared", *code)
	}

	// A refresh of a shared source reaches the workspace at large.
	dbfx.Exec(t, `UPDATE quota_source SET visibility = 'shared', last_polled_at = NULL WHERE id = $1`, created.ID)
	testutil.Call(t, h.RefreshQuotaSource, req).Want(http.StatusOK)
	assertUpdate("")
}

func mustUUID(t *testing.T, raw string) pgtype.UUID {
	t.Helper()
	return parseUUID(raw)
}

// Machine credential actors (task tokens, cloud PATs) are rejected on the
// management routes by RequireHumanActor — pinned here because subscription
// credentials must stay human-only.
func TestQuotaSourceRejectsMachineActors(t *testing.T) {
	req := quotaSourceRequest(http.MethodGet, "/api/me/quota-sources", testUserID, nil)
	req.Header.Set("X-Actor-Source", "task_token")
	blocked := false
	RequireHumanActor(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { blocked = false })).ServeHTTP(httptest.NewRecorder(), req)
	rec := httptest.NewRecorder()
	RequireHumanActor(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		blocked = true
	})).ServeHTTP(rec, req)
	if blocked || rec.Code != http.StatusForbidden {
		t.Fatalf("task_token actor: blocked=%v code=%d", blocked, rec.Code)
	}
}

// The workspace read model: private cards only for their owner; shared cards
// only where the owner has a runtime visible to the viewer.
func TestListWorkspaceQuotaSourcesVisibility(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := withQuotaSourceBox(t)
	srv := glmOKServer(t)
	t.Setenv("MULTICA_PLUGIN_DEV_ORIGINS", srv.URL)

	// The owner's runtimes in this workspace cover the visibility matrix:
	// public, private-unshared, and private-shared-with-viewer.
	mkRuntime := func(name, visibility string, sharedWith []string) string {
		cols := testutil.Cols{"daemon_id": name, "provider": "codex", "visibility": visibility}
		if sharedWith != nil {
			cols["shared_with"] = sharedWith
		}
		id := dbfx.Runtime(t, name, cols)
		t.Cleanup(func() {
			testPool.Exec(context.Background(), `DELETE FROM agent_runtime WHERE id = $1`, id)
		})
		return id
	}

	var sharedID, privateID string
	for _, tc := range []struct{ name, visibility string }{{"shared card", "shared"}, {"private card", "private"}} {
		var created struct {
			ID string `json:"id"`
		}
		body := map[string]any{"kind": "glm", "name": "vis-" + tc.visibility, "credential": "sk-vis-key-123456", "base_url": srv.URL, "visibility": tc.visibility}
		createResp := testutil.Call(t, h.CreateQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources", testUserID, body)).Want(http.StatusCreated)
		if err := json.Unmarshal([]byte(createResp.Text()), &created); err != nil {
			t.Fatal(err)
		}
		if tc.visibility == "shared" {
			sharedID = created.ID
		} else {
			privateID = created.ID
		}
	}
	t.Cleanup(func() {
		for _, id := range []string{sharedID, privateID} {
			if id != "" {
				testPool.Exec(context.Background(), `DELETE FROM quota_source WHERE id = $1`, id)
			}
		}
	})

	// The other viewer must be a workspace member to see anything.
	otherMember := dbfx.User(t, "Quota Source Viewer", fmt.Sprintf("quota-viewer-%d@multica.test", time.Now().UnixNano()))
	dbfx.Member(t, testWorkspaceID, otherMember, "member")
	t.Cleanup(func() {
		testPool.Exec(context.Background(), `DELETE FROM member WHERE user_id = $1 AND workspace_id = $2`, otherMember, testWorkspaceID)
		testPool.Exec(context.Background(), `DELETE FROM "user" WHERE id = $1`, otherMember)
	})

	wsReq := func(userID string) *http.Request {
		req := httptest.NewRequest(http.MethodGet, "/api/runtimes/quota-sources", nil)
		req.Header.Set("X-User-ID", userID)
		req.Header.Set("X-Workspace-ID", testWorkspaceID)
		return req
	}

	cardIDs := func(userID string) map[string]bool {
		var out struct {
			Sources []struct {
				ID    string `json:"id"`
				IsOwn bool   `json:"is_own"`
			} `json:"sources"`
		}
		cardsResp := testutil.Call(t, h.ListWorkspaceQuotaSources, wsReq(userID)).Want(http.StatusOK)
		if err := json.Unmarshal([]byte(cardsResp.Text()), &out); err != nil {
			t.Fatal(err)
		}
		ids := make(map[string]bool)
		for _, s := range out.Sources {
			ids[s.ID] = true
		}
		return ids
	}

	// Cell: owner without ANY runtime still sees both own cards (OL-1205
	// review #1 — the owner branch must not sit under the runtime EXISTS).
	noRtOwnerCards := cardIDs(testUserID)
	if !noRtOwnerCards[sharedID] || !noRtOwnerCards[privateID] {
		t.Fatalf("owner without runtimes: sees shared=%v private=%v, want both", noRtOwnerCards[sharedID], noRtOwnerCards[privateID])
	}

	// Cell: another member sees neither card while the owner has no runtime
	// here — "follows machine visibility" gates the shared card too.
	noRtMemberCards := cardIDs(otherMember)
	if noRtMemberCards[sharedID] || noRtMemberCards[privateID] {
		t.Fatalf("member with owner runtimes absent: shared=%v private=%v, want none", noRtMemberCards[sharedID], noRtMemberCards[privateID])
	}

	// Cell: owner's PRIVATE UNSHARED runtime does NOT unlock the shared card
	// for the viewer (review #5② V1 mutation).
	mkRuntime("QuotaVis-PrivateUnshared", "private", nil)
	memberCards := cardIDs(otherMember)
	if memberCards[sharedID] {
		t.Fatal("shared card visible while owner has only a private unshared runtime")
	}
	if memberCards[privateID] {
		t.Fatal("private card leaked to another member")
	}

	// Cell: owner's PRIVATE runtime shared WITH the viewer unlocks the
	// shared card (strict ListVisibleAgentRuntimes semantics).
	_ = mkRuntime("QuotaVis-PrivateShared", "private", []string{otherMember})
	memberCards = cardIDs(otherMember)
	if !memberCards[sharedID] {
		t.Fatal("shared card hidden despite owner runtime shared with viewer")
	}
	if memberCards[privateID] {
		t.Fatal("private card leaked to another member")
	}

	// Cell: owner's PUBLIC runtime also unlocks it (original case).
	mkRuntime("QuotaVis-Public", "public", nil)
	memberCards = cardIDs(otherMember)
	if !memberCards[sharedID] {
		t.Fatal("shared card hidden from member despite visible runtime")
	}
	if memberCards[privateID] {
		t.Fatal("private card leaked to another member")
	}

	// The owner keeps seeing their own cards throughout.
	ownerCards := cardIDs(testUserID)
	if !ownerCards[sharedID] || !ownerCards[privateID] {
		t.Fatalf("owner sees shared=%v private=%v", ownerCards[sharedID], ownerCards[privateID])
	}
}

// Review #2: clearing a custom base_url back to default must stick (probe
// hits the default endpoint and the stored NULL replaces the old value).
func TestPatchClearBaseURLToDefault(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := withQuotaSourceBox(t)
	srv := glmOKServer(t)
	t.Setenv("MULTICA_PLUGIN_DEV_ORIGINS", srv.URL)

	var created struct {
		ID string `json:"id"`
	}
	body := map[string]any{"kind": "glm", "name": "clear-base", "credential": "sk-clear-key-12345", "base_url": srv.URL}
	createResp := testutil.Call(t, h.CreateQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources", testUserID, body)).Want(http.StatusCreated)
	if err := json.Unmarshal([]byte(createResp.Text()), &created); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		testPool.Exec(context.Background(), `DELETE FROM quota_source WHERE id = $1`, created.ID)
	})

	// Clear the custom address. The probe now targets the driver default
	// (open.bigmodel.cn — unreachable here), so the update must REFUSE
	// rather than store an address whose probe never passed.
	cleared := ""
	patchResp := testutil.Call(t, h.UpdateQuotaSource, quotaSourceRequest(http.MethodPatch, "/api/me/quota-sources/"+created.ID, testUserID, map[string]any{"base_url": cleared}))
	if patchResp.Code != http.StatusUnprocessableEntity {
		t.Fatalf("clearing to default without a passing probe: got %d %s, want 422", patchResp.Code, patchResp.Text())
	}
	// The stored address is unchanged (the failed probe persisted nothing).
	var stored *string
	if err := testPool.QueryRow(context.Background(), `SELECT base_url FROM quota_source WHERE id = $1`, created.ID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored == nil || *stored != srv.URL {
		t.Fatalf("stored base_url after refused clear = %v, want %s", stored, srv.URL)
	}
}

// Review #2: a source on the default address (NULL) whose visibility-only
// edit re-sends base_url:"" must NOT re-probe — an unrelated edit cannot be
// blocked by provider rate limiting or a stale credential.
func TestPatchVisibilityOnlyDoesNotProbe(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := withQuotaSourceBox(t)
	srv := glmOKServer(t)
	t.Setenv("MULTICA_PLUGIN_DEV_ORIGINS", srv.URL)

	// Create via the test server, then NULL the base_url directly to model
	// a default-address source (the create path would probe the real
	// default endpoint, which this sandbox cannot reach).
	var created struct {
		ID string `json:"id"`
	}
	createResp := testutil.Call(t, h.CreateQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources", testUserID, map[string]any{
		"kind": "glm", "name": "vis-only", "credential": "sk-visonly-12345", "base_url": srv.URL,
	})).Want(http.StatusCreated)
	if err := json.Unmarshal([]byte(createResp.Text()), &created); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		testPool.Exec(context.Background(), `DELETE FROM quota_source WHERE id = $1`, created.ID)
	})
	if _, err := testPool.Exec(context.Background(), `UPDATE quota_source SET base_url = NULL WHERE id = $1`, created.ID); err != nil {
		t.Fatal(err)
	}

	// The dev-origin bypass only covers the test server URL: a probe here
	// would target open.bigmodel.cn and fail. Re-sending base_url:"" must
	// therefore not probe at all — a 200 proves it.
	patchResp := testutil.Call(t, h.UpdateQuotaSource, quotaSourceRequest(http.MethodPatch, "/api/me/quota-sources/"+created.ID, testUserID, map[string]any{
		"name": "vis-only-renamed", "base_url": "", "visibility": "shared",
	})).Want(http.StatusOK)
	if !strings.Contains(patchResp.Text(), "vis-only-renamed") {
		t.Fatalf("patch response: %s", patchResp.Text())
	}
	// Address stays NULL (no phantom re-probe, no address resurrection).
	var stored *string
	if err := testPool.QueryRow(context.Background(), `SELECT base_url FROM quota_source WHERE id = $1`, created.ID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != nil {
		t.Fatalf("stored base_url = %v, want NULL", *stored)
	}
}

// The retired console mode never reaches the usage API: an older client
// registering it with a session cookie is refused before any request goes
// out. A broken Go credential still recovers through a valid replacement
// key, which is validated by a probe.
func TestOpenCodeRejectsPaygModeAndRecoversGoCredential(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := withQuotaSourceBox(t)
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path != "/zen/go/v1/usage" || r.Header.Get("Authorization") != "Bearer replacement" {
			t.Errorf("unexpected outbound request %s with %q authorization", r.URL.Path, r.Header.Get("Authorization"))
		}
		_, _ = w.Write([]byte(`{"usage":{"rolling":{"status":"ok","percent":18}}}`))
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MULTICA_PLUGIN_DEV_ORIGINS", srv.URL)

	// An old client's create: the retired mode and a cookie. Nothing is sent.
	testutil.Call(t, h.CreateQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources", testUserID, map[string]any{
		"kind": "opencode", "opencode_mode": "payg", "credential": "__Host-console_session= simulated", "base_url": srv.URL,
	})).Want(http.StatusBadRequest)
	if hits.Load() != 0 {
		t.Fatalf("the retired mode reached the provider %d times", hits.Load())
	}
	// The same envelope sealed by the previous build, pasted as a credential,
	// is refused for the same reason.
	testutil.Call(t, h.CreateQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources", testUserID, map[string]any{
		"kind": "opencode", "credential": `{"v":1,"mode":"payg","workspace_id":"wrk_abc","secret":"cookie-value"}`, "base_url": srv.URL,
	})).Want(http.StatusBadRequest)
	if hits.Load() != 0 {
		t.Fatalf("a sealed cookie reached the provider %d times", hits.Load())
	}

	var id string
	if err := testPool.QueryRow(t.Context(), `INSERT INTO quota_source
		(owner_id, kind, name, base_url, credential_ciphertext, credential_hint)
		VALUES ($1, 'opencode', 'unreadable', $2, 'broken', '') RETURNING id::text`, testUserID, srv.URL).Scan(&id); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { testPool.Exec(context.Background(), "DELETE FROM quota_source WHERE id = $1", id) })
	path := "/api/me/quota-sources/" + id
	// The same refusal on a patch, with or without a credential.
	testutil.Call(t, h.UpdateQuotaSource, quotaSourceRequest(http.MethodPatch, path, testUserID,
		map[string]string{"opencode_mode": "payg", "credential": "another-cookie"})).Want(http.StatusBadRequest)
	var updated QuotaSourceResponse
	testutil.Call(t, h.UpdateQuotaSource, quotaSourceRequest(http.MethodPatch, path, testUserID,
		map[string]string{"credential": "replacement"})).Want(http.StatusOK).JSON(&updated)
	if hits.Load() != 1 || updated.Retired || updated.Quota == nil {
		t.Fatalf("replacement: hits=%d retired=%v quota=%+v, want one validating probe", hits.Load(), updated.Retired, updated.Quota)
	}
}

// Rows of a retired kind (jev_free) or query mode (opencode pay-as-you-go)
// stay readable and deletable for their owner, are marked retired, and never
// reach the provider again — the workspace cards skip them entirely.
func TestQuotaSourceRetiredRows(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := withQuotaSourceBox(t)
	jevFree := dbfx.Insert(t, "quota_source", testutil.Cols{
		"owner_id": testUserID, "kind": "jev_free", "name": "legacy free channel",
		"credential_ciphertext": []byte{}, "credential_hint": "",
		"snapshot": `{"provider":"opencode","status":"ok","observed_at":1790000000,"source":"subscription","probe":{"available":true,"latency_ms":42}}`,
	})
	paygEnvelope, err := h.QuotaSourceBox.Seal([]byte(`{"v":1,"mode":"payg","workspace_id":"wrk_abc","secret":"cookie-value"}`))
	if err != nil {
		t.Fatal(err)
	}
	opencodePayg := dbfx.Insert(t, "quota_source", testutil.Cols{
		"owner_id": testUserID, "kind": "opencode", "name": "legacy payg balance",
		"credential_ciphertext": paygEnvelope, "credential_hint": "1234",
		"snapshot": `{"provider":"opencode","status":"ok","observed_at":1790000000,"source":"subscription","balances":[{"currency":"USD","total_balance":12.5}]}`,
	})
	t.Cleanup(func() {
		for _, id := range []string{jevFree, opencodePayg} {
			testPool.Exec(context.Background(), `DELETE FROM quota_source WHERE id = $1`, id)
		}
	})

	// The owner list keeps both rows and marks them retired.
	list := struct {
		Sources []QuotaSourceResponse `json:"sources"`
	}{}
	testutil.Call(t, h.ListQuotaSources, quotaSourceRequest(http.MethodGet, "/api/me/quota-sources", testUserID, nil)).Want(http.StatusOK).JSON(&list)
	retired := map[string]bool{}
	for _, source := range list.Sources {
		if source.Retired {
			retired[source.Kind] = true
		}
	}
	if !retired["jev_free"] || !retired["opencode"] {
		t.Fatalf("retired marks = %v (list: %+v)", retired, list.Sources)
	}

	// The workspace cards skip retired rows entirely.
	wsReq := httptest.NewRequest(http.MethodGet, "/api/runtimes/quota-sources", nil)
	wsReq.Header.Set("X-User-ID", testUserID)
	wsReq.Header.Set("X-Workspace-ID", testWorkspaceID)
	cards := struct {
		Sources []struct {
			ID string `json:"id"`
		} `json:"sources"`
	}{}
	testutil.Call(t, h.ListWorkspaceQuotaSources, wsReq).Want(http.StatusOK).JSON(&cards)
	for _, card := range cards.Sources {
		if card.ID == jevFree || card.ID == opencodePayg {
			t.Fatalf("retired row rendered as a card: %+v", cards.Sources)
		}
	}

	// A retired row's refresh never dials out: it answers the row unchanged.
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(srv.Close)
	dbfx.Exec(t, `UPDATE quota_source SET base_url = $2, last_polled_at = NULL WHERE id = $1`, jevFree, srv.URL)
	var refreshed QuotaSourceResponse
	testutil.Call(t, h.RefreshQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources/"+jevFree+"/refresh", testUserID, nil)).Want(http.StatusOK).JSON(&refreshed)
	if hits != 0 || !refreshed.Retired {
		t.Fatalf("retired refresh: hits=%d retired=%v", hits, refreshed.Retired)
	}

	// A retired row never takes a new credential either: an old client
	// re-keying it would store an unvalidated value and bring the row back
	// as a live source.
	dbfx.Exec(t, `UPDATE quota_source SET base_url = $2, last_polled_at = NULL WHERE id = $1`, opencodePayg, srv.URL)
	testutil.Call(t, h.UpdateQuotaSource, quotaSourceRequest(http.MethodPatch, "/api/me/quota-sources/"+opencodePayg, testUserID,
		map[string]any{"opencode_mode": "payg", "credential": "a-new-cookie"})).Want(http.StatusBadRequest)
	// The refusal does not lean on the request naming the mode: a bare
	// replacement key on the retired row is refused on its own, nothing is
	// sent out, and the stored credential stays as it was.
	var before, after []byte
	if err := testPool.QueryRow(t.Context(), `SELECT credential_ciphertext FROM quota_source WHERE id = $1`, opencodePayg).Scan(&before); err != nil {
		t.Fatal(err)
	}
	testutil.Call(t, h.UpdateQuotaSource, quotaSourceRequest(http.MethodPatch, "/api/me/quota-sources/"+opencodePayg, testUserID,
		map[string]any{"credential": "sk-zen-replacement-123456"})).Want(http.StatusBadRequest)
	if err := testPool.QueryRow(t.Context(), `SELECT credential_ciphertext FROM quota_source WHERE id = $1`, opencodePayg).Scan(&after); err != nil {
		t.Fatal(err)
	}
	if hits != 0 || !bytes.Equal(after, before) {
		t.Fatalf("bare re-key of a retired row: hits=%d credential changed=%v, want the row untouched", hits, !bytes.Equal(after, before))
	}
	testutil.Call(t, h.RefreshQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources/"+opencodePayg+"/refresh", testUserID, nil)).Want(http.StatusOK).JSON(&refreshed)
	if hits != 0 || !refreshed.Retired {
		t.Fatalf("retired re-key: hits=%d retired=%v, want the row untouched and still retired", hits, refreshed.Retired)
	}

	// Deleting a retired row still works.
	testutil.Call(t, h.DeleteQuotaSource, quotaSourceRequest(http.MethodDelete, "/api/me/quota-sources/"+jevFree, testUserID, nil)).Want(http.StatusNoContent)
}

// Without the encryption key the sealed mode cannot be read; an opencode row
// whose stored snapshot is the console balance is still recognizable as the
// retired mode and stays off the workspace cards.
func TestQuotaSourceRetiredBalanceRowWithoutKey(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	row := dbfx.Insert(t, "quota_source", testutil.Cols{
		"owner_id": testUserID, "kind": "opencode", "name": "legacy payg balance",
		"credential_ciphertext": []byte{0x01, 0x02}, "credential_hint": "1234", "enabled": true, "visibility": "shared",
		"snapshot": `{"provider":"opencode","status":"ok","observed_at":1790000000,"source":"subscription","balances":[{"currency":"USD","total_balance":12.5}]}`,
	})
	goRow := dbfx.Insert(t, "quota_source", testutil.Cols{
		"owner_id": testUserID, "kind": "opencode", "name": "go usage",
		"credential_ciphertext": []byte{0x01, 0x02}, "credential_hint": "5678", "enabled": true, "visibility": "shared",
		"snapshot": `{"provider":"opencode","status":"ok","observed_at":1790000000,"source":"subscription","windows":[{"name":"rolling"}]}`,
	})
	t.Cleanup(func() {
		for _, id := range []string{row, goRow} {
			testPool.Exec(context.Background(), `DELETE FROM quota_source WHERE id = $1`, id)
		}
	})
	if testHandler.QuotaSourceBox != nil {
		t.Fatal("the shared test handler must not carry a box for this test")
	}
	list := struct {
		Sources []QuotaSourceResponse `json:"sources"`
	}{}
	testutil.Call(t, testHandler.ListQuotaSources, quotaSourceRequest(http.MethodGet, "/api/me/quota-sources", testUserID, nil)).Want(http.StatusOK).JSON(&list)
	retired := map[string]bool{}
	for _, source := range list.Sources {
		if source.ID == row || source.ID == goRow {
			retired[source.ID] = source.Retired
		}
	}
	if !retired[row] || retired[goRow] {
		t.Fatalf("retired marks without a key: balance row=%v, go row=%v", retired[row], retired[goRow])
	}

	wsReq := httptest.NewRequest(http.MethodGet, "/api/runtimes/quota-sources", nil)
	wsReq.Header.Set("X-User-ID", testUserID)
	wsReq.Header.Set("X-Workspace-ID", testWorkspaceID)
	cards := struct {
		Sources []struct {
			ID string `json:"id"`
		} `json:"sources"`
	}{}
	testutil.Call(t, testHandler.ListWorkspaceQuotaSources, wsReq).Want(http.StatusOK).JSON(&cards)
	var shown []string
	for _, card := range cards.Sources {
		shown = append(shown, card.ID)
	}
	if slices.Contains(shown, row) {
		t.Fatalf("the balance row came back as a card without a key: %v", shown)
	}
}

// The key was replaced without keeping the previous one, so rows sealed
// under it no longer open. The console balance snapshot still marks the
// retired mode, while a Go row stays live: it recovers through a
// replacement key validated by a probe, and opens under the current key
// from then on.
func TestQuotaSourceRetiredBalanceRowUnderAnotherKey(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := withQuotaSourceBox(t)
	previous, err := secretbox.New([]byte("abcdef0123456789abcdef0123456789"))
	if err != nil {
		t.Fatal(err)
	}
	paygEnvelope, err := previous.Seal([]byte(`{"v":1,"mode":"payg","workspace_id":"wrk_abc","secret":"cookie-value"}`))
	if err != nil {
		t.Fatal(err)
	}
	goKey, err := previous.Seal([]byte("sk-zen-sealed-by-the-previous-key"))
	if err != nil {
		t.Fatal(err)
	}
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path != "/zen/go/v1/usage" || r.Header.Get("Authorization") != "Bearer sk-zen-replacement-123456" {
			t.Errorf("unexpected outbound request %s with %q authorization", r.URL.Path, r.Header.Get("Authorization"))
		}
		_, _ = w.Write([]byte(`{"usage":{"rolling":{"status":"ok","percent":18}}}`))
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MULTICA_PLUGIN_DEV_ORIGINS", srv.URL)
	paygRow := dbfx.Insert(t, "quota_source", testutil.Cols{
		"owner_id": testUserID, "kind": "opencode", "name": "legacy payg balance", "base_url": srv.URL,
		"credential_ciphertext": paygEnvelope, "credential_hint": "1234", "enabled": true, "visibility": "shared",
		"snapshot": `{"provider":"opencode","status":"ok","observed_at":1790000000,"source":"subscription","balances":[{"currency":"USD","total_balance":12.5}]}`,
	})
	goRow := dbfx.Insert(t, "quota_source", testutil.Cols{
		"owner_id": testUserID, "kind": "opencode", "name": "go usage", "base_url": srv.URL,
		"credential_ciphertext": goKey, "credential_hint": "5678", "enabled": true, "visibility": "shared",
		"snapshot": `{"provider":"opencode","status":"ok","observed_at":1790000000,"source":"subscription","windows":[{"name":"rolling"}]}`,
	})
	t.Cleanup(func() {
		for _, id := range []string{paygRow, goRow} {
			testPool.Exec(context.Background(), `DELETE FROM quota_source WHERE id = $1`, id)
		}
	})

	list := struct {
		Sources []QuotaSourceResponse `json:"sources"`
	}{}
	testutil.Call(t, h.ListQuotaSources, quotaSourceRequest(http.MethodGet, "/api/me/quota-sources", testUserID, nil)).Want(http.StatusOK).JSON(&list)
	retired := map[string]bool{}
	for _, source := range list.Sources {
		if source.ID == paygRow || source.ID == goRow {
			retired[source.ID] = source.Retired
		}
	}
	if !retired[paygRow] || retired[goRow] {
		t.Fatalf("retired marks under another key: balance row=%v, go row=%v", retired[paygRow], retired[goRow])
	}

	wsReq := httptest.NewRequest(http.MethodGet, "/api/runtimes/quota-sources", nil)
	wsReq.Header.Set("X-User-ID", testUserID)
	wsReq.Header.Set("X-Workspace-ID", testWorkspaceID)
	cards := struct {
		Sources []struct {
			ID string `json:"id"`
		} `json:"sources"`
	}{}
	testutil.Call(t, h.ListWorkspaceQuotaSources, wsReq).Want(http.StatusOK).JSON(&cards)
	var shown []string
	for _, card := range cards.Sources {
		shown = append(shown, card.ID)
	}
	if !slices.Contains(shown, goRow) || slices.Contains(shown, paygRow) {
		t.Fatalf("cards under another key = %v, want only the go row %s", shown, goRow)
	}

	// The balance row is neither collected nor re-keyed.
	var refreshed QuotaSourceResponse
	testutil.Call(t, h.RefreshQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources/"+paygRow+"/refresh", testUserID, nil)).Want(http.StatusOK).JSON(&refreshed)
	testutil.Call(t, h.UpdateQuotaSource, quotaSourceRequest(http.MethodPatch, "/api/me/quota-sources/"+paygRow, testUserID,
		map[string]any{"credential": "sk-zen-replacement-123456"})).Want(http.StatusBadRequest)
	if hits.Load() != 0 || !refreshed.Retired {
		t.Fatalf("balance row under another key: hits=%d retired=%v, want untouched and retired", hits.Load(), refreshed.Retired)
	}

	// The go row takes a replacement key validated by a probe.
	var updated QuotaSourceResponse
	testutil.Call(t, h.UpdateQuotaSource, quotaSourceRequest(http.MethodPatch, "/api/me/quota-sources/"+goRow, testUserID,
		map[string]string{"credential": "sk-zen-replacement-123456"})).Want(http.StatusOK).JSON(&updated)
	if hits.Load() != 1 || updated.Retired || updated.Quota == nil {
		t.Fatalf("go row recovery: hits=%d retired=%v quota=%+v, want one validating probe", hits.Load(), updated.Retired, updated.Quota)
	}
	// The probe just marked the row polled: lift the cooldown to prove the
	// stored credential opens under the current key.
	dbfx.Exec(t, `UPDATE quota_source SET last_polled_at = NULL WHERE id = $1`, goRow)
	testutil.Call(t, h.RefreshQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources/"+goRow+"/refresh", testUserID, nil)).Want(http.StatusOK).JSON(&refreshed)
	if hits.Load() != 2 || refreshed.Retired || refreshed.LastError != nil {
		t.Fatalf("go row refresh after recovery: hits=%d retired=%v err=%+v", hits.Load(), refreshed.Retired, refreshed.LastError)
	}
}

// A disabled source never dials out, however the refresh route is reached.
func TestQuotaSourceRefreshRefusesDisabledSource(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := withQuotaSourceBox(t)
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = w.Write([]byte(`{"code":200,"success":true,"data":{"limits":[{"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":12,"nextResetTime":1790000000000}],"level":"max"}}`))
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MULTICA_PLUGIN_DEV_ORIGINS", srv.URL)
	sealed, err := h.QuotaSourceBox.Seal([]byte("sk-disabled-123456"))
	if err != nil {
		t.Fatal(err)
	}
	id := dbfx.Insert(t, "quota_source", testutil.Cols{
		"owner_id": testUserID, "kind": "glm", "name": "off", "base_url": srv.URL,
		"credential_ciphertext": sealed, "credential_hint": "3456", "enabled": false,
	})
	t.Cleanup(func() { testPool.Exec(context.Background(), "DELETE FROM quota_source WHERE id = $1", id) })
	testutil.Call(t, h.RefreshQuotaSource, quotaSourceRequest(http.MethodPost, "/api/me/quota-sources/"+id+"/refresh", testUserID, nil)).Want(http.StatusConflict)
	if hits.Load() != 0 {
		t.Fatalf("a disabled source reached the provider %d times", hits.Load())
	}
}

// Review #3: replacing the credential after a failed poll stores the fresh
// probe snapshot and clears the stale error/counters immediately.
func TestPatchCredentialClearsStaleError(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := withQuotaSourceBox(t)
	srv := glmOKServer(t)
	t.Setenv("MULTICA_PLUGIN_DEV_ORIGINS", srv.URL)

	var created struct {
		ID string `json:"id"`
	}
	// Seed a source with a stale failure state.
	if err := testPool.QueryRow(context.Background(),
		`INSERT INTO quota_source (owner_id, kind, name, base_url, credential_ciphertext, credential_hint,
		  last_error_code, last_error_message, consecutive_failures, next_poll_at)
		 VALUES ($1, 'glm', 'stale-err', $2, '\x00'::bytea, '', 'invalid_credential', 'old key rejected', 3, now() + interval '25 minutes')
		 RETURNING id::text`, testUserID, srv.URL).Scan(&created.ID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		testPool.Exec(context.Background(), `DELETE FROM quota_source WHERE id = $1`, created.ID)
	})

	var resp struct {
		Quota     *protocol.RuntimePlanQuota `json:"quota"`
		LastError *QuotaSourceError          `json:"last_error"`
	}
	patchResp := testutil.Call(t, h.UpdateQuotaSource, quotaSourceRequest(http.MethodPatch, "/api/me/quota-sources/"+created.ID, testUserID, map[string]any{
		"credential": "sk-new-key-6789",
	})).Want(http.StatusOK)
	if err := json.Unmarshal([]byte(patchResp.Text()), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.LastError != nil {
		t.Fatalf("last_error survived credential replacement: %+v", resp.LastError)
	}
	if resp.Quota == nil || len(resp.Quota.Windows) == 0 {
		t.Fatal("probe snapshot not stored on credential change")
	}
	var failures int
	var snapshot []byte
	if err := testPool.QueryRow(context.Background(),
		`SELECT consecutive_failures, snapshot FROM quota_source WHERE id = $1`, created.ID).Scan(&failures, &snapshot); err != nil {
		t.Fatal(err)
	}
	if failures != 0 || snapshot == nil {
		t.Fatalf("consecutive_failures=%d snapshot=%v, want 0 and a snapshot", failures, snapshot)
	}
}

// Review round-2 #2①: clearing a custom base_url must actually persist NULL
// when the probe against the resulting (default) address passes — the
// COALESCE update previously swallowed the NULL as "not sent". The default
// endpoint is unreachable from this sandbox, so the passing-probe path is
// proven at the query layer with the exact shape the handler sends.
func TestUpdateQuotaSourceFields_ClearsBaseURLWhenSet(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	var id string
	if err := testPool.QueryRow(context.Background(),
		`INSERT INTO quota_source (owner_id, kind, name, base_url, credential_ciphertext)
		 VALUES ($1, 'glm', 'clear-ok', 'https://api.z.ai', '\x00'::bytea) RETURNING id::text`,
		testUserID).Scan(&id); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		testPool.Exec(context.Background(), `DELETE FROM quota_source WHERE id = $1`, id)
	})

	// Exactly what UpdateQuotaSource sends when the PATCH carries
	// base_url:"" and the probe passed: set-flag true, value NULL.
	if n, err := testHandler.Queries.UpdateQuotaSourceFields(context.Background(), db.UpdateQuotaSourceFieldsParams{
		ID:         parseUUID(id),
		OwnerID:    parseUUID(testUserID),
		Name:       strToText("clear-ok"),
		BaseUrlSet: true,
		BaseUrl:    pgtype.Text{}, // NULL = driver default
	}); err != nil || n == 0 {
		t.Fatalf("update: rows=%d err=%v", n, err)
	}
	var stored *string
	if err := testPool.QueryRow(context.Background(), `SELECT base_url FROM quota_source WHERE id = $1`, id).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != nil {
		t.Fatalf("cleared base_url = %q, want NULL", *stored)
	}

	// Without the flag the stored value survives — an unrelated PATCH must
	// not resurrect or clear the address.
	if _, err := testPool.Exec(context.Background(),
		`UPDATE quota_source SET base_url = 'https://api.z.ai' WHERE id = $1`, id); err != nil {
		t.Fatal(err)
	}
	if n, err := testHandler.Queries.UpdateQuotaSourceFields(context.Background(), db.UpdateQuotaSourceFieldsParams{
		ID:         parseUUID(id),
		OwnerID:    parseUUID(testUserID),
		Name:       strToText("clear-ok-renamed"),
		BaseUrlSet: false,
		BaseUrl:    pgtype.Text{},
	}); err != nil || n == 0 {
		t.Fatalf("update without flag: rows=%d err=%v", n, err)
	}
	if err := testPool.QueryRow(context.Background(), `SELECT base_url FROM quota_source WHERE id = $1`, id).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored == nil || *stored != "https://api.z.ai" {
		t.Fatalf("base_url after flagless update = %v, want https://api.z.ai", stored)
	}
}
