package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/quotasource"
	"github.com/multica-ai/multica/server/internal/util/secretbox"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// User-scoped subscription quota sources (OL-1205 scenario 3, final
// baseline). A quota source is a user-registered third-party subscription
// credential; it is NOT bound to any machine or runtime and renders as a
// standalone card above the runtimes list. All management routes are
// account-scoped (/api/me/*) and owner-fenced: a row is only ever addressed
// by id AND owner_id, so non-owners (admins included) get 404.
//
// Collection is on-demand (OL-1922): the owner's Runtimes page silently
// refreshes an own enabled source whose last observation has aged past the
// freshness threshold, and the manual refresh route stays. No background job
// polls anything, so an untouched server makes no external request.

const (
	// quotaSourceMaxPerUser caps source sprawl per account.
	quotaSourceMaxPerUser = 20
	// quotaSourceRefreshCooldown bounds manual refresh frequency.
	quotaSourceRefreshCooldown = 30 * time.Second
)

// QuotaSourceResponse is the owner-facing view of one source. The credential
// itself never appears; credential_hint is the stored last-4 mask.
type QuotaSourceResponse struct {
	ID             string  `json:"id"`
	Kind           string  `json:"kind"`
	Name           string  `json:"name"`
	BaseURL        *string `json:"base_url"`
	CredentialHint string  `json:"credential_hint"`
	// Retired marks a row this build no longer collects: a kind or opencode
	// query mode that was retired (OL-1922) while the row already existed.
	// The row stays readable and deletable; edits and refreshes no longer
	// reach the provider.
	Retired      bool                          `json:"retired"`
	Enabled      bool                          `json:"enabled"`
	Visibility   string                        `json:"visibility"`
	Quota        *protocol.QuotaSourceSnapshot `json:"quota,omitempty"`
	LastPolledAt *time.Time                    `json:"last_polled_at,omitempty"`
	LastError    *QuotaSourceError             `json:"last_error,omitempty"`
	CreatedAt    time.Time                     `json:"created_at"`
	UpdatedAt    time.Time                     `json:"updated_at"`
}

type QuotaSourceError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// quotaSourceSnapshotHasPayload reports whether a stored snapshot carries
// any renderable payload: windows (glm, zenmux, opencode) or balances
// (deepseek). Snapshots older than the probes' retirement keep their stale
// payload; a stored probe alone no longer counts as one.
func quotaSourceSnapshotHasPayload(snap *protocol.QuotaSourceSnapshot) bool {
	return len(snap.Windows) > 0 || len(snap.AccountPools) > 0 ||
		len(snap.Balances) > 0
}

// quotaSourceRetired reports whether this build no longer collects the row's
// kind or query mode (OL-1922 retired jev_free and the opencode
// pay-as-you-go mode). Such a row stays readable and deletable for its owner
// but is never probed again.
func (h *Handler) quotaSourceRetired(row db.QuotaSource) bool {
	if quotasource.DriverFor(row.Kind) == nil {
		return true
	}
	if row.Kind != "opencode" {
		return false
	}
	if h.QuotaSourceBox != nil {
		plaintext, err := h.QuotaSourceBox.Open(row.CredentialCiphertext)
		if err == nil {
			return quotasource.ParseOpenCodeCredential(string(plaintext)).Mode == quotasource.OpenCodeModePayAsYouGo
		}
	}
	// The sealed mode stays unknown: there is no box, or the row was sealed
	// under a key that is no longer configured. An opencode row whose
	// snapshot carries the console balance (the retired mode's payload; the
	// Go usage API only ever answers windows) still reads as retired, so it
	// never comes back as a card.
	var snap protocol.QuotaSourceSnapshot
	return json.Unmarshal(row.Snapshot, &snap) == nil && len(snap.Balances) > 0 && len(snap.Windows) == 0
}

// quotaSourcePaygMode reports whether an opencode request names the retired
// pay-as-you-go console mode: an old client sends opencode_mode, and a
// sealed envelope of that mode may be pasted as the credential itself. The
// cookie inside was only ever meant for the console; it must never be sent
// to the usage API as a bearer key.
func quotaSourcePaygMode(kind string, mode *string, credential string) bool {
	if kind != "opencode" {
		return false
	}
	return (mode != nil && strings.TrimSpace(*mode) == quotasource.OpenCodeModePayAsYouGo) ||
		quotasource.ParseOpenCodeCredential(credential).Mode == quotasource.OpenCodeModePayAsYouGo
}

