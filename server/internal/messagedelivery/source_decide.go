package messagedelivery

// Candidates already collapse all equivalent routes to the best matching
// authorized rule. We freeze one decision per source/normalized target,
// checking the selected route again under the lock used by configuration
// writes. Source cursors include their last ID until all its targets drain.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/notify"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// ---- inbox (personal) ----

// scanInboxSourceDecisions judges one page of inbox_item × personal-route
// pairs.
func (s *Service) scanInboxSourceDecisions(ctx context.Context, cur scanCursor) (scanCursor, error) {
	rows, err := s.Queries.ListLabrastroMessageInboxSourceCandidates(ctx, db.ListLabrastroMessageInboxSourceCandidatesParams{
		ScanFrom:    pgtype.Timestamptz{Time: cur.ts.Add(-sourceScanOverlap), Valid: true},
		ScanThrough: pgtype.Timestamptz{Time: cur.cycleStarted, Valid: true},
		AfterID:     cur.id,
		UpperID:     cur.upperID,
		Limit:       scanPageLimit,
	})
	if err != nil {
		return cur, err
	}
	if len(rows) == 0 {
		return cur, nil
	}
	for _, row := range rows {
		if err := s.decideInboxPair(ctx, row); err != nil {
			// The page is NOT advanced on failure: the next tick re-reads
			// it. A preference lookup error must never be judged as
			// "unmuted", and a failed page must never lose rows.
			return cur, err
		}
	}
	cur.id = rows[len(rows)-1].ItemID
	cur.nonempty = true
	return cur, nil
}

// decideInboxPair freezes one inbox forwarding decision. The route's target
// is definitionally the item's recipient (the scan JOIN enforces it), so
// the personal surface can only ever forward a member's OWN items to their
// OWN chat.
func (s *Service) decideInboxPair(ctx context.Context, row db.ListLabrastroMessageInboxSourceCandidatesRow) error {
	refID := util.UUIDToString(row.ItemID)
	instID := util.UUIDToString(row.InstallationID)
	ident := ""
	if row.IssueNumber.Valid {
		ident = issueIdentifier(row.WorkspaceIssuePrefix, row.IssueNumber.Int32)
	}
	// Authorized outcomes retain content for the audit trail, including
	// preference/filter suppression. Lost source access clears it below.
	content := buildInboxContent(row, ident, s.AppURL, row.WorkspaceSlug)
	ref := sourceRef{
		SourceKind:      SourceKindInbox,
		InboxItemID:     refID,
		IssueID:         util.UUIDToString(row.ItemIssueID),
		IssueIdentifier: ident,
	}
	var details struct {
		CommentID string `json:"comment_id"`
	}
	if err := json.Unmarshal(row.ItemDetails, &details); err == nil {
		if _, err := util.ParseUUID(details.CommentID); err == nil {
			ref.CommentID = details.CommentID
		}
	}
	base := sourceDecision{
		scope: RouteSourceInbox, workspaceID: row.ItemWorkspaceID, sourceRefID: row.ItemID,
		routeID: row.RouteID, routeRevision: row.RouteRevision,
		sourceCreatedAt: row.ItemCreatedAt.Time,
		installationID:  row.InstallationID, targetKey: row.TargetKey,
		kind: SourceKindInbox, content: content, ref: ref,
	}
	if err := s.inboxSourceAuthority(ctx, row.ItemWorkspaceID, row.ItemIssueID, row.RecipientID, projectaccess.Hidden{}); err != nil {
		if !errors.Is(err, ErrAuthorizationLost) {
			return err
		}
		base.status, base.errorCode = DeliveryStatusSuppressed, ErrorCodeAuthorizationLost
		base.content, base.ref = contentSnapshot{}, sourceRef{}
		return s.insertSourceDecision(ctx, base)
	}
	// The event filter is judged here (not in SQL) so a filtered-out pair
	// is RECORDED as suppressed — editing the filter later must not replay
	// the events it used to exclude.
	if len(row.EventTypes) > 0 && !containsString(row.EventTypes, row.ItemType) {
		base.status, base.errorCode = DeliveryStatusSuppressed, ErrorCodeConditionMismatch
		return s.insertSourceDecision(ctx, base)
	}
	// Mute semantics are the SAME preference check the inbox listeners
	// applied when creating the item, read with this page: an item muted after
	// it persisted is not forwarded, and an unreadable preference table is
	// NEVER treated as "not muted" — the pair stays undecided (the page
	// aborts, the cursor holds) until preferences can be read again.
	muted, err := preferenceMuted(row.Preferences, row.ItemType)
	if err != nil {
		return fmt.Errorf("judge mute for inbox item %s: %w", refID, err)
	}
	if muted {
		base.status, base.errorCode = DeliveryStatusSuppressed, ErrorCodeRecipientMuted
		return s.insertSourceDecision(ctx, base)
	}

	target := targetSnapshot{
		TargetType:   row.TargetType,
		ChannelType:  row.ChannelType,
		Installation: instID,
		UserID:       util.UUIDToString(row.TargetUserID),
	}
	// Snapshot only. The send gate resolves this pinned binding again.
	target.OpenID = row.ChannelUserID
	base.status, base.target = DeliveryStatusQueued, target
	return s.insertSourceDecision(ctx, base)
}

