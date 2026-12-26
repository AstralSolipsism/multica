package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/middleware"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// Inspiration library proxy (OL-1806).
//
// The team inspiration library lives in the separate `kb` service. Labrastro
// exposes it under /api/inspiration/* as a thin proxy, so the browser and the
// `multica inspiration` CLI share one door: every caller is a workspace member
// the proxy authenticated itself, and `kb` only ever sees the proxy's service
// token plus the caller headers the proxy stamps (X-KB-Caller-*). The proxy
// decides who the caller is:
//
//	human session    the signed-in member, at their own workspace role
//	mat_ task token  the human who triggered the run (TaskRun.OriginatorID),
//	                 never the runtime owner, at the lowest role among
//	                 everyone behind the run; writes only for the workspace's
//	                 bound management agent
//
// Admin-only operations are refused here before `kb` sees them, with a body
// an agent can relay, judged on the canonical subpath. Every successful write
// broadcasts inspiration:updated so open pages and badges refetch.

const (
	inspirationRoutePrefix = "/api/inspiration/"
	inspirationAPIPrefix   = "/v1/inspiration/"
	// inspirationProxyTimeout bounds one proxied JSON call. A media stream
	// runs on the request's own context instead, for as long as the client
	// reads.
	inspirationProxyTimeout = 105 * time.Second
	// inspirationMetaTimeout bounds the placement lookup that precedes a
	// media request; past it the request streams from `kb` directly.
	inspirationMetaTimeout = 5 * time.Second
)

// Roles carried in X-KB-Caller-Role. `kb` refuses its admin-only routes to
// anyone but admin.
const (
	inspirationRoleAdmin  = "admin"
	inspirationRoleMember = "member"
)

// inspirationProxy is the `kb` upstream and the service credential the proxy
// holds for it. A deployment without one has no inspiration library: its
// routes answer inspiration_not_configured.
type inspirationProxy struct {
	// base is KB_API_BASE_URL, its path without a trailing slash.
	base *url.URL
	// token authenticates the proxy to `kb` (proxy scope); never a user's.
	token string
	// edgePrefix is the path segment before an object key on the edge host:
	// KB_MEDIA_EDGE_URL_PREFIX, else the bucket (KB_MEDIA_EDGE_BUCKET,
	// kb-media by default). Empty keeps media on the stream from `kb`.
	edgePrefix string
	// urlOnly is set when COOKIE_DOMAIN is empty, the deployment shape the
	// edge needs: the signer issues single URLs and no cookies, so no session
	// cookie is ever scoped to the edge host.
	urlOnly bool
	client  *http.Client
}