func (h *Handler) quotaSourceToResponse(row db.QuotaSource) QuotaSourceResponse {
	resp := QuotaSourceResponse{
		ID:             uuidToString(row.ID),
		Kind:           row.Kind,
		Name:           row.Name,
		CredentialHint: row.CredentialHint,
		Retired:        h.quotaSourceRetired(row),
		Enabled:        row.Enabled,
		Visibility:     row.Visibility,
		CreatedAt:      row.CreatedAt.Time,
		UpdatedAt:      row.UpdatedAt.Time,
	}
	resp.BaseURL = textToPtr(row.BaseUrl)
	if row.LastPolledAt.Valid {
		t := row.LastPolledAt.Time
		resp.LastPolledAt = &t
	}
	if code := textToPtr(row.LastErrorCode); code != nil && *code != "" {
		msg := ""
		if m := textToPtr(row.LastErrorMessage); m != nil {
			msg = *m
		}
		resp.LastError = &QuotaSourceError{Code: *code, Message: msg}
	}
	if row.Snapshot != nil {
		var snap protocol.QuotaSourceSnapshot
		if err := json.Unmarshal(row.Snapshot, &snap); err == nil && quotaSourceSnapshotHasPayload(&snap) {
			resp.Quota = &snap
		}
	}
	return resp
}

type quotaSourceCreateRequest struct {
	Kind       string  `json:"kind"`
	Name       string  `json:"name"`
	Credential string  `json:"credential"`
	BaseURL    *string `json:"base_url"`
	Visibility string  `json:"visibility"`
	// OpenCodeMode is the retired console-mode switch older clients still
	// send; only its pay-as-you-go value is read, to refuse it.
	OpenCodeMode *string `json:"opencode_mode"`
}

type quotaSourcePatchRequest struct {
	Name       *string `json:"name"`
	Credential *string `json:"credential"`
	BaseURL    *string `json:"base_url"`
	Enabled    *bool   `json:"enabled"`
	Visibility *string `json:"visibility"`
	// OpenCodeMode is the retired console-mode switch older clients still
	// send; only its pay-as-you-go value is read, to refuse it.
	OpenCodeMode *string `json:"opencode_mode"`
}

// requireQuotaSourceBox writes the 503 and returns nil when encryption is
// not configured: no credential may ever be stored in plaintext.
func (h *Handler) requireQuotaSourceBox(w http.ResponseWriter) *secretbox.Box {
	if h.QuotaSourceBox == nil {
		writeErrorCode(w, http.StatusServiceUnavailable, "quota_source_encryption_unconfigured",
			"quota source encryption key is not configured (MULTICA_QUOTA_SOURCE_SECRET_KEY)")
		return nil
	}
	return h.QuotaSourceBox
}

// credentialHint returns the masked tail for display. Credentials shorter
// than 12 chars are never hinted — a 4-char tail would disclose a third of
// the secret.
func credentialHint(credential string) string {
	if len(credential) < 12 {
		return ""
	}
	return credential[len(credential)-4:]
}

// probeQuotaSource runs one synchronous collection with the candidate
// credential/base_url (not yet stored). Returns the validated snapshot.
func (h *Handler) probeQuotaSource(ctx context.Context, driver quotasource.Driver, rawBaseURL, credential string) (*protocol.QuotaSourceSnapshot, error) {
	endpoint, err := quotasource.ValidateBaseURL(ctx, driver, rawBaseURL, nil)
	if err != nil {
		return nil, &quotasource.ProbeError{Code: "invalid_base_url", Err: err}
	}
	client := quotasource.NewHTTPClient(endpoint)
	return driver.Fetch(ctx, client, endpoint.String(), credential, time.Now())
}

// ListQuotaSources serves GET /api/me/quota-sources.
func (h *Handler) ListQuotaSources(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	rows, err := h.Queries.ListQuotaSourcesByOwner(r.Context(), parseUUID(userID))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list quota sources")
		return
	}
	sources := make([]QuotaSourceResponse, len(rows))
	for i := range rows {
		sources[i] = h.quotaSourceToResponse(rows[i])
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"encryption_configured": h.QuotaSourceBox != nil,
		"sources":               sources,
	})
}

