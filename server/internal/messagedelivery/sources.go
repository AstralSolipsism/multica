package messagedelivery

// OL-27 personal-inbox and team-event source configuration. The delivery
// pipeline (route → frozen decision → lease worker → receipt) reuses the
// OL-25 machinery; this file extends the CONFIGURATION surface with the
// source scopes:
//
//	inbox    → forwards the route owner's OWN inbox items to their OWN DM
//	activity → forwards canonical team status/assignee changes to group/topic
//	comment  → forwards canonical team comments to group/topic
//
// Scope rules enforced here (see README "OL-27 sources"):
//   - a non-run route never impersonates an automation id (autopilot_id NULL)
//   - an inbox route's target is the acting member themselves — configuring
//     someone else's inbox is refused, admins included
//   - team routes are owner/admin configuration, and their external targets
//     carry their own (workspace, source scope, project, bot, target) approval — an
//     automation's approval is never borrowed
//   - personal mute semantics reuse notification_preference through the
//     shared notify catalog, re-checked before every send

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/notify"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// SourceRouteInput is the create/update payload for a personal/team route.
// There are deliberately NO conditions/content_mode fields: those decide
// WHICH automation outcome to push, and these sources have no outcomes —
// every source record inside the eligibility window is either forwarded or
// explicitly suppressed.
type SourceRouteInput struct {
	Scope           string
	InstallationID  string
	TargetType      string
	TargetUserID    string
	TargetChatID    string
	TargetMessageID string
	TargetThreadID  string
	// ProjectID scopes a TEAM route to one project (empty = whole
	// workspace). Rejected on inbox routes.
	ProjectID string
	// EventTypes selects a subset of the scope event catalog (empty = all).
	EventTypes []string
	// Enabled is a pointer so create can default to true and update can
	// leave the flag untouched when omitted.
	Enabled *bool
}

// ValidSourceEventTypes checks a source-specific subset of the event catalog.
func ValidSourceEventTypes(scope string, types []string) bool {
	for _, event := range types {
		switch scope {
		case RouteSourceInbox:
			if _, ok := notify.PreferenceGroupForType(event); !ok {
				return false
			}
		case RouteSourceActivity:
			if !notify.IsTeamActivityAction(event) {
				return false
			}
		case RouteSourceComment:
			if !notify.IsDeliverableCommentType(event) {
				return false
			}
		default:
			return false
		}
	}
	return IsSourceRouteScope(scope)
}

// resolveSourceTarget validates the source/filter scope, delegates destination
// verification to the shared pipeline, then checks consent for the exact scope.
func (s *Service) resolveSourceTarget(ctx context.Context, member db.Member, scope string, in SourceRouteInput, requireApproval bool) (resolvedTarget, error) {
	workspaceID := member.WorkspaceID
	if err := s.sourceScopeAuthority(ctx, member, scope); err != nil {
		return resolvedTarget{}, err
	}
	if !IsSourceRouteScope(scope) {
		return resolvedTarget{}, &InvalidRouteError{Field: "source_kind"}
	}
	if !ValidTargetTypes[in.TargetType] || (scope == RouteSourceInbox) != (in.TargetType == TargetMember) {
		return resolvedTarget{}, &InvalidRouteError{Field: "target_type"}
	}
	if !ValidSourceEventTypes(scope, in.EventTypes) {
		return resolvedTarget{}, &InvalidRouteError{Field: "event_types"}
	}
	var projectID pgtype.UUID
	if in.ProjectID != "" {
		if scope == RouteSourceInbox {
			return resolvedTarget{}, &InvalidRouteError{Field: "project_id"}
		}
		var err error
		projectID, err = util.ParseUUID(in.ProjectID)
		if err != nil {
			return resolvedTarget{}, &InvalidRouteError{Field: "project_id"}
		}
		// Reject hidden and missing projects identically before any external probe.
		if err := projectAuthority(ctx, s.Queries, workspaceID, projectID, member.UserID); errors.Is(err, ErrAuthorizationLost) {
			return resolvedTarget{}, &InvalidRouteError{Field: "project_id"}
		} else if err != nil {
			return resolvedTarget{}, err
		}
		if _, err := s.Queries.GetProjectInWorkspace(ctx, db.GetProjectInWorkspaceParams{ID: projectID, WorkspaceID: workspaceID}); errors.Is(err, pgx.ErrNoRows) {
			return resolvedTarget{}, &InvalidRouteError{Field: "project_id"}
		} else if err != nil {
			return resolvedTarget{}, fmt.Errorf("load route project: %w", err)
		}
	}
	// Store only addressing fields that belong to the chosen target shape.
	if in.TargetType == TargetMember {
		in.TargetChatID, in.TargetMessageID, in.TargetThreadID = "", "", ""
	} else {
		in.TargetUserID, in.TargetThreadID = "", ""
		if in.TargetType == TargetGroup {
			in.TargetMessageID = ""
		}
	}
	target, err := s.resolveDeliveryTarget(ctx, workspaceID, RouteInput{
		InstallationID: in.InstallationID, TargetType: in.TargetType,
		TargetUserID: in.TargetUserID, TargetChatID: in.TargetChatID,
		TargetMessageID: in.TargetMessageID, TargetThreadID: in.TargetThreadID,
	})
	if err != nil {
		return resolvedTarget{}, err
	}
	target.projectID = projectID
	if requireApproval && scope != RouteSourceInbox {
		if err := s.sourceTargetApproved(ctx, workspaceID, scope, projectID, target.installation.ID, target.targetKey); err != nil {
			return resolvedTarget{}, err
		}
	}
	return target, nil
}