// newInspirationProxyFromEnv returns nil until KB_API_BASE_URL and
// KB_API_SERVICE_TOKEN are both set.
func newInspirationProxyFromEnv() *inspirationProxy {
	raw := strings.TrimSpace(os.Getenv("KB_API_BASE_URL"))
	token := strings.TrimSpace(os.Getenv("KB_API_SERVICE_TOKEN"))
	if raw == "" || token == "" {
		slog.Info("inspiration library proxy disabled: KB_API_BASE_URL or KB_API_SERVICE_TOKEN is unset")
		return nil
	}
	base, err := url.Parse(raw)
	if err != nil || base.Host == "" {
		slog.Error("inspiration library proxy disabled: invalid KB_API_BASE_URL", "error", err)
		return nil
	}
	base.Path = strings.TrimRight(base.Path, "/")
	bucket := "kb-media"
	if raw, set := os.LookupEnv("KB_MEDIA_EDGE_BUCKET"); set {
		bucket = strings.TrimSpace(raw)
	}
	// An empty bucket turns the edge off, whatever the URL prefix says.
	edgePrefix := ""
	if bucket != "" {
		edgePrefix = strings.Trim(os.Getenv("KB_MEDIA_EDGE_URL_PREFIX"), "/")
		if edgePrefix == "" {
			edgePrefix = bucket
		}
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConns = 128
	transport.MaxIdleConnsPerHost = 64
	return &inspirationProxy{
		base:       base,
		token:      token,
		edgePrefix: edgePrefix,
		urlOnly:    strings.TrimSpace(os.Getenv("COOKIE_DOMAIN")) == "",
		client:     &http.Client{Transport: transport},
	}
}

// inspirationRequest is one call to `kb`. subpath is canonical: the decoded
// path under /v1/inspiration/ as inspirationCanonicalSubpath returns it.
type inspirationRequest struct {
	method   string
	subpath  string
	rawQuery string
	// headers are request headers copied from the client's, by name.
	headers map[string]string
	body    io.Reader
}

// inspirationCanonicalSubpath reads the library subpath off a request path
// under the proxy's prefix, as `kb` will receive it: path.Clean resolves
// `..`, `.` and doubled slashes here, once, so every gate below (admin-only,
// management agent) judges the path that is forwarded, not the text the
// client typed. ok is false when the path climbs out of the library.
func inspirationCanonicalSubpath(requestPath string) (string, bool) {
	cleaned := path.Clean(inspirationAPIPrefix + strings.TrimPrefix(requestPath, inspirationRoutePrefix))
	if !strings.HasPrefix(cleaned, inspirationAPIPrefix) {
		return "", false
	}
	return strings.TrimPrefix(cleaned, inspirationAPIPrefix), true
}

// do sends req to `kb` as caller. subpath is canonical (see
// inspirationCanonicalSubpath), so the target stays under the library. The
// caller owns ctx: cancelling it ends a streamed body, so a timeout belongs
// around the whole exchange, not in here.
func (p *inspirationProxy) do(ctx context.Context, req inspirationRequest, caller inspirationCaller) (*http.Response, error) {
	target := *p.base
	target.Path = path.Join(p.base.Path, inspirationAPIPrefix, req.subpath)
	target.RawPath, target.RawQuery, target.Fragment = "", req.rawQuery, ""
	httpReq, err := http.NewRequestWithContext(ctx, req.method, target.String(), req.body)
	if err != nil {
		return nil, err
	}
	// Identity throughout: the client's own bytes are forwarded uncompressed
	// so a 206 carries exactly the range `kb` selected.
	httpReq.Header.Set("Accept-Encoding", "identity")
	httpReq.Header.Set("Authorization", "Bearer "+p.token)
	httpReq.Header.Set("X-KB-Workspace-ID", uuidToString(caller.workspaceID))
	httpReq.Header.Set("X-KB-Caller-User-ID", caller.userID)
	// The name is percent-encoded so a non-ASCII name survives header
	// transport; `kb` reads it back with urllib.parse.unquote.
	httpReq.Header.Set("X-KB-Caller-Name", url.PathEscape(caller.name))
	httpReq.Header.Set("X-KB-Caller-Role", caller.role)
	actor := "human:" + caller.userID
	if caller.isAgent() {
		actor = "agent:" + caller.agentID
	}
	httpReq.Header.Set("X-KB-Actor", actor)
	httpReq.Header.Set("X-KB-Via", caller.via)
	for name, value := range req.headers {
		httpReq.Header.Set(name, value)
	}
	return p.client.Do(httpReq)
}

// inspirationCaller is who a request counts as on `kb`: always a workspace
// member. For an agent run that is the human who triggered it, so "my
// submissions", mount requests and the undo stack stay theirs.
type inspirationCaller struct {
	workspaceID pgtype.UUID
	userID      string
	name        string
	role        string
	// agentID is the run's agent for a task-token request, else "".
	agentID string
	// via is "web" for a person and "chat" for an agent run.
	via string
}

func (c inspirationCaller) isAgent() bool { return c.agentID != "" }

type inspirationCallerResponse struct {
	UserID string `json:"user_id"`
	Name   string `json:"name"`
	Role   string `json:"role"`
}

func (c inspirationCaller) response() inspirationCallerResponse {
	return inspirationCallerResponse{UserID: c.userID, Name: c.name, Role: c.role}
}

// inspirationMembersOnly is the refusal for everyone who holds no library
// access: guests, non-members, and runs no human triggered.
const inspirationMembersOnly = "inspiration library is available to workspace members only"

// resolveInspirationCaller authenticates the request as a workspace member.
//
// A human is themselves. A task token is the run's originator, never the
// runtime owner X-User-ID names (that is whoever owns the machine the agent
// runs on), at the lowest role among everyone behind the run — so a member
// waking an admin's agent, or an admin waking a member's, is a member either
// way.
func (h *Handler) resolveInspirationCaller(w http.ResponseWriter, r *http.Request) (inspirationCaller, bool) {
	workspaceID, ok := parseUUIDOrBadRequest(w, h.resolveWorkspaceID(r), "workspace_id")
	if !ok {
		return inspirationCaller{}, false
	}
	ctx := r.Context()
	memberOf := func(user pgtype.UUID) (db.Member, bool) {
		member, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{UserID: user, WorkspaceID: workspaceID})
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusForbidden, inspirationMembersOnly)
			return db.Member{}, false
		}
		if err != nil {
			slog.Error("inspiration: membership lookup failed", "error", err)
			writeError(w, http.StatusInternalServerError, "failed to resolve workspace role")
			return db.Member{}, false
		}
		return member, true
	}

	caller := inspirationCaller{workspaceID: workspaceID, via: "web"}
	var callerUser pgtype.UUID
	if !isTaskTokenRequest(r) {
		// Any other machine credential (an MCP token, a plugin) is not a
		// person: a write here needs a member's own judgment behind it.
		if isMachineCredentialActor(r) {
			writeError(w, http.StatusForbidden, humanActorOnlyMessage)
			return inspirationCaller{}, false
		}
		userID, ok := requireUserID(w, r)
		if !ok {
			return inspirationCaller{}, false
		}
		callerUser, ok = parseUUIDOrBadRequest(w, userID, "user_id")
		if !ok {
			return inspirationCaller{}, false
		}
		member, ok := memberOf(callerUser)
		if !ok {
			return inspirationCaller{}, false
		}
		if caller.role, ok = inspirationRole(member.Role); !ok {
			writeError(w, http.StatusForbidden, inspirationMembersOnly)
			return inspirationCaller{}, false
		}
	} else {
		run, ok := h.taskRun(r)
		if !ok || !run.OriginatorID.Valid {
			writeError(w, http.StatusForbidden, "an agent run needs a human who triggered it to use the inspiration library")
			return inspirationCaller{}, false
		}
		callerUser = run.OriginatorID
		originator, ok := memberOf(run.OriginatorID)
		if !ok {
			return inspirationCaller{}, false
		}
		// CapRole reads the lowest role among everyone behind the run off
		// the runtime owner's row, so start from that row unless the
		// originator is the runtime owner.
		base := originator
		if run.RuntimeOwnerID != run.OriginatorID {
			if base, ok = memberOf(run.RuntimeOwnerID); !ok {
				return inspirationCaller{}, false
			}
		}
		capped, err := run.CapRole(ctx, h.Queries, base)
		if errors.Is(err, middleware.ErrTaskRunPersonNotMember) {
			writeError(w, http.StatusForbidden, inspirationMembersOnly)
			return inspirationCaller{}, false
		}
		if err != nil {
			slog.Error("inspiration: run role lookup failed", "error", err)
			writeError(w, http.StatusInternalServerError, "failed to resolve workspace role")
			return inspirationCaller{}, false
		}
		if caller.role, ok = lowestInspirationRole(originator.Role, capped.Role); !ok {
			writeError(w, http.StatusForbidden, inspirationMembersOnly)
			return inspirationCaller{}, false
		}
		caller.agentID, caller.via = r.Header.Get("X-Agent-ID"), "chat"
	}

	user, err := h.Queries.GetUser(ctx, callerUser)
	if err != nil {
		slog.Error("inspiration: caller lookup failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to resolve caller")
		return inspirationCaller{}, false
	}
	caller.userID, caller.name = uuidToString(callerUser), user.Name
	return caller, true
}