// CreateQuotaSource serves POST /api/me/quota-sources. The probe runs BEFORE
// the row is written: a failed probe never lands in the database.
func (h *Handler) CreateQuotaSource(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	var req quotaSourceCreateRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Kind = strings.TrimSpace(req.Kind)
	req.Name = strings.TrimSpace(req.Name)
	req.Credential = strings.TrimSpace(req.Credential)
	req.Visibility = strings.TrimSpace(req.Visibility)
	if req.Visibility == "" {
		req.Visibility = "private"
	}
	driver := quotasource.DriverFor(req.Kind)
	if driver == nil {
		writeError(w, http.StatusBadRequest, "unsupported kind (want glm, zenmux, deepseek or opencode)")
		return
	}
	// Retired console mode (older clients still offer it): refused before
	// anything is sent out — a session cookie is not a usage-API key.
	if quotaSourcePaygMode(req.Kind, req.OpenCodeMode, req.Credential) {
		writeError(w, http.StatusBadRequest, "opencode pay-as-you-go mode is retired; register a Zen API key instead")
		return
	}
	if h.requireQuotaSourceBox(w) == nil {
		return
	}
	// The name is optional: blank falls back to the channel's short default
	// name so one account per channel needs no typing.
	if req.Name == "" {
		req.Name = quotasource.DefaultName(req.Kind)
	}
	if utf8.RuneCountInString(req.Name) > 64 {
		writeError(w, http.StatusBadRequest, "name must be at most 64 characters")
		return
	}
	if req.Visibility != "private" && req.Visibility != "shared" {
		writeError(w, http.StatusBadRequest, "visibility must be private or shared")
		return
	}
	if strings.TrimSpace(req.Credential) == "" {
		writeError(w, http.StatusBadRequest, "credential is required")
		return
	}
	if count, err := h.Queries.CountQuotaSourcesByOwner(r.Context(), parseUUID(userID)); err == nil && count >= quotaSourceMaxPerUser {
		writeError(w, http.StatusBadRequest, "quota source limit reached")
		return
	}

	// Synchronous probe: only a passing credential is persisted.
	baseURL := textFromPtr(req.BaseURL)
	quota, probeErr := h.probeQuotaSource(r.Context(), driver, baseURL.String, req.Credential)
	if probeErr != nil {
		writeProbeError(w, probeErr)
		return
	}
	var body []byte
	if marshaled, err := json.Marshal(quota); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to marshal snapshot")
		return
	} else {
		body = marshaled
	}
	sealed, err := h.QuotaSourceBox.Seal([]byte(req.Credential))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to encrypt credential")
		return
	}
	now := time.Now()
	row, err := h.Queries.CreateQuotaSource(r.Context(), db.CreateQuotaSourceParams{
		OwnerID:              parseUUID(userID),
		Kind:                 req.Kind,
		Name:                 req.Name,
		BaseUrl:              baseURL,
		CredentialCiphertext: sealed,
		CredentialHint:       credentialHint(req.Credential),
		Enabled:              true,
		Visibility:           req.Visibility,
		Snapshot:             body,
		LastPolledAt:         pgTimestamptz(now),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create quota source")
		return
	}
	writeJSON(w, http.StatusCreated, h.quotaSourceToResponse(row))
}