// inboxMuted reads the recipient's live preference. A query failure is an
// error, never a verdict (fail closed).
func (s *Service) inboxMuted(ctx context.Context, workspaceID, userID pgtype.UUID, itemType string) (bool, error) {
	rows, err := s.Queries.ListNotificationPreferencesByUsers(ctx, db.ListNotificationPreferencesByUsersParams{
		WorkspaceID: workspaceID,
		UserIds:     []pgtype.UUID{userID},
	})
	if err != nil {
		return false, err
	}
	if len(rows) == 0 {
		return false, nil
	}
	return preferenceMuted(rows[0].Preferences, itemType)
}

func preferenceMuted(raw []byte, itemType string) (bool, error) {
	if raw == nil {
		return false, nil
	}
	var prefs map[string]string
	if err := json.Unmarshal(raw, &prefs); err != nil {
		return false, fmt.Errorf("parse notification preference: %w", err)
	}
	return notify.IsMuted(prefs, itemType), nil
}

func containsString(list []string, v string) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}

// ---- team activity ----

// scanActivitySourceDecisions judges one page of activity_log × team-route
// pairs. The action whitelist is definitional SQL; the project filter is
// judged here so a scoped-out pair is recorded, not rescanned forever.
func (s *Service) scanActivitySourceDecisions(ctx context.Context, cur scanCursor) (scanCursor, error) {
	rows, err := s.Queries.ListLabrastroMessageActivitySourceCandidates(ctx, db.ListLabrastroMessageActivitySourceCandidatesParams{
		ScanFrom:    pgtype.Timestamptz{Time: cur.ts.Add(-sourceScanOverlap), Valid: true},
		ScanThrough: pgtype.Timestamptz{Time: cur.cycleStarted, Valid: true},
		AfterID:     cur.id,
		UpperID:     cur.upperID,
		Limit:       scanPageLimit,
	})
	if err != nil {
		return cur, err
	}
	if len(rows) == 0 {
		return cur, nil
	}
	details := make([]*activityDetails, len(rows))
	var refs db.ListLabrastroMessageAssigneesParams
	for i, row := range rows {
		var d activityDetails
		if json.Unmarshal(row.ActivityDetails, &d) != nil {
			continue
		}
		details[i] = &d
		if row.ActivityAction == notify.ActivityActionAssigneeChanged {
			refsFor := func(kind, raw string) {
				if id, err := util.ParseUUID(raw); err == nil {
					refs.Workspaces = append(refs.Workspaces, row.ActivityWorkspaceID)
					refs.Ids = append(refs.Ids, id)
					refs.Kinds = append(refs.Kinds, kind)
				}
			}
			refsFor(d.FromType, d.FromID)
			refsFor(d.ToType, d.ToID)
		}
	}
	names := assigneeNames{}
	if len(refs.Ids) > 0 {
		// Display only. Preserve the type and ID if lookup fails.
		found, err := s.Queries.ListLabrastroMessageAssignees(ctx, refs)
		if err == nil {
			for _, ref := range found {
				names[assigneeKey{ref.WorkspaceID, ref.EntityID, ref.Kind}] = ref.DisplayName
			}
		}
	}
	for i, row := range rows {
		if err := s.decideActivityPair(ctx, row, details[i], names); err != nil {
			return cur, err
		}
	}
	cur.id = rows[len(rows)-1].ActivityID
	cur.nonempty = true
	return cur, nil
}