// ResolveSourceTarget validates a source-route payload the way a save
// would (including the approval requirement).
func (s *Service) ResolveSourceTarget(ctx context.Context, member db.Member, scope string, in SourceRouteInput) (resolvedTarget, error) {
	return s.resolveSourceTarget(ctx, member, scope, in, true)
}

// ResolveSourceTargetForApproval skips the approval lookup — an approval
// cannot require itself.
func (s *Service) ResolveSourceTargetForApproval(ctx context.Context, member db.Member, scope string, in SourceRouteInput) (resolvedTarget, error) {
	return s.resolveSourceTarget(ctx, member, scope, in, false)
}

// sourceTargetApproved checks active consent for the exact project range
// and destination in the source scope. Team approvals
// have their own scope: an automation's approval is never borrowed.
func (s *Service) sourceTargetApproved(ctx context.Context, workspaceID pgtype.UUID, scope string, projectID, installationID pgtype.UUID, targetKey string) error {
	return sourceTargetApprovedWith(ctx, s.Queries, workspaceID, scope, projectID, installationID, targetKey)
}

func sourceTargetApprovedWith(ctx context.Context, q *db.Queries, workspaceID pgtype.UUID, scope string, projectID, installationID pgtype.UUID, targetKey string) error {
	approval, err := q.GetActiveLabrastroMessageSourceApprovedTarget(ctx, db.GetActiveLabrastroMessageSourceApprovedTargetParams{
		WorkspaceID:    workspaceID,
		SourceKind:     scope,
		ProjectID:      projectID,
		InstallationID: installationID,
		TargetKey:      targetKey,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrTargetNotApproved
	}
	if err != nil {
		return fmt.Errorf("%w: check approval: %v", ErrTargetUnverifiable, err)
	}
	if err := projectAuthority(ctx, q, workspaceID, projectID, approval.ApprovedBy); err != nil {
		return err
	}
	return nil
}

// withSourceRouteWrite runs fn inside the parent-integrity transaction,
// re-reading every local permission fresh before the commit: acting
// membership (+ admin role where the scope demands it), self-ownership for
// inbox routes, installation liveness, the member binding, and — for team
// saves — the scope's approval. External verification happened BEFORE this
// short transaction; nothing network-backed runs inside it.
func (s *Service) withSourceRouteWrite(ctx context.Context, workspaceID pgtype.UUID, scope string, member db.Member, target resolvedTarget, requireApproval bool, fn func(*db.Queries) error) error {
	adminRequired := scope != RouteSourceInbox
	return s.withParentLock(ctx, workspaceID, func(q *db.Queries) error {
		if target.projectID.Valid {
			if _, err := q.LockLabrastroMessageSourceProject(ctx, db.LockLabrastroMessageSourceProjectParams{ID: target.projectID, WorkspaceID: workspaceID}); errors.Is(err, pgx.ErrNoRows) {
				return &InvalidRouteError{Field: "project_id"}
			} else if err != nil {
				return err
			}
		}
		acting, err := q.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
			WorkspaceID: workspaceID, UserID: member.UserID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrAuthorizationLost
		}
		if err != nil {
			return err
		}
		if adminRequired && acting.Role != "owner" && acting.Role != "admin" {
			return ErrAuthorizationLost
		}
		if err := projectAuthority(ctx, q, workspaceID, target.projectID, acting.UserID); err != nil {
			return err
		}
		if scope == RouteSourceInbox && acting.UserID != target.userID {
			return ErrRouteNotSelf
		}
		inst, err := q.LockLabrastroMessageInstallation(ctx, db.LockLabrastroMessageInstallationParams{
			ID: target.installation.ID, WorkspaceID: workspaceID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return &InstallationInvalidError{Reason: "installation no longer exists"}
		}
		if err != nil {
			return err
		}
		if inst.Status != "active" {
			return &InstallationInvalidError{Reason: "installation is revoked"}
		}
		if target.targetType == TargetMember {
			if _, err := q.GetChannelUserBindingForDelivery(ctx, db.GetChannelUserBindingForDeliveryParams{
				WorkspaceID: workspaceID, InstallationID: inst.ID, MulticaUserID: target.userID,
			}); errors.Is(err, pgx.ErrNoRows) {
				return ErrMemberNotBound
			} else if err != nil {
				return err
			}
		} else if requireApproval {
			if err := sourceTargetApprovedWith(ctx, q, workspaceID, scope, target.projectID, inst.ID, target.targetKey); err != nil {
				return err
			}
		}
		return fn(q)
	})
}

// CreateSourceRoute saves a personal/team delivery rule. The acting member
// (resolved by the HTTP layer) is stamped as creator AND first updater;
// inbox routes additionally pin them as the sole legal target.
func (s *Service) CreateSourceRoute(ctx context.Context, member db.Member, in SourceRouteInput) (db.LabrastroMessageRoute, error) {
	target, err := s.resolveSourceTarget(ctx, member, in.Scope, in, true)
	if err != nil {
		return db.LabrastroMessageRoute{}, err
	}
	return s.createRoute(ctx, member.WorkspaceID, member, routeConfig{
		scope: in.Scope, target: target, conditions: ConditionSuccess, contentMode: ContentSummary,
		eventTypes: in.EventTypes, enabled: s.enabledOrDefault(RouteInput{Enabled: in.Enabled}, true, false),
	})
}

// sourceScopeAuthority refuses team-scope configuration to a member below
// admin BEFORE any target resolution — the permission boundary is judged on
// identity, not on whether the target happens to be approved. The write
// transaction re-checks it again against fresh state.
func (s *Service) sourceScopeAuthority(ctx context.Context, member db.Member, scope string) error {
	if scope == RouteSourceInbox {
		return nil
	}
	if !IsSourceRouteScope(scope) {
		return &InvalidRouteError{Field: "source_kind"}
	}
	acting, err := s.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
		WorkspaceID: member.WorkspaceID, UserID: member.UserID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrAuthorizationLost
	}
	if err != nil {
		return err
	}
	if acting.Role != "owner" && acting.Role != "admin" {
		return ErrAuthorizationLost
	}
	return nil
}

