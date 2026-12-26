# Runtime and global quota observations

Runtime subscription quota is the provider account's allowance, not task token
usage. Runtimes sharing an account share its limits; the UI never sums their
allowances. Global `quota_source` snapshots are separate: they can additionally
represent real currency balances, as described below.

## Runtime sources

Antigravity, Codex, Claude Code and Grok use upstream `rate_limits`. The server
stores the latest observation per runtime in `runtime_rate_limit`. The footer
and Runtimes page share the workspace batch query. Only OMP and Kimi still
collect `agent_runtime.plan_quota` on the daemon and send it by heartbeat.
OMP and Kimi collect on events, never on a timer: a provider is observed when
one of its runtimes first registers and again after a task on it exits
(debounced and rate-limited per provider), so an idle daemon makes no provider
request at all.

The machine chip, runtime row and detail card compare usable snapshots by
`observed_at` in Unix seconds. The official snapshot wins a tie. An older
daemon's heartbeat can still supply a newer balance or the only available one.

Image routing applies the same precedence when checking the polling runtime,
ranking idle candidates and computing cooldowns. Antigravity images use only
Gemini windows. Codex uses session and weekly windows and honors account
rejection. A rejected window counts as exhausted until reset. An explicit
Retry-After takes precedence over the earliest future applicable reset.

## Heartbeat contract and freshness

The server and daemon share `protocol.ValidateRuntimePlanQuota`. A window needs
a name (up to 32 bytes) or a nonblank group (up to 32 bytes). This accepts the
unnamed grouped snapshots sent by already-deployed Antigravity daemons over
both HTTP and WebSocket heartbeats. Current Antigravity daemons publish rate limits separately.

Invalid heartbeat snapshots leave the last stored quota untouched. Every drop
increments `multica_runtime_plan_quota_dropped_total{provider}`; warnings include
runtime ID, provider and validation error, capped at one per runtime every five
minutes per server process. External quota pushes still return HTTP 400 on
invalid input. Conditional database writes and the five-minute freshness throttle
are unchanged.

## Machine → Runtime → provider hierarchy

The three surfaces keep the same mental model; there is no cross-machine or
cross-Runtime deduplication.

- **L1 — machine rows.** `runtime-machines.ts` emits exactly one quota chip per
  Runtime. `machine-quota-chips.tsx` renders a bordered Runtime capsule with
  its icon/name on the left and its provider or model pools on the right.
  Single-provider CLIs show one summary; Antigravity shows Gemini and Claude +
  GPT; OMP shows its serving provider pools. Like single-provider and
  Antigravity summaries, each OMP pool's percentage and mini meter use the
  aggregate window with the least remaining percentage, never a hard-coded
  window duration. A Runtime never splits into pool-level chips. The first
  eight Runtime capsules wrap naturally and any remainder appears as Runtime
  capsules in the `+N` hover card.
- **Shared hover — one Runtime, one card.** Hovering an L1 capsule or the L2
  quota cell opens one `QuotaHoverCard` for the whole Runtime. Its header is
  `Runtime · machine`, with collection source and freshness on the right.
  Single-provider windows appear directly; Antigravity and OMP use labeled
  pool sections. OMP lists every reported provider pool with quota content
  (serving pools first, then remaining pools) so providers routed only through
  OMP's host-level config stay visible without agent-level model overrides.
  Every OMP section includes available/total accounts, aggregate windows and at
  most four account rows, with the remainder deferred to L3.
- **L2 — machine details.** Each table row is already a Runtime. Its quota cell
  lists provider/model-pool summaries on separate lines and has one hover
  trigger for the same whole-Runtime card as L1.
- **L3 — Runtime details.** `RuntimeQuotaCard` uses labeled provider/model-pool
  sections, a two-column window grid and full account tables. Serving OMP pools
  are visible by default; idle pools are behind an accessible disclosure.
  Antigravity's Gemini and Claude + GPT pools remain separate sections within
  the one Runtime card.

`partitionAccountPools` is the only serving-pool filter. No matching active
provider prefix (including no agents, a default/unrecognized model, or only
archived agents) falls back to all reported pools instead of rendering an empty
surface. The fallback is not evidence of usage: L3 only marks pools unused when
the agent query is settled and a real provider intersection or an agent-less
Runtime establishes that state.