type activityDetails struct {
	From string `json:"from"`
	To   string `json:"to"`
	assigneeChangeSnapshot
}

type assigneeKey struct {
	workspace, id pgtype.UUID
	kind          string
}
type assigneeNames map[assigneeKey]string

func (s *Service) decideActivityPair(ctx context.Context, row db.ListLabrastroMessageActivitySourceCandidatesRow, details *activityDetails, names assigneeNames) error {
	refID := util.UUIDToString(row.ActivityID)
	instID := util.UUIDToString(row.InstallationID)
	projectMatches, err := s.teamProjectMatches(ctx, row.ActivityWorkspaceID, row.IssueProjectID, row.RouteProjectID)
	if err != nil {
		return err
	}
	if !projectMatches || (len(row.EventTypes) > 0 && !containsString(row.EventTypes, row.ActivityAction)) {
		return s.insertSourceDecision(ctx, sourceDecision{
			scope: RouteSourceActivity, workspaceID: row.ActivityWorkspaceID, sourceRefID: row.ActivityID,
			routeID: row.RouteID, routeRevision: row.RouteRevision,
			sourceCreatedAt: row.ActivityCreatedAt.Time, projectID: row.RouteProjectID,
			installationID: row.InstallationID, targetKey: row.TargetKey,
			kind: SourceKindActivity, status: DeliveryStatusSuppressed,
			errorCode: ErrorCodeConditionMismatch,
		})
	}
	target := targetSnapshot{
		TargetType:   row.TargetType,
		ChannelType:  row.ChannelType,
		Installation: instID,
		ChatID:       row.TargetChatID.String,
		MessageID:    row.TargetMessageID.String,
		ThreadID:     row.TargetThreadID.String,
	}
	ident := issueIdentifier(row.WorkspaceIssuePrefix, row.IssueNumber)
	actor := actorName(row.ActivityActorType.String, row.ActorMemberName, row.ActorAgentName)
	if details == nil {
		// details is written by the activity listeners as a JSON object;
		// a malformed record is not deliverable content.
		return s.insertSourceDecision(ctx, sourceDecision{
			scope: RouteSourceActivity, workspaceID: row.ActivityWorkspaceID, sourceRefID: row.ActivityID,
			routeID: row.RouteID, routeRevision: row.RouteRevision,
			sourceCreatedAt: row.ActivityCreatedAt.Time, projectID: row.RouteProjectID,
			installationID: row.InstallationID, targetKey: row.TargetKey,
			kind: SourceKindActivity, status: DeliveryStatusSuppressed,
			errorCode: ErrorCodeConditionMismatch,
		})
	}
	var change string
	var assigneeChange *assigneeChangeSnapshot
	switch row.ActivityAction {
	case notify.ActivityActionStatusChanged:
		change = notify.StatusLabel(details.From) + " → " + notify.StatusLabel(details.To)
	case notify.ActivityActionAssigneeChanged:
		assigneeChange = &details.assigneeChangeSnapshot
		change = "changed assignee: " + names.assigneeLabel(row.ActivityWorkspaceID, details.FromType, details.FromID) +
			" → " + names.assigneeLabel(row.ActivityWorkspaceID, details.ToType, details.ToID)
	}
	content := buildTeamContent(SourceKindActivity, row.ActivityAction, actor, change,
		row.IssueTitle, ident, s.AppURL, row.WorkspaceSlug)
	content.AssigneeChange = assigneeChange
	ref := sourceRef{
		SourceKind:      SourceKindActivity,
		ActivityID:      refID,
		IssueID:         util.UUIDToString(row.ActivityIssueID),
		IssueIdentifier: ident,
	}
	return s.insertSourceDecision(ctx, sourceDecision{
		scope: RouteSourceActivity, workspaceID: row.ActivityWorkspaceID, sourceRefID: row.ActivityID,
		routeID: row.RouteID, routeRevision: row.RouteRevision,
		sourceCreatedAt: row.ActivityCreatedAt.Time, projectID: row.RouteProjectID,
		installationID: row.InstallationID, targetKey: row.TargetKey,
		kind: SourceKindActivity, status: DeliveryStatusQueued,
		target: target, content: content, ref: ref,
	})
}