// UpdateQuotaSource serves PATCH /api/me/quota-sources/{id}. A changed
// credential or base_url (re)probes before the update lands; flipping
// enabled back to true also probes. A retired row takes field edits without
// ever reaching the provider, but never a new credential: the row would
// come back as a live source without ever being validated. Its owner
// deletes it and registers a new one.
func (h *Handler) UpdateQuotaSource(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "id"), "id")
	if !ok {
		return
	}
	row, err := h.Queries.GetQuotaSourceForOwner(r.Context(), db.GetQuotaSourceForOwnerParams{
		ID: id, OwnerID: parseUUID(userID),
	})
	if err != nil {
		writeError(w, http.StatusNotFound, "quota source not found")
		return
	}
	var req quotaSourcePatchRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if h.requireQuotaSourceBox(w) == nil {
		return
	}

	// Resolve the effective post-update values.
	name := row.Name
	if req.Name != nil {
		name = strings.TrimSpace(*req.Name)
		// Blank means "use the channel's short default name".
		if name == "" {
			name = quotasource.DefaultName(row.Kind)
		}
		if utf8.RuneCountInString(name) > 64 {
			writeError(w, http.StatusBadRequest, "name must be at most 64 characters")
			return
		}
	}
	visibility := row.Visibility
	if req.Visibility != nil {
		visibility = strings.TrimSpace(*req.Visibility)
		if visibility != "private" && visibility != "shared" {
			writeError(w, http.StatusBadRequest, "visibility must be private or shared")
			return
		}
	}
	enabled := row.Enabled
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	baseURL := textFromPtr(req.BaseURL)
	if req.BaseURL == nil {
		baseURL = row.BaseUrl // not part of the patch: keep stored value
	}
	credential := ""
	if req.Credential != nil {
		credential = strings.TrimSpace(*req.Credential)
		if credential == "" {
			writeError(w, http.StatusBadRequest, "credential must not be empty")
			return
		}
	}
	if quotaSourcePaygMode(row.Kind, req.OpenCodeMode, credential) {
		writeError(w, http.StatusBadRequest, "opencode pay-as-you-go mode is retired; register a Zen API key instead")
		return
	}
	if h.quotaSourceRetired(row) && credential != "" {
		writeError(w, http.StatusBadRequest, "a retired quota source cannot change its credential; delete it and create a new source")
		return
	}

	// Probe condition (final baseline): the credential changed, the base_url
	// changed by its NORMALIZED value (empty = driver default, so clearing a
	// custom address back to default counts, and re-sending the current
	// value does not), or the source is being re-enabled. A retired row is
	// never probed — its kind or query mode no longer has a driver to probe
	// with.
	credentialChanged := credential != ""
	baseURLChanged := !sameText(baseURL, row.BaseUrl)
	reEnabling := !row.Enabled && enabled
	var probeQuota *protocol.QuotaSourceSnapshot
	if !h.quotaSourceRetired(row) && (credentialChanged || baseURLChanged || reEnabling) {
		probeCred := credential
		if probeCred == "" {
			plaintext, err := h.openQuotaSourceCredential(r.Context(), row)
			if err != nil {
				writeError(w, http.StatusInternalServerError, "stored credential unreadable")
				return
			}
			probeCred = plaintext
		}
		quota, probeErr := h.probeQuotaSource(r.Context(), quotasource.DriverFor(row.Kind), baseURL.String, probeCred)
		if probeErr != nil {
			writeProbeError(w, probeErr)
			return
		}
		probeQuota = quota
	}

	params := db.UpdateQuotaSourceFieldsParams{
		ID:      row.ID,
		OwnerID: row.OwnerID,
		Name:    strToText(name),
		// An explicit base_url (even an empty one = "back to driver
		// default") must overwrite the stored value; COALESCE alone cannot
		// tell a deliberate NULL from an absent field.
		BaseUrlSet: req.BaseURL != nil,
		BaseUrl:    baseURL,
		Enabled:    pgtype.Bool{Bool: enabled, Valid: true},
		Visibility: strToText(visibility),
	}
	if credential != "" {
		ciphertext, err := h.QuotaSourceBox.Seal([]byte(credential))
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to encrypt credential")
			return
		}
		params.CredentialCiphertext = ciphertext
		params.CredentialHint = pgtype.Text{String: credentialHint(credential), Valid: true}
	}
	if n, err := h.Queries.UpdateQuotaSourceFields(r.Context(), params); err != nil || n == 0 {
		writeError(w, http.StatusInternalServerError, "failed to update quota source")
		return
	}
	// A passing probe already produced a fresh snapshot: store it (this
	// also clears any stale last_error / failure counters from the previous
	// credential).
	if probeQuota != nil {
		if body, err := json.Marshal(probeQuota); err == nil {
			_, _ = h.Queries.ApplyQuotaSourcePollSuccess(r.Context(), db.ApplyQuotaSourcePollSuccessParams{
				ID: row.ID, Snapshot: body,
			})
		}
	}
	updated, err := h.Queries.GetQuotaSourceForOwner(r.Context(), db.GetQuotaSourceForOwnerParams{
		ID: row.ID, OwnerID: row.OwnerID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to reload quota source")
		return
	}
	writeJSON(w, http.StatusOK, h.quotaSourceToResponse(updated))
}

