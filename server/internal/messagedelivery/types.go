// Package messagedelivery implements the Labrastro result-delivery module
// (OL-25): saved rules ("结果推送") that push automation results to Feishu
// members, group chats and topics, with durable PostgreSQL-backed delivery
// decisions, lease-claimed sending, compensation scanning and a per-shard
// external receipt ledger.
//
// The module owns NO execution semantics: it never starts, re-runs or
// re-queues an automation. It only reads terminal automation results that
// already exist in autopilot_run (and the linked issue), decides once per
// (source event, normalized target), and delivers the frozen content.
//
// Reliability model (OL-23 plan):
//
//   - The unique dedup key on labrastro_message_delivery is the exactly-once
//     DECISION guarantee. The lease is only a scheduling optimization.
//   - EventBus wakeups are a latency hint. The compensator re-derives the
//     full missing set from persisted rows, so a lost event, a crash between
//     the source commit and the decision insert, or a second replica is
//     always recovered.
//   - A send whose outcome nobody observed becomes "uncertain", never
//     silently retried; manual retries replay the SAME per-shard send UUID.
package messagedelivery

import (
	"errors"
	"fmt"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Delivery lifecycle statuses stored in labrastro_message_delivery.status.
const (
	DeliveryStatusQueued     = "queued"
	DeliveryStatusSending    = "sending"
	DeliveryStatusSent       = "sent"
	DeliveryStatusFailed     = "failed"
	DeliveryStatusUncertain  = "uncertain"
	DeliveryStatusCancelled  = "cancelled"
	DeliveryStatusSuppressed = "suppressed"
)

// Source kinds. run_only / create_issue read terminal autopilot_run rows;
// test_send records manual test sends for audit. OL-27 adds the three
// persisted personal/team sources: an inbox item (forwarded to the
// recipient's own DM), and the two canonical team records — an activity log
// entry (status/assignee changes) and a plain comment. The route-level
// source SCOPE uses the shorter vocabulary below (RouteSource*).
const (
	SourceKindRunOnly     = "run_only"
	SourceKindCreateIssue = "create_issue"
	SourceKindTestSend    = "test_send"
	SourceKindUnknown     = "unknown"
	SourceKindInbox       = "inbox"
	SourceKindActivity    = "activity"
	SourceKindComment     = "comment"
)

// Route source scopes stored in labrastro_message_route.source_kind.
// 'run' is the OL-25 automation scope; the other three are the OL-27
// persistent sources. Every non-run scope leaves autopilot_id NULL — a
// personal or project id never impersonates an automation id.
const (
	RouteSourceRun      = "run"
	RouteSourceInbox    = "inbox"
	RouteSourceActivity = "activity"
	RouteSourceComment  = "comment"
)

// IsSourceRouteScope reports whether a route source scope is one of the
// OL-27 persistent sources.
func IsSourceRouteScope(kind string) bool {
	return kind == RouteSourceInbox || kind == RouteSourceActivity || kind == RouteSourceComment
}

// routeScopeSourceKind maps a route scope onto the delivery source_kind it
// produces.
func routeScopeSourceKind(scope string) string {
	switch scope {
	case RouteSourceInbox:
		return SourceKindInbox
	case RouteSourceActivity:
		return SourceKindActivity
	case RouteSourceComment:
		return SourceKindComment
	}
	return SourceKindUnknown
}

// Route target types.
const (
	TargetMember = "member"
	TargetGroup  = "group"
	TargetTopic  = "topic"
)

// Route condition values: which run outcomes the route delivers.
const (
	ConditionSuccess = "success"
	ConditionFailure = "failure"
	ConditionAll     = "all"
)

// Route content modes: digest only, or digest plus the run's final output.
const (
	ContentSummary    = "summary"
	ContentWithOutput = "with_output"
)

// Stable machine-readable error codes recorded on delivery rows and
// returned by the HTTP API. The strings are contract; the sentences next to
// them are not.
const (
	ErrorCodeRouteDisabled       = "route_disabled"
	ErrorCodeRouteDeleted        = "route_deleted"
	ErrorCodeSourceArchived      = "source_archived"
	ErrorCodeSourceMissing       = "source_missing"
	ErrorCodeConditionMismatch   = "condition_mismatch"
	ErrorCodeMemberUnbound       = "member_unbound"
	ErrorCodeInstallationRevoked = "installation_revoked"
	ErrorCodeInstallationMissing = "installation_missing"
	ErrorCodeSendRejected        = "send_rejected"
	ErrorCodeSendTransient       = "send_transient"
	ErrorCodeSenderUnavailable   = "sender_unavailable"
	ErrorCodeAttemptsExhausted   = "attempts_exhausted"
	ErrorCodeLeaseExpired        = "lease_expired"
	ErrorCodeSendAmbiguous       = "send_ambiguous"
	// Target-verification verdicts (review R1) and authorization-loss
	// handling (review R2).
	ErrorCodeTargetUnverifiable  = "route_target_unverifiable"
	ErrorCodeTargetUnreachable   = "route_target_unreachable"
	ErrorCodeTopicAnchorMismatch = "route_topic_anchor_mismatch"
	ErrorCodeAuthorizationLost   = "route_authorization_lost"
	ErrorCodeTargetNotApproved   = "route_target_not_approved"
	// OL-27: the recipient's preference mutes this notification (recorded
	// on the suppressed decision, re-checked again at send time).
	ErrorCodeRecipientMuted = "recipient_muted"
)

// ValidRouteConditions / ValidContentModes are the accepted API values.
var ValidRouteConditions = map[string]bool{
	ConditionSuccess: true,
	ConditionFailure: true,
	ConditionAll:     true,
}

var ValidContentModes = map[string]bool{
	ContentSummary:    true,
	ContentWithOutput: true,
}

var ValidTargetTypes = map[string]bool{
	TargetMember: true,
	TargetGroup:  true,
	TargetTopic:  true,
}

// TargetKey is the canonical identity of a delivery target. Two routes with
// the same key are the same destination for dedup purposes, no matter how
// they were entered.
func TargetKey(targetType string, targetUserID, targetChatID, targetMessageID string) string {
	switch targetType {
	case TargetMember:
		return "member:" + targetUserID
	case TargetGroup:
		return "group:" + targetChatID
	case TargetTopic:
		return "topic:" + targetChatID + ":" + targetMessageID
	}
	return targetType + ":unknown"
}

// DeliveryDedupKey identifies the (source event, normalized target) pair a
// decision belongs to. Same key ⇒ same decision, enforced by
// uq_labrastro_message_delivery_dedup across replicas and enqueuers.
func DeliveryDedupKey(runID, installationID, targetKey string) string {
	return "run:" + runID + ":" + installationID + ":" + targetKey
}

// TestDeliveryDedupKey namespaces manual test sends so they can never
// collide with (or suppress) a real source event.
func TestDeliveryDedupKey(sendID string) string {
	return "test:" + sendID
}

// SourceDeliveryDedupKey identifies the (persisted source record,
// normalized target) pair for the OL-27 sources. It carries workspace,
// source kind, the ORIGINAL record id, the installation and the normalized
// target — and deliberately NOT the individual subscriber list, the route
// id, the route revision or any web-client state, so equivalent routes to
// the same target collapse into one decision and a web read/archive can
// never re-produce one. The run namespace ("run:…") above is unchanged.
func SourceDeliveryDedupKey(scope, workspaceID, sourceRefID, installationID, targetKey string) string {
	return scope + ":" + workspaceID + ":" + sourceRefID + ":" + installationID + ":" + targetKey
}

// routeMatchesRun reports whether the route's condition selects this run's
// terminal status. Skipped runs match nothing by design ("跳过默认关闭").
func routeMatchesRun(conditions, runStatus string) bool {
	switch runStatus {
	case "completed":
		return conditions == ConditionSuccess || conditions == ConditionAll
	case "failed":
		return conditions == ConditionFailure || conditions == ConditionAll
	}
	return false
}

// sourceKindFromRun derives the source kind from the run's PERSISTED
// evidence, never from the autopilot's current configuration (review R7): a
// run_only run keeps its task link and its output even if the rule is later
// switched to create_issue. issue_id implies create_issue (the run owns
// that issue); otherwise a task link implies run_only; otherwise a result
// payload carrying `output` is by definition a run_only completion; the
// absence of evidence is explicit and never follows mutable configuration.
func sourceKindFromRun(run db.AutopilotRun) string {
	switch {
	case run.IssueID.Valid:
		return SourceKindCreateIssue
	case run.TaskID.Valid:
		return SourceKindRunOnly
	}
	if _, hasOutput := extractRunOnlyOutput(run.Result); hasOutput {
		return SourceKindRunOnly
	}
	return SourceKindUnknown
}

// Target is the resolved wire-level destination the Sender dials.
type Target struct {
	Type      string `json:"target_type"`
	OpenID    string `json:"open_id,omitempty"`
	ChatID    string `json:"chat_id,omitempty"`
	MessageID string `json:"message_id,omitempty"`
	ThreadID  string `json:"thread_id,omitempty"`
}

// targetFromSnapshot re-reads the frozen target. The send path re-resolves
// the LIVE member binding before dialing; for group/topic targets the
// frozen addresses ARE the wire addresses (an external chat id does not
// rotate server-side).
func targetFromSnapshot(snap targetSnapshot) Target {
	return Target{
		Type:      snap.TargetType,
		OpenID:    snap.OpenID,
		ChatID:    snap.ChatID,
		MessageID: snap.MessageID,
		ThreadID:  snap.ThreadID,
	}
}

// targetSnapshot is the JSON shape frozen into
// labrastro_message_delivery.target_snapshot at decision time.
type targetSnapshot struct {
	TargetType   string `json:"target_type"`
	ChannelType  string `json:"channel_type"`
	Installation string `json:"installation_id"`
	UserID       string `json:"user_id,omitempty"`
	OpenID       string `json:"open_id,omitempty"`
	ChatID       string `json:"chat_id,omitempty"`
	MessageID    string `json:"message_id,omitempty"`
	ThreadID     string `json:"thread_id,omitempty"`
}

// TargetKeyFor re-derives the canonical target key from the frozen
// snapshot — the identity send-time approval checks are keyed on (repair
// contract §2: send-time checks match the FROZEN target, never the live
// route).
func (t targetSnapshot) TargetKeyFor() string {
	return TargetKey(t.TargetType, t.UserID, t.ChatID, t.MessageID)
}

// contentSnapshot is the JSON shape frozen into
// labrastro_message_delivery.content_snapshot at decision time. Text is the
// literal body; Link is the separately rendered source URL. Body shards are a
// pure function of Text, so a retry cannot re-split them differently. The OL-27
// fields below stay empty for automation-run deliveries.
type contentSnapshot struct {
	Text      string `json:"text"`
	Summary   string `json:"summary"`
	RunStatus string `json:"run_status"`
	HasOutput bool   `json:"has_output"`
	Link      string `json:"link,omitempty"`
	// OL-27 source snapshots.
	SourceKind      string `json:"source_kind,omitempty"`
	IssueIdentifier string `json:"issue_identifier,omitempty"`
	IssueTitle      string `json:"issue_title,omitempty"`
	ActorName       string `json:"actor_name,omitempty"`
	// Change renders a team transition ("Todo → In Progress", or the
	// assignee handover) for activity deliveries.
	Change string `json:"change,omitempty"`
	// AssigneeChange retains the source identities independently of display
	// names. It is present only for assignee_changed activity decisions.
	AssigneeChange *assigneeChangeSnapshot `json:"assignee_change,omitempty"`
	// Body is the forwarded inbox/comment excerpt (redaction boundary: the
	// persisted title/body the recipient already sees in their own inbox,
	// and plain comment content — nothing else from the record).
	Body string `json:"body,omitempty"`
}

// Empty type/ID pairs explicitly represent an unassigned side. Keep all four
// fields in JSON even when the source listener omitted the empty pair.
type assigneeChangeSnapshot struct {
	FromType string `json:"from_type"`
	FromID   string `json:"from_id"`
	ToType   string `json:"to_type"`
	ToID     string `json:"to_id"`
}

// sourceRef is the JSON shape frozen into
// labrastro_message_delivery.source_ref. It LOCATES the source for the
// feedback stage; it never grants access by itself.
type sourceRef struct {
	RunID           string `json:"run_id"`
	ExecutionMode   string `json:"execution_mode,omitempty"`
	IssueID         string `json:"issue_id,omitempty"`
	IssueIdentifier string `json:"issue_identifier,omitempty"`
	IssueStatus     string `json:"issue_status,omitempty"`
	// The primary locator matches source_ref_id/source_kind. An inbox item
	// may additionally name its originating comment; replies keep the parent.
	SourceKind      string `json:"source_kind,omitempty"`
	InboxItemID     string `json:"inbox_item_id,omitempty"`
	ActivityID      string `json:"activity_id,omitempty"`
	CommentID       string `json:"comment_id,omitempty"`
	ParentCommentID string `json:"parent_comment_id,omitempty"`
}

// ---- errors the HTTP layer maps to stable codes ----

var (
	// Refusals after re-reading the source and its acting human.
	ErrSourceUnavailable      = errors.New("message source is unavailable")
	ErrAuthorizationLost      = errors.New("message authorization lost")
	ErrApprovedTargetNotFound = errors.New("approved target not found")
	// ErrRouteNotFound: the route id does not exist in this workspace.
	ErrRouteNotFound = errors.New("message route not found")
	// ErrRouteRevisionConflict: the caller's revision is stale.
	ErrRouteRevisionConflict = errors.New("message route revision conflict")
	// ErrRouteAlreadyExists: an equivalent route already exists.
	ErrRouteAlreadyExists = errors.New("message route already exists")
	// ErrDeliveryNotFound: the delivery id does not exist in this workspace.
	ErrDeliveryNotFound = errors.New("message delivery not found")
	// ErrDeliveryNotRetryable: the delivery status cannot be retried.
	ErrDeliveryNotRetryable = errors.New("message delivery is not retryable")
	ErrMemberNotBound       = errors.New("target member has no binding on this installation")
	ErrTargetNotMember      = errors.New("target user is not a member of this workspace")
	ErrTargetNotApproved    = errors.New("target has no active approval by a workspace admin")
	ErrRouteNotSelf         = errors.New("a personal notification route can only deliver your own inbox to your own chat")
	ErrTargetUnverifiable   = errors.New("external targets cannot be verified without a configured channel transport")
)

// InvalidRouteError names the field a rejected route payload failed on.
type InvalidRouteError struct{ Field string }

func (e *InvalidRouteError) Error() string {
	return fmt.Sprintf("invalid message route: %s", e.Field)
}

// InstallationInvalidError: the referenced bot installation cannot be used.
type InstallationInvalidError struct{ Reason string }

func (e *InstallationInvalidError) Error() string {
	return "invalid installation: " + e.Reason
}