// normalizeEventTypes makes order and duplicate spelling irrelevant to identity.
func normalizeEventTypes(types []string) []string {
	out := append([]string{}, types...)
	slices.Sort(out)
	return slices.Compact(out)
}

// sourceRouteAuthority applies the same ownership rule to every service entry.
func (s *Service) sourceRouteAuthority(ctx context.Context, route db.LabrastroMessageRoute, member db.Member) error {
	if route.WorkspaceID != member.WorkspaceID {
		return ErrAuthorizationLost
	}
	if route.SourceKind == RouteSourceInbox && route.TargetUserID != member.UserID {
		return ErrRouteNotSelf
	}
	if err := s.sourceScopeAuthority(ctx, member, route.SourceKind); err != nil {
		return err
	}
	return projectAuthority(ctx, s.Queries, member.WorkspaceID, route.ProjectID, member.UserID)
}

// UpdateSourceRoute edits a personal/team route under optimistic
// concurrency. The scope never changes through an edit; disabling through
// an edit cancels the route's not-yet-started sends.
func (s *Service) UpdateSourceRoute(ctx context.Context, route db.LabrastroMessageRoute, member db.Member, expectedRevision int32, in SourceRouteInput) (db.LabrastroMessageRoute, error) {
	in.Scope = route.SourceKind
	if err := s.sourceRouteAuthority(ctx, route, member); err != nil {
		return db.LabrastroMessageRoute{}, err
	}
	target, err := s.resolveSourceTarget(ctx, member, route.SourceKind, in, true)
	if err != nil {
		return db.LabrastroMessageRoute{}, err
	}
	return s.updateRoute(ctx, route, member, expectedRevision, routeConfig{
		scope: route.SourceKind, target: target, conditions: route.Conditions, contentMode: route.ContentMode,
		eventTypes: in.EventTypes, enabled: s.enabledOrDefault(RouteInput{Enabled: in.Enabled}, false, route.Enabled),
	})
}