// DeleteQuotaSource serves DELETE /api/me/quota-sources/{id}.
func (h *Handler) DeleteQuotaSource(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "id"), "id")
	if !ok {
		return
	}
	if n, err := h.Queries.DeleteQuotaSource(r.Context(), db.DeleteQuotaSourceParams{
		ID: id, OwnerID: parseUUID(userID),
	}); err != nil || n == 0 {
		writeError(w, http.StatusNotFound, "quota source not found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// RefreshQuotaSource serves POST /api/me/quota-sources/{id}/refresh: one
// synchronous collection, 30s cooldown.
func (h *Handler) RefreshQuotaSource(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "id"), "id")
	if !ok {
		return
	}
	row, err := h.Queries.GetQuotaSourceForOwner(r.Context(), db.GetQuotaSourceForOwnerParams{
		ID: id, OwnerID: parseUUID(userID),
	})
	if err != nil {
		writeError(w, http.StatusNotFound, "quota source not found")
		return
	}
	if h.requireQuotaSourceBox(w) == nil {
		return
	}
	// A disabled source makes no outbound request, however it is asked: the
	// page's on-demand refresh targets enabled sources only, and a direct
	// call must not turn a disabled row into provider traffic either.
	if !row.Enabled {
		writeErrorCode(w, http.StatusConflict, "source_disabled", "quota source is disabled")
		return
	}
	if row.LastPolledAt.Valid && time.Since(row.LastPolledAt.Time) < quotaSourceRefreshCooldown {
		writeErrorCode(w, http.StatusTooManyRequests, "refresh_cooldown",
			"refreshed recently; retry later")
		return
	}
	h.refreshQuotaSourceRow(r.Context(), row)
	updated, err := h.Queries.GetQuotaSourceForOwner(r.Context(), db.GetQuotaSourceForOwnerParams{
		ID: row.ID, OwnerID: row.OwnerID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to reload quota source")
		return
	}
	writeJSON(w, http.StatusOK, h.quotaSourceToResponse(updated))
}

// refreshQuotaSourceRow runs one collection against the stored credential
// and writes the outcome (snapshot or error). Shared by the manual refresh
// route and the Runtimes page's on-demand refresh.
func (h *Handler) refreshQuotaSourceRow(ctx context.Context, row db.QuotaSource) {
	if h.quotaSourceRetired(row) {
		return
	}
	credential, err := h.openQuotaSourceCredential(ctx, row)
	if err != nil {
		h.recordQuotaSourceFailure(row, "credential_unreadable", "stored credential could not be decrypted; re-enter it")
		return
	}
	quota, err := h.probeQuotaSource(ctx, quotasource.DriverFor(row.Kind), row.BaseUrl.String, credential)
	if err != nil {
		h.recordQuotaSourceFailure(row, quotasource.ClassifyError(err), sanitizeProviderError(err))
		return
	}
	body, mErr := json.Marshal(quota)
	if mErr != nil {
		h.recordQuotaSourceFailure(row, "provider_error", "failed to marshal snapshot")
		return
	}
	if n, err := h.Queries.ApplyQuotaSourcePollSuccess(ctx, db.ApplyQuotaSourcePollSuccessParams{
		ID: row.ID, Snapshot: body,
	}); err != nil || n == 0 {
		slog.Warn("quota source: success write failed", "error", err)
		return
	}
	// Owners see their sources in every workspace, even without a runtime.
	// Send only an invalidation. The workspace read filters shared cards by
	// machine visibility and keeps provider errors private to the owner.
	workspaces, err := h.Queries.ListWorkspaces(ctx, row.OwnerID)
	if err != nil {
		slog.Warn("quota source: workspace lookup failed", "error", err)
		return
	}
	for _, ws := range workspaces {
		event := events.Event{
			Type:        protocol.EventQuotaSourceUpdated,
			WorkspaceID: uuidToString(ws.ID),
			ActorType:   "system",
			Payload:     map[string]any{},
		}
		if row.Visibility == "private" {
			event.MemberPrivateUserID = uuidToString(row.OwnerID)
		}
		h.Bus.Publish(event)
	}
}

func (h *Handler) recordQuotaSourceFailure(row db.QuotaSource, code, message string) {
	if len(message) > 300 {
		message = message[:300]
	}
	_, _ = h.Queries.ApplyQuotaSourcePollFailure(context.Background(), db.ApplyQuotaSourcePollFailureParams{
		ID:               row.ID,
		LastErrorCode:    strToText(code),
		LastErrorMessage: pgtype.Text{String: message, Valid: true},
	})
}

// openQuotaSourceCredential decrypts the stored credential. The plaintext
// never leaves this call graph: not logged, not returned to clients.
func (h *Handler) openQuotaSourceCredential(ctx context.Context, row db.QuotaSource) (string, error) {
	if h.QuotaSourceBox == nil {
		return "", fmt.Errorf("encryption not configured")
	}
	plaintext, err := h.QuotaSourceBox.Open(row.CredentialCiphertext)
	if err != nil {
		return "", err
	}
	return string(plaintext), nil
}

// sanitizeProviderError strips transport detail (which can echo the URL and
// key) down to the class + provider message.
func sanitizeProviderError(err error) string {
	var probe *quotasource.ProbeError
	if errors.As(err, &probe) && probe.Err != nil {
		return probe.Code + ": " + probe.Err.Error()
	}
	return quotasource.ClassifyError(err)
}

// writeProbeError answers a failed synchronous probe with 422 and a stable
// reason code.
func writeProbeError(w http.ResponseWriter, err error) {
	code := quotasource.ClassifyError(err)
	message := sanitizeProviderError(err)
	writeJSON(w, http.StatusUnprocessableEntity, map[string]any{
		"error":   "quota source probe failed",
		"code":    "quota_source_probe_failed",
		"reason":  code,
		"message": message,
	})
}

// ListWorkspaceQuotaSources serves GET /api/runtimes/quota-sources
// (workspace-scoped, read-only): the subscription cards visible to the
// current member. private sources appear only for their owner; shared
// sources appear when the owner has at least one runtime visible to this
// member in this workspace. Retired rows are skipped: they are a private
// cleanup concern of the owner's list, not a card.
func (h *Handler) ListWorkspaceQuotaSources(w http.ResponseWriter, r *http.Request) {
	workspaceID := h.resolveWorkspaceID(r)
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	if _, ok := h.requireWorkspaceMember(w, r, workspaceID, "workspace not found"); !ok {
		return
	}
	rows, err := h.Queries.ListVisibleQuotaSourcesForWorkspace(r.Context(), db.ListVisibleQuotaSourcesForWorkspaceParams{
		WorkspaceID: parseUUID(workspaceID),
		MemberID:    parseUUID(userID),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list quota sources")
		return
	}
	type cardView struct {
		ID           string                        `json:"id"`
		Kind         string                        `json:"kind"`
		Name         string                        `json:"name"`
		OwnerID      string                        `json:"owner_id"`
		Visibility   string                        `json:"visibility"`
		IsOwn        bool                          `json:"is_own"`
		Quota        *protocol.QuotaSourceSnapshot `json:"quota,omitempty"`
		LastPolledAt *time.Time                    `json:"last_polled_at,omitempty"`
		LastError    *QuotaSourceError             `json:"last_error,omitempty"`
	}
	cards := make([]cardView, 0, len(rows))
	for _, row := range rows {
		if !row.Enabled || h.quotaSourceRetired(row) {
			continue
		}
		view := cardView{
			ID:         uuidToString(row.ID),
			Kind:       row.Kind,
			Name:       row.Name,
			OwnerID:    uuidToString(row.OwnerID),
			Visibility: row.Visibility,
			IsOwn:      uuidToString(row.OwnerID) == userID,
		}
		if row.Snapshot != nil {
			var snap protocol.QuotaSourceSnapshot
			if err := json.Unmarshal(row.Snapshot, &snap); err == nil && quotaSourceSnapshotHasPayload(&snap) {
				view.Quota = &snap
			}
		}
		if row.LastPolledAt.Valid {
			t := row.LastPolledAt.Time
			view.LastPolledAt = &t
		}
		// Error detail is owner-only; other members only see the card's data.
		if view.IsOwn {
			if code := textToPtr(row.LastErrorCode); code != nil && *code != "" {
				msg := ""
				if m := textToPtr(row.LastErrorMessage); m != nil {
					msg = *m
				}
				view.LastError = &QuotaSourceError{Code: *code, Message: msg}
			}
		}
		cards = append(cards, view)
	}
	writeJSON(w, http.StatusOK, map[string]any{"sources": cards})
}

// textFromPtr converts an optional request string to pgtype.Text. An empty
// or whitespace-only value means "driver default" (NULL), matching the
// table's semantics and the probe path.
func textFromPtr(s *string) pgtype.Text {
	if s == nil || strings.TrimSpace(*s) == "" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: strings.TrimSpace(*s), Valid: true}
}

func pgTimestamptz(t time.Time) pgtype.Timestamptz {
	return pgtype.Timestamptz{Time: t, Valid: true}
}

// sameText compares two optional strings by their normalized form (empty or
// whitespace = NULL = driver default).
func sameText(a, b pgtype.Text) bool {
	return strings.TrimSpace(a.String) == strings.TrimSpace(b.String)
}
