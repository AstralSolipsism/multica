# Labrastro message delivery

Message delivery forwards persisted automation outcomes, personal inbox items,
and team activity or comments to Feishu. The service lives in
`server/internal/messagedelivery`, the Feishu transport in
`server/internal/integrations/lark`, and the assembly point in
`server/cmd/server/labrastro_messaging.go`. Queries live in
`server/pkg/db/queries/labrastro_message.sql`. Sending has no effect on
automation execution or quotas.

## Sources and destinations

| Route scope | Source and eligibility | Authority |
| --- | --- | --- |
| `run` | Terminal automation run after `effective_from`. `conditions` selects success, failure, or both. | Automation write access, resolved to a human originator for task callers. |
| `inbox` | The acting member's own inbox items, with optional event filters and live notification preferences. | The recipient configures their own bot-bound DM. |
| `activity`, `comment` | Allowlisted team events or plain comments, optionally scoped to a project and filtered by event type. | Workspace owner/admin with access to the source project. |

A run's kind comes from persisted issue/task links or output. `run_only` with
`content_mode=with_output` uses the final report string. Failure cards use
curated reasons. `create_issue` uses the first terminal status frozen at
settlement and the workspace-scoped issue link when available. Runs with
unresolved historical origins are durably suppressed. Cards exclude raw task
errors and internal execution metadata.

A member target resolves `open_id` from the live workspace, installation, and
user binding. A group target uses `target_chat_id`. A topic target replies in
thread to `target_message_id` after verifying that the anchor belongs to the
declared chat. Group reachability and topic ownership are verified on save and
before sending. Verification must succeed before saving an external target.

Group and topic approvals require workspace owner/admin consent. The approval
key includes the installation and verified target, and applies to the exact
automation or team source kind and project scope. The worker rechecks the route
author, project visibility, destination binding or approval, and installation
for each shard. Private project access applies to both the source authorizer and
applicable recipients. A diagnostic send runs the same gates with its stored
requester, including after recovery.

## HTTP surface

Use `/api/autopilots/{id}` as the prefix for automation routes, approvals, and
delivery records. The personal/team endpoints are rooted at `/api`.

| Path relative to the prefix | Methods |
| --- | --- |
| `/message-routes` | GET, POST. Personal/team GET accepts `source_kind`. |
| `/message-routes/{routeId}` | PUT, DELETE |
| `/message-routes/{routeId}/enable`, `/message-routes/{routeId}/test-send` | POST |
| `/message-approved-targets`, `/message-approved-targets/{targetId}` | GET/POST on the collection, DELETE by ID |
| `/message-deliveries`, `/message-deliveries/{deliveryId}` | GET for automation runs |
| `/message-routes/{routeId}/message-deliveries`, `/message-routes/{routeId}/message-deliveries/{deliveryId}` | GET for personal/team routes |
| Delivery detail path plus `/retry` | POST for failed or uncertain deliveries |
| `/message-event-catalog` | GET for personal/team event types |

Route edits and enable changes require `expected_revision`. Re-enabling opens
a new eligibility window. Lists accept `status`, `limit` (1–200, default 50),
and `offset` (default 0) and sort by `created_at DESC, id DESC`. Automation
lists accept `run_id` and return `applied_run_id`. Clients can use that echo
to confirm filtering on servers that support it. Details add
`content_snapshot`, `target_snapshot`, `source_ref`, and shard `receipts`.
Team assignee changes freeze the typed before/after identities with the rendered
text. The HTTP mapping in `labrastro_message_delivery.go` defines the stable
response codes, including `route_revision_conflict`, `route_target_not_approved`,
`route_not_self`, and `delivery_not_retryable`.

Automation lists also take `run_ids`, a badge summary over several runs: a
comma-separated list of up to 100 run UUIDs that stands alone — `run_id`,
`status`, `limit`, `offset`, a repeated `run_ids` parameter, or a malformed
UUID is a 400. The response echoes the requested list as `applied_run_ids`
and returns at most the three newest deliveries of each run in `deliveries`.
Every row carries `total`, the count over all of the run's deliveries, and
`in_flight`, true while any of them is `queued` or `sending`. Runs of another
automation and deliveries persisted under another workspace are left out. The
summary keeps the list's automation-write gate, so a member without that
access gets 403.

## Decisions, retries, and compensation

- A unique dedup key records one decision per source and normalized target.
  The insert checks route revision and eligibility under lock. The decision
  freezes the message and destination. Suppressed decisions prevent later rule
  edits from replaying past events. Revocation commits queued cancellation with
  the consent change. Disable and installation revocation fence older decisions
  even when the route is later enabled.
- A delivery moves from `queued` to `sending` under a lease. The worker stores
  one receipt and fixed send UUID per shard. It skips accepted shards on
  retry. Known unsent transient failures back off. An ambiguous outcome or an
  expired in-flight lease becomes `uncertain`, available for manual verification
  and retry. Definitive refusal becomes `failed`, and loss of authority or
  consent stops further sending.
- Event wakeups coalesce and the periodic pass repairs missing decisions from
  persisted sources. Run scans also recognize task-side reverse links. The
  inbox/activity/comment scanners persist separate cursors, draining all
  targets for each source before advancing. Pages advance only after successful
  decisions. Cursor generation checks protect progress across replicas and
  restarts.
- Watermarks use database time and the oldest observable open writer
  transaction, plus a one-minute overlap. A writer can commit long after its
  assigned `created_at`. Unobservable writers or prepared transactions pin the
  watermark to preserve late commits. An explicit historical replay requires
  stopping scanners and resetting the relevant cursor. Existing dedup keys
  continue to protect decisions.

## Feishu target discovery

Under `/api/workspaces/{workspaceId}/lark/installations/{installationId}`,
`GET /target-capabilities` describes the configured transport,
`GET /chats` lists joined groups, and
`GET /chats/{chatId}/message-anchors` lists recent message anchors. Shape
definitions are in
[the discovery schema](../../server/internal/integrations/lark/target-discovery.schema.json).

Only a human workspace owner/admin or the bound agent's human owner may
discover targets. The installation must be active and workspace-scoped.
Each request reauthorizes independently and returns `Cache-Control: no-store`.
Group search filters the current provider page. Follow `has_more` even on
empty pages, and treat `next_cursor` as opaque. Anchor listing checks group
mode and current bot membership and rejects cross-chat results. Private chats
are refused. Anchor summaries are bounded plain text, and the API omits raw
message bodies and provider credentials.

Discovery selects a destination for the existing save/approval API.
Save and delivery perform their own live verification and consent checks.