// SetSourceRouteEnabled flips a personal/team route's enabled flag. Enable
// re-resolves the target (verification + approval may have lapsed) and
// resets the eligibility boundary; disable cancels queued sends and never
// backfills the disabled window.
func (s *Service) SetSourceRouteEnabled(ctx context.Context, route db.LabrastroMessageRoute, member db.Member, enabled bool, expectedRevision int32) (db.LabrastroMessageRoute, error) {
	if err := s.sourceRouteAuthority(ctx, route, member); err != nil {
		return db.LabrastroMessageRoute{}, err
	}
	return s.setRouteEnabled(ctx, route, member, enabled, expectedRevision)
}

// sourceRouteInputFromRoute rebuilds the payload a route currently holds —
// the re-validation input for enable/test-send.
func sourceRouteInputFromRoute(route db.LabrastroMessageRoute) SourceRouteInput {
	return SourceRouteInput{
		Scope:           route.SourceKind,
		InstallationID:  util.UUIDToString(route.InstallationID),
		TargetType:      route.TargetType,
		TargetUserID:    util.UUIDToString(route.TargetUserID),
		TargetChatID:    route.TargetChatID.String,
		TargetMessageID: route.TargetMessageID.String,
		TargetThreadID:  route.TargetThreadID.String,
		ProjectID:       util.UUIDToString(route.ProjectID),
		EventTypes:      route.EventTypes,
	}
}

// ListSourceRoutes returns only the actor's own inbox rules and, for a
// current owner/admin, team rules. Membership is evaluated by the query.
func (s *Service) ListSourceRoutes(ctx context.Context, member db.Member, scope *string) ([]db.LabrastroMessageRoute, error) {
	var scopeArg pgtype.Text
	if scope != nil && *scope != "" {
		if !IsSourceRouteScope(*scope) {
			return nil, &InvalidRouteError{Field: "source_kind"}
		}
		scopeArg = pgtype.Text{String: *scope, Valid: true}
	}
	routes, err := s.Queries.ListLabrastroMessageSourceRoutes(ctx, db.ListLabrastroMessageSourceRoutesParams{
		WorkspaceID: member.WorkspaceID,
		UserID:      member.UserID,
		SourceKind:  scopeArg,
	})
	if routes == nil {
		routes = []db.LabrastroMessageRoute{}
	}
	return routes, err
}

// ---- team target approvals ----

// ApproveSourceTarget grants the (source scope, project, bot, target) approval. The
// caller resolved the target first so the approval covers the VERIFIED chat.
func (s *Service) ApproveSourceTarget(ctx context.Context, workspaceID pgtype.UUID, scope string, approver db.Member, target resolvedTarget) (db.LabrastroMessageApprovedTarget, error) {
	var row db.LabrastroMessageApprovedTarget
	err := s.withSourceRouteWrite(ctx, workspaceID, scope, approver, target, false, func(q *db.Queries) error {
		var err error
		row, err = q.ApproveLabrastroMessageSourceTarget(ctx, db.ApproveLabrastroMessageSourceTargetParams{
			WorkspaceID:    workspaceID,
			InstallationID: target.installation.ID,
			TargetKey:      target.targetKey,
			TargetType:     target.targetType,
			SourceKind:     scope,
			ProjectID:      target.projectID,
			ApprovedBy:     approver.UserID,
		})
		return err
	})
	if isUniqueViolation(err) {
		return row, ErrRouteAlreadyExists
	}
	return row, err
}