## Display rules

The Runtime list cell, Runtime settings card, machine capsules and global
subscription cards apply one set of rules (`evaluatePlanQuota` in
`packages/core/runtimes/plan-quota.ts`):

- **Reset and recovery times are always absolute.** Every Runtime hover row,
  L3 normal/exhausted window, OMP earliest account recovery and global
  subscription tooltip goes through `formatQuotaTime` or
  `useQuotaTimeFormatter` in `packages/views/runtimes/components/quota-time.ts`
  (usually via `quotaWindowResetText`, `quotaStatusText` or
  `accountPoolRecoveryText`). The viewer's Preferences timezone wins, with the
  browser timezone as fallback. Same-day values show `HH:mm`; other days add
  month and day (for example `11月15日 10:20` in Chinese), with locale-appropriate
  “reset”, “recover” and “earliest recovery … (#account)” wording. There are no
  future-reset countdown branches or locale countdown keys. Elapsed collection
  freshness such as “updated 2m ago” is intentionally different and remains a
  compact past duration.
- **A passed reset refills its window.** The window counts as 100% with no next
  reset, and its row notes when it was refilled. The next observation replaces
  the inference.
- **Pools.** Windows sharing a `group` form a pool; ungrouped windows form one
  pool. A used-up window limits its pool until the latest reset among the
  pool's used-up windows. Used up means at least 100% used; a `limited`
  snapshot without such a window counts its windows without a percentage as
  used up. While a pool is limited, every window that resets by the recovery,
  or reports no reset, is "Not applicable now", used up or not; only the
  used-up windows the recovery waits for keep their value. An unlimited pool
  is bound by its least remaining window, the later reset winning a tie (an
  unknown reset counts as later). Colors follow each pool and window, never
  the snapshot status alone.
- **A limit that names no window.** A `limited` snapshot whose windows all
  carry a percentage below 100% is "Rate limited" as a whole. No window or pool
  is guessed: there is no recovery time, independent pools are not split, and
  no reset lifts the limit before the next observation replaces the snapshot.
  Each window keeps its own balance and color.
- **Independent pools stay nested.** Antigravity's model groups retain their
  own balances and colors, while Claude's model-specific pools still constrain
  the Runtime as a whole. This distinction controls summaries inside the one
  Runtime capsule/card; it never creates another machine-level quota subject.
- **Freshness.** Task-reported providers (Codex, Claude and others) never age
  out: no task means no usage, so the last balance holds until its reset.
  Event-driven and on-demand sources behave the same way: Kimi and OMP observe
  on events and the server's global quota sources refresh on demand, so a
  quiet period means no usage, not a lost collector, and the surfaces never
  flag "Collection interrupted" for them. Only the Antigravity `plan_quota`
  that older daemons still poll shows "Collection interrupted" after an hour
  without a successful poll; its last balance stays visible, uncolored, with
  the absolute time of the last update.
- Runtimes sharing one account are not detected and no account information is
  read; each runtime shows its own observations.

## Codex and Claude Code

Both adapters forward live CLI observations through the upstream rate-limit
tracker. Codex keeps session JSONL fallback for token usage and default model
attribution. Claude Code merges `rate_limit_event` with `unifiedWindows`.
The shared renderer groups `weekly_opus` and `weekly_sonnet` under Opus and
Sonnet. Neither adapter writes a second quota snapshot at task completion.

## Kimi Code

The daemon observes the local `kimi web` Server API when a kimi runtime
registers and after a kimi task exits; the collector remembers the port that
last answered, and idle periods make no request. It requires a same-user
connection peer before sending the local `server.token`; Linux ownership checks
reject unaccepted sockets (`inode=0`), even though those rows report `uid=0`.
Root daemons collect by default under the same rule: the accepted peer must
also belong to root. This preserves the local user account boundary; another
root process can already read the `0600` token file. Unsupported platforms
still disable collection when peer ownership cannot be proven.

Kimi 0.40 responses use the union of `data.summary` and
`data.limits`; Kimi 2.1.1 responses use `data.quota.usages.limit5h` and
`limit7d`, converting `usedRatio` to a percentage and `resetAt` to Unix seconds.
The response structure selects the parser, without invoking the CLI.

An explicit zero is a valid observation. Missing, unknown or invalid new-format
usage rows do not manufacture unused quota. The weekly row retains its identity
when the five-hour row is absent. Quota responses take precedence when both
response formats are present; wallet balances never enter the snapshot.

## Antigravity

With Antigravity CLI 1.5.22 or later, the daemon runs
`agy usage --output-format json` and reports its rate-limit
windows to `POST /api/daemon/runtimes/{runtimeId}/rate-limits`. The Runtimes
page and footer use the same `GET /api/runtimes/rate-limits` snapshots.
The CLI handles authentication. Quota collection does not read OAuth files
or call Google's internal endpoints.

## Global quota sources

The cards above the machine list come only from workspace-visible `quota_source`
records, not from a Runtime heartbeat. `QuotaSourceSnapshot` keeps these global
observations separate from `agent_runtime.plan_quota`. Credentials remain in the
server's secretbox and API responses expose only their masked hint; snapshots
contain measurements, never API keys. Private/shared visibility and the outbound
host allow-list/SSRF checks apply to every source kind.

Collection is on-demand: no background job polls anything, so an untouched
server makes no external request. While the owner has the Runtimes page in
view, it silently refreshes an own enabled source whose last observation —
success or failed attempt — is older than the freshness threshold (15 minutes);
the decision is taken on a list fetched for the current visit, never on a cached
one (the list is re-read whenever the page mounts or returns to view), and the
manual refresh route and its 30-second cooldown stay. The server
re-checks that a source is enabled before any outbound request. Non-owners
viewing a shared card only read the stored snapshot. Rows of a retired kind or
query mode (`jev_free`, the OpenCode pay-as-you-go console mode) stay readable
and deletable for their owner, marked retired in the management dialog, and are
never collected or rendered again: the retired mode is refused on create and
edit before anything is sent out or stored, a retired row cannot be re-keyed,
and without the encryption key — or under a key that did not seal the row —
an opencode row whose stored snapshot is the console balance is still
recognizable as retired, while a Go row sealed by an earlier key stays live
and recovers through a replacement key.

There are two display contracts:

1. **Subscription windows — `glm`, `zenmux`, `opencode`.** The snapshot uses
  the same `windows` shape as Runtime plan quota. Cards show localized window
  labels and remaining percentages; tooltips use the shared absolute reset
  formatter. Unconfigured or never-successfully collected sources stay absent
  rather than inventing a zero balance. OpenCode reads the Go subscription usage
  windows of its configured base URL (`https://opencode.ai` by default) with
  the Zen API key; a session cookie of the retired console mode is never sent
  there.
2. **Account balances — `deepseek`.** `balances[]` contains independent
  currency buckets with nullable `total_balance`, `topped_up_balance` and
  `granted_balance`; null remains unknown and a numeric zero remains a real
  zero. Cards render the currency amount, availability and a topped-up/granted
  breakdown. DeepSeek defaults to `GET https://api.deepseek.com/user/balance`
  with bearer authentication and `api.deepseek.com` as its allowed host.
  Unavailable accounts and non-positive total balances are destructive states.

Global subscription reset times and refilled windows follow the same display
rules as Runtime quota. The cards never show "Collection interrupted": a quiet
period means nobody asked for a refresh, and the last balance stays visible with
a compact age of the last observation in its tooltip. Balance observations use
elapsed past durations only for freshness; they do not manufacture reset times.

## Focused verification

- `go test ./pkg/agent -run 'Test.*(RateLimit|CodexResult)' -count=1`
- `go test ./internal/daemon -run 'Test.*(PlanQuota|Quota|Media|RuntimeIDsForProvider)' -count=1`
- Shared runtime quota component tests and `packages/core/runtimes/plan-quota.test.ts`.
- Check the actual runtime CLI, build seed, Web/Desktop and update-channel identities
  on deployment. Let a normal Claude task supply the first account observation.

On an authorized provider host, run this read-only quota smoke test from
`server/` (it accesses the signed-in account but does not start an agent task):

```sh
MULTICA_RUN_REAL_AGENT_SMOKE=1 go test -tags=agentintegration ./internal/daemon -run '^TestKimiPlanQuotaLive$' -count=1 -v
```