// inspirationRole narrows a workspace role to what `kb` understands. ok is
// false for guests and unknown roles, which hold no library access.
func inspirationRole(role string) (string, bool) {
	switch role {
	case "owner", "admin":
		return inspirationRoleAdmin, true
	case "member":
		return inspirationRoleMember, true
	}
	return "", false
}

// lowestInspirationRole is the lower of two roles, refusing when either
// holds no library access.
func lowestInspirationRole(a, b string) (string, bool) {
	ra, okA := inspirationRole(a)
	rb, okB := inspirationRole(b)
	if !okA || !okB {
		return "", false
	}
	if ra == inspirationRoleMember || rb == inspirationRoleMember {
		return inspirationRoleMember, true
	}
	return inspirationRoleAdmin, true
}

// inspirationBoundAgent is the workspace's management agent as it stands now:
// the agent the settings key names (inspiration_agent_id in the existing
// JSONB column, so no migration), provided it still belongs to the workspace
// and is not archived. A binding whose agent is gone reads as unbound, so the
// page never shows it and no run writes through it.
func (h *Handler) inspirationBoundAgent(ctx context.Context, workspaceID pgtype.UUID) (db.Agent, bool, error) {
	workspace, err := h.Queries.GetWorkspace(ctx, workspaceID)
	if err != nil {
		return db.Agent{}, false, err
	}
	var settings struct {
		AgentID *string `json:"inspiration_agent_id"`
	}
	if len(workspace.Settings) == 0 || json.Unmarshal(workspace.Settings, &settings) != nil || settings.AgentID == nil {
		return db.Agent{}, false, nil
	}
	agent, err := h.Queries.GetAgentInWorkspace(ctx, db.GetAgentInWorkspaceParams{ID: parseUUID(*settings.AgentID), WorkspaceID: workspaceID})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && agent.ArchivedAt.Valid) {
		return db.Agent{}, false, nil
	}
	if err != nil {
		return db.Agent{}, false, err
	}
	return agent, true, nil
}