// RevokeSourceTarget soft-revokes one team approval and cancels the
// not-yet-started sends against the frozen target in the SAME transaction.
func (s *Service) RevokeSourceTarget(ctx context.Context, member db.Member, target db.LabrastroMessageApprovedTarget) (int, error) {
	workspaceID, scope := member.WorkspaceID, target.SourceKind
	if target.WorkspaceID != workspaceID || scope == RouteSourceInbox {
		return 0, ErrAuthorizationLost
	}
	if err := s.sourceScopeAuthority(ctx, member, scope); err != nil {
		return 0, err
	}
	if err := projectAuthority(ctx, s.Queries, workspaceID, target.ProjectID, member.UserID); err != nil {
		return 0, err
	}
	cancelled := 0
	err := s.withParentLock(ctx, workspaceID, func(q *db.Queries) error {
		revoked, err := q.RevokeLabrastroMessageSourceTarget(ctx, db.RevokeLabrastroMessageSourceTargetParams{
			ID:             target.ID,
			WorkspaceID:    workspaceID,
			SourceKind:     scope,
			ProjectID:      target.ProjectID,
			InstallationID: target.InstallationID,
			TargetKey:      target.TargetKey,
		})
		if err != nil {
			return err
		}
		if len(revoked) == 0 {
			return ErrApprovedTargetNotFound
		}
		rows, err := q.CancelLabrastroMessageDeliveriesBySourceTarget(ctx, db.CancelLabrastroMessageDeliveriesBySourceTargetParams{
			WorkspaceID:    workspaceID,
			SourceKind:     pgtype.Text{String: scope, Valid: true},
			ProjectID:      target.ProjectID,
			InstallationID: target.InstallationID,
			TargetKey:      target.TargetKey,
			ErrorCode:      pgtype.Text{String: ErrorCodeTargetNotApproved, Valid: true},
			LastError:      pgtype.Text{String: "target approval revoked", Valid: true},
		})
		cancelled = len(rows)
		return err
	})
	return cancelled, err
}

// ListSourceApprovedTargets returns active team approvals visible to the actor.
func (s *Service) ListSourceApprovedTargets(ctx context.Context, member db.Member) ([]db.LabrastroMessageApprovedTarget, error) {
	if err := s.sourceScopeAuthority(ctx, member, RouteSourceActivity); err != nil {
		return nil, err
	}
	hidden, err := projectaccess.ForPrincipals(ctx, s.Queries, member.WorkspaceID, member.UserID)
	if err != nil {
		return nil, err
	}
	rows, err := s.Queries.ListLabrastroMessageSourceApprovedTargets(ctx, member.WorkspaceID)
	if err != nil {
		return nil, err
	}
	visible := make([]db.LabrastroMessageApprovedTarget, 0, len(rows))
	for _, row := range rows {
		if hidden.CanSeeProject(row.ProjectID) {
			visible = append(visible, row)
		}
	}
	return visible, nil
}

// ---- records ----

// ListRouteDeliveries returns the record page for one personal/team route.
// Rows are the projection (no snapshots), same as the automation listing.
func (s *Service) ListRouteDeliveries(ctx context.Context, member db.Member, route db.LabrastroMessageRoute, status *string, limit, offset int32) ([]db.ListLabrastroMessageDeliveriesByRouteRow, error) {
	if err := s.sourceRouteAuthority(ctx, route, member); err != nil {
		return nil, err
	}
	workspaceID := member.WorkspaceID
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var statusArg pgtype.Text
	if status != nil && *status != "" {
		statusArg = pgtype.Text{String: *status, Valid: true}
	}
	rows, err := s.Queries.ListLabrastroMessageDeliveriesByRoute(ctx, db.ListLabrastroMessageDeliveriesByRouteParams{
		WorkspaceID: workspaceID,
		RouteID:     route.ID,
		Status:      statusArg,
		Limit:       limit,
		Offset:      offset,
	})
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if deliveryFromNewerRouteRevision(route, row.RouteRevision) {
			return nil, ErrRouteNotFound
		}
	}
	return rows, nil
}

// A concurrent edit can retarget a team route to a private project. Return
// only records covered by the route snapshot whose scope was authorized.
func deliveryFromNewerRouteRevision(route db.LabrastroMessageRoute, revision pgtype.Int4) bool {
	return revision.Valid && revision.Int32 > route.Revision
}