// assigneeLabel keeps the type visible, including for identically named
// members and agents. Name lookup is best effort within the source workspace;
// missing records or lookup failures retain the original type and ID.
func (names assigneeNames) assigneeLabel(workspaceID pgtype.UUID, refType, refID string) string {
	if refType == "" && refID == "" {
		return "Unassigned"
	}
	label := refType
	switch refType {
	case "member":
		label = "Member"
	case "agent":
		label = "Agent"
	case "":
		label = "Assignee"
	}
	name := refID
	if id, err := util.ParseUUID(refID); err == nil {
		if display := names[assigneeKey{workspaceID, id, refType}]; strings.TrimSpace(display) != "" {
			name = display
		}
	}
	return strings.TrimSpace(label + " " + name)
}

func actorName(actorType string, memberName, agentName pgtype.Text) string {
	switch actorType {
	case "member":
		return memberName.String
	case "agent":
		return agentName.String
	}
	return ""
}

// ---- team comments ----

// scanCommentSourceDecisions judges one page of comment × team-route pairs.
// Only plain comments are sources (definitional SQL, see the query).
func (s *Service) scanCommentSourceDecisions(ctx context.Context, cur scanCursor) (scanCursor, error) {
	rows, err := s.Queries.ListLabrastroMessageCommentSourceCandidates(ctx, db.ListLabrastroMessageCommentSourceCandidatesParams{
		ScanFrom:    pgtype.Timestamptz{Time: cur.ts.Add(-sourceScanOverlap), Valid: true},
		ScanThrough: pgtype.Timestamptz{Time: cur.cycleStarted, Valid: true},
		AfterID:     cur.id,
		UpperID:     cur.upperID,
		Limit:       scanPageLimit,
	})
	if err != nil {
		return cur, err
	}
	if len(rows) == 0 {
		return cur, nil
	}
	for _, row := range rows {
		if err := s.decideCommentPair(ctx, row); err != nil {
			return cur, err
		}
	}
	cur.id = rows[len(rows)-1].CommentID
	cur.nonempty = true
	return cur, nil
}