// inspirationWriteMethod reports whether method changes the library.
func inspirationWriteMethod(method string) bool {
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	}
	return false
}

// inspirationAdminOnly reports whether a canonical subpath is an admin-only
// route: the review queue and its decisions, category and purpose edits, and
// removing a sample from a concept. Editing a page is not among them: kb lets
// any member edit a live page and refuses the rest itself, in its own words.
func inspirationAdminOnly(subpath string) bool {
	if subpath == "categories" || subpath == "review" || strings.HasPrefix(subpath, "review/") {
		return true
	}
	if item, ok := strings.CutPrefix(subpath, "items/"); ok {
		for _, suffix := range []string{"/categories", "/purposes"} {
			if strings.HasSuffix(item, suffix) {
				platform, id, found := strings.Cut(strings.TrimSuffix(item, suffix), "/")
				return found && platform != "" && id != "" && !strings.Contains(id, "/")
			}
		}
		return false
	}
	concept, ok := strings.CutPrefix(subpath, "concepts/")
	return ok && strings.HasSuffix(concept, "/unmount")
}

// inspirationRefusal is the 403 body an agent relays: a stable code, a
// sentence, and who the request counted for.
type inspirationRefusal struct {
	Code    string                    `json:"code"`
	Message string                    `json:"message"`
	Caller  inspirationCallerResponse `json:"caller"`
}

func writeInspirationRefusal(w http.ResponseWriter, code, message string, caller inspirationCaller) {
	writeJSON(w, http.StatusForbidden, inspirationRefusal{Code: code, Message: message, Caller: caller.response()})
}

// requireInspirationConfigured answers inspiration_not_configured when this
// deployment has no `kb` upstream.
func (h *Handler) requireInspirationConfigured(w http.ResponseWriter) bool {
	if h.inspiration == nil {
		writeFeatureDisabled(w, "inspiration_not_configured", "the inspiration library is not configured on this deployment")
		return false
	}
	return true
}