// RetryRouteDelivery re-queues a failed/uncertain delivery of ONE route —
// using the shared retry transition after checking the immutable route
// identity. A delivery from another route (or workspace) is not found, and so
// is one outside the request's bound on projects (hidden).
func (s *Service) RetryRouteDelivery(ctx context.Context, member db.Member, route db.LabrastroMessageRoute, deliveryID pgtype.UUID, hidden projectaccess.Hidden) (db.LabrastroMessageDelivery, error) {
	if err := s.sourceRouteAuthority(ctx, route, member); err != nil {
		return db.LabrastroMessageDelivery{}, err
	}
	workspaceID := member.WorkspaceID
	d, err := s.Queries.GetLabrastroMessageDelivery(ctx, db.GetLabrastroMessageDeliveryParams{
		ID: deliveryID, WorkspaceID: workspaceID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return db.LabrastroMessageDelivery{}, ErrDeliveryNotFound
	}
	if err != nil {
		return db.LabrastroMessageDelivery{}, fmt.Errorf("load delivery: %w", err)
	}
	if d.RouteID != route.ID || deliveryFromNewerRouteRevision(route, d.RouteRevision) {
		return db.LabrastroMessageDelivery{}, ErrDeliveryNotFound
	}
	// A record the member may no longer read is not theirs to send again.
	if err := s.sourceDeliveryAuthority(ctx, d, hidden, member.UserID); err != nil {
		return db.LabrastroMessageDelivery{}, err
	}
	return s.retryDelivery(ctx, d)
}

// GetSourceDelivery loads one record with its receipt ledger for a source
// route. The delivery must belong to the route in the path.
func (s *Service) GetSourceDelivery(ctx context.Context, member db.Member, route db.LabrastroMessageRoute, deliveryID pgtype.UUID, hidden projectaccess.Hidden) (db.LabrastroMessageDelivery, []db.LabrastroMessageReceipt, error) {
	if err := s.sourceRouteAuthority(ctx, route, member); err != nil {
		return db.LabrastroMessageDelivery{}, nil, err
	}
	workspaceID := member.WorkspaceID
	d, receipts, err := s.GetDeliveryRecords(ctx, workspaceID, deliveryID)
	if err != nil {
		return db.LabrastroMessageDelivery{}, nil, err
	}
	if d.RouteID != route.ID || deliveryFromNewerRouteRevision(route, d.RouteRevision) {
		return db.LabrastroMessageDelivery{}, nil, ErrDeliveryNotFound
	}
	if err := s.sourceDeliveryAuthority(ctx, d, hidden, member.UserID); err != nil {
		return db.LabrastroMessageDelivery{}, nil, err
	}
	return d, receipts, nil
}

// sourceDeliveryAuthority re-judges, at read time, the sight of what a record's
// frozen snapshots quote: the project range it was decided in and the issue its
// source record belongs to. The request's bound comes first: an agent run is
// bounded by its originator and the agent's owner together, while the fresh
// read below knows only the member. A send-gate refusal keeps the content for
// audit, so a delivery cancelled for lost authorization is refused outright,
// and so is a reference that cannot be read. Every refusal is a missing record.
func (s *Service) sourceDeliveryAuthority(ctx context.Context, d db.LabrastroMessageDelivery, hidden projectaccess.Hidden, userID pgtype.UUID) error {
	if d.Status == DeliveryStatusCancelled && d.ErrorCode.String == ErrorCodeAuthorizationLost {
		return ErrDeliveryNotFound
	}
	issueID, readable := sourceIssueID(d.SourceRef)
	if !readable || d.SourceProjectID.Valid && !hidden.CanSeeProject(d.SourceProjectID) {
		return ErrDeliveryNotFound
	}
	refused := func(err error) error {
		if errors.Is(err, ErrAuthorizationLost) {
			return ErrDeliveryNotFound
		}
		return err
	}
	if err := refused(projectAuthority(ctx, s.Queries, d.WorkspaceID, d.SourceProjectID, userID)); err != nil {
		return err
	}
	return refused(s.inboxSourceAuthority(ctx, d.WorkspaceID, issueID, userID, hidden))
}

// sourceIssueID reads the issue a record's frozen reference names. A record
// without one is legitimate; a reference that names an issue it cannot parse
// is not, and names nothing anybody can vouch for.
func sourceIssueID(raw []byte) (pgtype.UUID, bool) {
	var ref sourceRef
	if json.Unmarshal(raw, &ref) != nil {
		return pgtype.UUID{}, len(raw) == 0
	}
	if ref.IssueID == "" {
		return pgtype.UUID{}, true
	}
	id, err := util.ParseUUID(ref.IssueID)
	return id, err == nil
}

// TestSourceSend exercises the REAL send path for one personal/team rule
// with a synthetic message — the source-scope twin of TestSend. NO check is
// skipped: acting-member gate (HTTP), scope ownership, target verification
// and scope approval, workspace liveness and the lease protocol all apply.
func (s *Service) TestSourceSend(ctx context.Context, route db.LabrastroMessageRoute, member db.Member) (db.LabrastroMessageDelivery, error) {
	if err := s.sourceRouteAuthority(ctx, route, member); err != nil {
		return db.LabrastroMessageDelivery{}, err
	}
	if _, err := s.ResolveSourceTarget(ctx, member, route.SourceKind, sourceRouteInputFromRoute(route)); err != nil {
		return db.LabrastroMessageDelivery{}, err
	}
	return s.executeTestSend(ctx, route, member)
}