func (s *Service) decideCommentPair(ctx context.Context, row db.ListLabrastroMessageCommentSourceCandidatesRow) error {
	refID := util.UUIDToString(row.CommentID)
	instID := util.UUIDToString(row.InstallationID)
	projectMatches, err := s.teamProjectMatches(ctx, row.CommentWorkspaceID, row.IssueProjectID, row.RouteProjectID)
	if err != nil {
		return err
	}
	if !projectMatches || (len(row.EventTypes) > 0 && !containsString(row.EventTypes, notify.CommentTypeDeliverable)) {
		return s.insertSourceDecision(ctx, sourceDecision{
			scope: RouteSourceComment, workspaceID: row.CommentWorkspaceID, sourceRefID: row.CommentID,
			routeID: row.RouteID, routeRevision: row.RouteRevision,
			sourceCreatedAt: row.CommentCreatedAt.Time, projectID: row.RouteProjectID,
			installationID: row.InstallationID, targetKey: row.TargetKey,
			kind: SourceKindComment, status: DeliveryStatusSuppressed,
			errorCode: ErrorCodeConditionMismatch,
		})
	}
	target := targetSnapshot{
		TargetType:   row.TargetType,
		ChannelType:  row.ChannelType,
		Installation: instID,
		ChatID:       row.TargetChatID.String,
		MessageID:    row.TargetMessageID.String,
		ThreadID:     row.TargetThreadID.String,
	}
	ident := issueIdentifier(row.WorkspaceIssuePrefix, row.IssueNumber)
	author := actorName(row.CommentAuthorType, row.AuthorMemberName, row.AuthorAgentName)
	content := buildTeamContent(SourceKindComment, notify.CommentTypeDeliverable, author, "commented",
		row.IssueTitle, ident, s.AppURL, row.WorkspaceSlug)
	content.Body = truncateRunes(row.CommentContent, maxOutputRunes)
	content.Text += "\n\n" + content.Body
	ref := sourceRef{
		SourceKind:      SourceKindComment,
		CommentID:       refID,
		ParentCommentID: util.UUIDToString(row.CommentParentID),
		IssueID:         util.UUIDToString(row.CommentIssueID),
		IssueIdentifier: ident,
	}
	return s.insertSourceDecision(ctx, sourceDecision{
		scope: RouteSourceComment, workspaceID: row.CommentWorkspaceID, sourceRefID: row.CommentID,
		routeID: row.RouteID, routeRevision: row.RouteRevision,
		sourceCreatedAt: row.CommentCreatedAt.Time, projectID: row.RouteProjectID,
		installationID: row.InstallationID, targetKey: row.TargetKey,
		kind: SourceKindComment, status: DeliveryStatusQueued,
		target: target, content: content, ref: ref,
	})
}

// ---- content builders ----

// buildInboxContent renders the personal forwarding message: the item's own
// title/body (exactly what the recipient already sees in their inbox) plus
// the issue link. No detail beyond the record is read.
func buildInboxContent(row db.ListLabrastroMessageInboxSourceCandidatesRow, issueIdent, appURL, workspaceSlug string) contentSnapshot {
	snap := contentSnapshot{
		SourceKind:      SourceKindInbox,
		Summary:         row.ItemTitle,
		IssueIdentifier: issueIdent,
	}
	var b strings.Builder
	b.WriteString(row.ItemTitle)
	if row.ItemBody.Valid && strings.TrimSpace(row.ItemBody.String) != "" {
		body := truncateRunes(strings.TrimSpace(row.ItemBody.String), maxOutputRunes)
		snap.Body = body
		b.WriteString("\n\n")
		b.WriteString(body)
	}
	if appURL != "" && workspaceSlug != "" && issueIdent != "" {
		snap.Link = strings.TrimRight(appURL, "/") + "/" + workspaceSlug + "/issues/" + issueIdent
	}
	snap.Text = b.String()
	return snap
}

// buildTeamContent renders the team-event message headline. Comment bodies
// are appended by the caller (they carry the comment text; activity events
// carry none).
func buildTeamContent(kind, action, actor, change, issueTitle, issueIdent, appURL, workspaceSlug string) contentSnapshot {
	snap := contentSnapshot{
		SourceKind:      kind,
		ActorName:       actor,
		Change:          change,
		IssueTitle:      issueTitle,
		IssueIdentifier: issueIdent,
	}
	headline := issueIdent
	if headline == "" {
		headline = issueTitle
	} else {
		headline += " " + issueTitle
	}
	verb := change
	if verb == "" {
		verb = action
	}
	who := actor
	if who != "" {
		who += " "
	}
	snap.Summary = who + verb + ": " + headline
	if appURL != "" && workspaceSlug != "" && issueIdent != "" {
		snap.Link = strings.TrimRight(appURL, "/") + "/" + workspaceSlug + "/issues/" + issueIdent
	}
	snap.Text = snap.Summary
	return snap
}