// requireInspirationManagementAgent passes an agent run's write only when
// the run is the workspace's bound management agent. Human writes and every
// read pass.
func (h *Handler) requireInspirationManagementAgent(w http.ResponseWriter, r *http.Request, caller inspirationCaller) bool {
	if !caller.isAgent() || !inspirationWriteMethod(r.Method) {
		return true
	}
	agent, bound, err := h.inspirationBoundAgent(r.Context(), caller.workspaceID)
	if err != nil {
		slog.Error("inspiration: management agent lookup failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to resolve the management agent")
		return false
	}
	if !bound || uuidToString(agent.ID) != caller.agentID {
		writeInspirationRefusal(w, "not_management_agent",
			"an agent run may write to the inspiration library only as the workspace's management agent; ask an admin to bind it in the inspiration library settings", caller)
		return false
	}
	return true
}

// publishInspirationUpdated tells the workspace the library changed.
func (h *Handler) publishInspirationUpdated(caller inspirationCaller, detail string) {
	actorType, actorID := "member", caller.userID
	if caller.isAgent() {
		actorType, actorID = "agent", caller.agentID
	}
	h.publish(protocol.EventInspirationUpdated, uuidToString(caller.workspaceID), actorType, actorID, map[string]any{
		"via":          caller.via,
		"detail":       detail,
		"workspace_id": uuidToString(caller.workspaceID),
	})
}

// RegisterLabrastroInspirationRoutes mounts the inspiration library proxy.
// The routes sit in the authenticated group; each handler resolves the
// caller's workspace and membership itself.
func (h *Handler) RegisterLabrastroInspirationRoutes(r chi.Router) {
	r.Get(inspirationRoutePrefix+"management-agent", h.LabrastroInspirationGetManagementAgent)
	r.With(RequireHumanActor).Put(inspirationRoutePrefix+"management-agent", h.LabrastroInspirationSetManagementAgent)
	r.Get(inspirationRoutePrefix+"items/{platform}/{platformItemID}/media/{variant}", h.LabrastroInspirationMedia)
	r.HandleFunc(inspirationRoutePrefix+"*", h.LabrastroInspirationProxy)
}

// LabrastroInspirationProxy forwards /api/inspiration/<subpath> to `kb`
// /v1/inspiration/<subpath>, keeping the query, the JSON body and the status.
func (h *Handler) LabrastroInspirationProxy(w http.ResponseWriter, r *http.Request) {
	caller, ok := h.resolveInspirationCaller(w, r)
	if !ok {
		return
	}
	if !h.requireInspirationConfigured(w) {
		return
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
	default:
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	subpath, ok := inspirationCanonicalSubpath(r.URL.Path)
	if !ok {
		http.NotFound(w, r)
		return
	}
	// A media path chi's exact route did not catch (a trailing slash, a `..`)
	// is still media: it takes the placement and range handling, never the
	// JSON read below.
	if inspirationMediaSubpath(subpath) {
		h.LabrastroInspirationMedia(w, r)
		return
	}
	if inspirationAdminOnly(subpath) && caller.role != inspirationRoleAdmin {
		writeInspirationRefusal(w, "admin_required", "review, category and purpose changes, and sample removal are reserved for workspace admins", caller)
		return
	}
	if !h.requireInspirationManagementAgent(w, r, caller) {
		return
	}
	req := inspirationRequest{method: r.Method, subpath: subpath, rawQuery: r.URL.RawQuery}
	if inspirationWriteMethod(r.Method) {
		req.body = r.Body
		if contentType := r.Header.Get("Content-Type"); contentType != "" {
			req.headers = map[string]string{"Content-Type": contentType}
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), inspirationProxyTimeout)
	defer cancel()
	resp, err := h.inspiration.do(ctx, req, caller)
	if err != nil {
		slog.Warn("inspiration: upstream request failed", "path", subpath, "error", err)
		writeError(w, http.StatusBadGateway, "inspiration library unavailable")
		return
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		slog.Warn("inspiration: upstream response unreadable", "path", subpath, "error", err)
		writeError(w, http.StatusBadGateway, "inspiration library unavailable")
		return
	}
	if contentType := resp.Header.Get("Content-Type"); contentType != "" {
		w.Header().Set("Content-Type", contentType)
	} else if len(body) > 0 {
		w.Header().Set("Content-Type", "application/json")
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(body)
	if inspirationWriteMethod(r.Method) && resp.StatusCode/100 == 2 {
		h.publishInspirationUpdated(caller, subpath)
	}
}

type inspirationAgentResponse struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	AvatarURL *string `json:"avatar_url"`
}

type inspirationManagementAgentResponse struct {
	AgentID *string                   `json:"agent_id"`
	Agent   *inspirationAgentResponse `json:"agent"`
	Caller  inspirationCallerResponse `json:"caller"`
}

// LabrastroInspirationGetManagementAgent reports the bound management agent
// and who is asking, so a run can tell whether it may write.
func (h *Handler) LabrastroInspirationGetManagementAgent(w http.ResponseWriter, r *http.Request) {
	caller, ok := h.resolveInspirationCaller(w, r)
	if !ok {
		return
	}
	resp, ok := h.inspirationManagementAgent(w, r, caller)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

// inspirationManagementAgent reads the binding back.
func (h *Handler) inspirationManagementAgent(w http.ResponseWriter, r *http.Request, caller inspirationCaller) (inspirationManagementAgentResponse, bool) {
	resp := inspirationManagementAgentResponse{Caller: caller.response()}
	agent, bound, err := h.inspirationBoundAgent(r.Context(), caller.workspaceID)
	if err != nil {
		slog.Error("inspiration: management agent lookup failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to resolve the management agent")
		return resp, false
	}
	if bound {
		resp.AgentID, resp.Agent = new(uuidToString(agent.ID)), &inspirationAgentResponse{ID: uuidToString(agent.ID), Name: agent.Name, AvatarURL: textToPtr(agent.AvatarUrl)}
	}
	return resp, true
}

// LabrastroInspirationSetManagementAgent binds (or, with null, unbinds) the
// workspace's management agent. Only a signed-in admin: the binding decides
// which agent run may write to the library for other people.
func (h *Handler) LabrastroInspirationSetManagementAgent(w http.ResponseWriter, r *http.Request) {
	// RequireHumanActor on the route refuses machine credentials; this is the
	// same refusal for a caller that reached the handler without it.
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, humanActorOnlyMessage)
		return
	}
	caller, ok := h.resolveInspirationCaller(w, r)
	if !ok {
		return
	}
	if caller.role != inspirationRoleAdmin {
		writeError(w, http.StatusForbidden, "insufficient permissions")
		return
	}
	var req struct {
		AgentID json.RawMessage `json:"agent_id"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil || len(req.AgentID) == 0 {
		writeError(w, http.StatusBadRequest, "agent_id is required")
		return
	}
	bound := pgtype.Text{}
	if string(req.AgentID) != "null" {
		var raw string
		if json.Unmarshal(req.AgentID, &raw) != nil {
			writeError(w, http.StatusBadRequest, "agent_id must be an agent ID or null")
			return
		}
		agentID, ok := parseUUIDOrBadRequest(w, raw, "agent_id")
		if !ok {
			return
		}
		agent, err := h.Queries.GetAgentInWorkspace(r.Context(), db.GetAgentInWorkspaceParams{ID: agentID, WorkspaceID: caller.workspaceID})
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "agent not found")
			return
		}
		if err != nil {
			slog.Error("inspiration: agent lookup failed", "error", err)
			writeError(w, http.StatusInternalServerError, "failed to resolve agent")
			return
		}
		if agent.ArchivedAt.Valid {
			writeError(w, http.StatusBadRequest, "agent is archived")
			return
		}
		bound = pgtype.Text{String: uuidToString(agentID), Valid: true}
	}
	workspace, err := h.Queries.LabrastroSetWorkspaceInspirationAgent(r.Context(), db.LabrastroSetWorkspaceInspirationAgentParams{ID: caller.workspaceID, AgentID: bound})
	if err != nil {
		slog.Error("inspiration: binding the management agent failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to update the workspace")
		return
	}
	// The settings page shows the binding, so it follows the workspace.
	h.publish(protocol.EventWorkspaceUpdated, uuidToString(workspace.ID), "member", caller.userID, map[string]any{"workspace": h.workspaceToResponse(workspace)})
	h.publishInspirationUpdated(caller, "management_agent")
	resp, ok := h.inspirationManagementAgent(w, r, caller)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, resp)
}
