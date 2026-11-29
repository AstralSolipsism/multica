# Upstream sync checklist

Complete this checklist in the sync PR against explicit fork-base, upstream
and resulting head SHAs. The [retained fork product constraints](#retained-fork-product-constraints)
remain acceptance criteria. A clean merge is insufficient. The external
conversation boundary was retired by OL-1274; Feishu ingress, task tokens and
wakeups follow upstream.

Current upstream baseline: **v0.13.0**, commit
`35b54a3742bb51bdf5ffa688655367ec98044862`. Each sync's merge lineage,
migration evidence and measurements are recorded in its sync PR and upgrade
issue, not in per-sync ledger files under `docs/engineering/` (OL-1539).

## Migration identity and execution order

- [ ] Compare **all** incoming migration files with their upstream originals and
  the fork ledger. Record every upstream migration previously rewritten by the
  fork, including unchanged exceptions carried forward. Record filename/full
  identity, upstream SHA, fork SHA, before/after behavior, rationale, affected
  existing installations and new-install/upgrade evidence in the sync PR.
- [ ] Carry forward at least the known override
  `467_autopilot_trigger_creator_from_autopilot.up.sql`: the fork does not infer
  a legacy trigger's principal from its autopilot creator. Its no-backfill
  behavior and unresolved-trigger denial must survive. Reconcile the historical
  record with OL-110 T14; do not silently restore upstream DML or rewrite a
  migration already recorded on an installed database.
- [ ] Inventory upstream functions redefined by fork migrations, including
  `capture_issue_wakeup` (fork 9009/9028, restored to upstream 579 by 9066).
  Run from `server/`:
  `go test ./internal/migrations -run '^TestLabrastroWakeupCapture' -count=1`.
- [ ] If that inventory fails after an upstream replacement, add a **new fork
  migration** after every existing 9xxx one that re-applies the newest
  upstream definition verbatim; a fresh install runs 9009/9028/9066 after any
  upstream migration and would otherwise end on the older body. Do not merely
  update the expected filenames. Point `TestLabrastroWakeupCaptureMatchesUpstream`
  at the new pair and verify both fresh-install and upgrade order.

## Go formatting scope

- [ ] Reconcile `scripts/gofmt-upstream-exceptions.txt` against the explicit
  upstream commit being merged. List only unformatted upstream originals whose
  resulting fork files are byte-identical. Record that full source commit and
  obtain each blob ID with `git rev-parse "<upstream-sha>:<path>"`; compare it
  with `git hash-object --no-filters -- "<path>"` before adding an exception.
  Do not generate exemptions from the fork's current files or exempt an entire
  directory. CI needs neither the upstream ref nor its history.
- [ ] Remove exceptions for deleted files, upstream files that are now
  formatted, or files the fork modifies. If upstream supplies new unformatted
  originals, update the list using their upstream bytes and IDs instead of
  reformatting them. A changed or renamed path is checked automatically until
  its new upstream identity is reviewed; fork edits must always pass gofmt.
- [ ] Run `bash scripts/check-gofmt.test.sh` and
  `bash scripts/check-gofmt.sh`. Confirm the listed originals remain identical
  to upstream after the check. Record list changes and the upstream commit in
  the sync PR; manifest-only changes must still run `backend-format`.

## Product and delivery gates

- [ ] Before the merge, run `git config merge.labrastro-brand.driver true` so
  the reviewed brand assets keep the fork copy instead of conflicting. After
  it, `node scripts/brand/sync.mjs --check` must pass; restore any reported
  asset from the fork parent (see [scripts/brand/README.md](../../scripts/brand/README.md)).
- [ ] Preserve the [branding overlay and guard contract](branding.md). Do not
  relax source/resource guards or expand exceptions to accept restored upstream
  product branding. Run `pnpm test:brand` and, from `server/`,
  `go test ./internal/branding` alongside the affected platform checks.
- [ ] Keep absence assertions for marketing/onboarding surfaces. In
  `DashboardLayout`, keep `StarPrompt` unmounted and `SourceBackfillModal`
  behind the disabled `SHOW_SOURCE_BACKFILL` gate (OL-14). Keep DAG
  stage order, real edges, independent expansion and detail-return viewport
  restoration. Shared Web/Desktop wiring still needs review; Chromium Web
  evidence alone does not establish Desktop packaging or installation behavior.
- [ ] Keep the `NEXT_ASSET_PREFIX` thin plug (OL-1508): `apps/web/next.config.ts`
  spreads `assetPrefixConfig` (`config/runtime-urls.ts`) as a pair — `assetPrefix`
  plus `experimental.turbopackWorkerAssetPrefix: ""`, which keeps DAG and search
  Workers same-origin — and the build chain still forwards the optional variable
  (`Dockerfile.web`, `scripts/build-candidate-web.mjs`,
  `scripts/local-images.mjs`, `.github/workflows/release.yml`). Unset adds no
  fields.
- [ ] Run `bash scripts/check-gofmt.sh` and the
  [isolated retained E2E gate](ci-gates.md), including
  `e2e/onboarding-smoke.spec.ts`, `e2e/dag-task-lines.spec.ts` and
  `e2e/comments.spec.ts`. Record the exact
  head SHA, run URL, test outcomes and report artifact. A skipped, failed or
  missing selected job is not a pass; never substitute a production smoke run.
- [ ] Require `CI required` (both validated aggregates) on the final PR head, with the branch
  protection settings in [CI gates](ci-gates.md#main-branch-protection).
  Follow the workspace review rule, including two sequential expert approvals
  for CI/release changes. Leave merge to the reviewer; migration/deployment,
  release publication and live feed activation remain separately authorized.

## Retained fork product constraints

Owner-confirmed constraints that outlive any single sync. A clean merge does
not override them; an upstream-first merge must not restore removed marketing
flows or replace their absence tests with upstream expectations.

- `apps/web/tsconfig.json` keeps `declaration` and `declarationMap` `false`:
  the lockfile resolves `fumadocs-mdx` through Zod 4.4.3 while app code uses
  4.3.6, so declaration checking reports TS2742 for inferred Fumadocs exports,
  and the Web app publishes no declarations. Restore both only after a clean
  install passes `pnpm typecheck` and the Web build with declaration checking
  on. This exception does not require changing dependency versions during
  sync.
- Migration `467_autopilot_trigger_creator_from_autopilot` keeps the fork
  version (OL-49): its up changes column comments only and never infers a
  legacy trigger's principal from the autopilot's creator; unresolved triggers
  fail closed and require explicit recreation by an authorized member. Never
  adopt upstream's up or down SQL for it.
- User-visible branding stays Labrastro / Mizuki; brand guards are not relaxed
  and fork translations live in the per-locale brand overlays
  ([branding.md](branding.md)). Command names, environment variables,
  package/protocol identifiers, licenses, attribution and upstream repository
  links keep their technical/legal identity.
- Marketing retirement (OL-14, OL-133) is enforced at fork-owned gates while
  the upstream implementations stay in the tree, `0-diff` and dormant:
  - `apps/web/lib/labrastro-marketing.ts` owns the retired public route trees
    (`/about`, `/homepage`, `/changelog`, `/contact-sales`, `/usecases` and
    descendants); `proxy.ts` applies it first and rewrites to Next's not-found
    page (404 + noindex, matcher covers dotted slugs) and `app/sitemap.ts`
    filters upstream entries through the same policy and uses the instance's
    deployment URL.
  - `packages/core/onboarding/step-order.ts` keeps the questionnaire steps out
    of the persisted order; navigation and the completion-time questionnaire
    flush derive from the same list, so setup never rewrites historical answers.
  - `packages/views/onboarding/labrastro-marketing.ts` keeps the upstream cloud
    cards unmounted in `step-platform-fork.tsx`, `step-runtime-connect.tsx` and
    `runtimes-intro.tsx` on Web and Desktop.
  - Upstream `server/internal/handler/contact_sales.go` is retained `0-diff`
    and dormant; `/api/contact-sales` stays unregistered.
  - Community entries open the instance's Feishu QR dialog in place; the help
    menu and the download/update paths keep their internal destinations; the
    internal root/download pages and landing layout carry no upstream
    Organization JSON-LD.
- Each sync extends the policy to new marketing routes or steps, verifies
  absence at the entry points and confirms the dormant implementations remain
  available. Existing absence tests must remain; a positive component test for
  dormant code does not authorize mounting it. New-account setup and an
  existing account are separate regression cases.
- Before publishing affected Web/Desktop builds, run the shared onboarding,
  runtime-empty-state and community-entry component tests, then
  `e2e/onboarding-smoke.spec.ts` in an isolated stack: it registers a fresh
  user, reaches workspace creation without persona questions and runtime setup
  without a cloud promotion, and checks retired public routes, the sitemap and
  download-page metadata. Verify the desktop entry uses the same tested flow,
  and when shared UI changes, publish the rebuilt desktop packages and feeds
  as part of the authorized release. Record what actually ran; test totals
  alone are not acceptance evidence.

## Engineering module upstream insertion ledger

The engineering module (project engineering overview / baseline wiki,
[labrastro-engineering-api.md](labrastro-engineering-api.md))
lives in fork-owned files. Upstream files may only carry thin registration or
call plugs. Before and after every upstream sync, walk this table and confirm
each plug survived the merge: the import/registration line exists, the called
fork symbol exists, and the residual footprint is within the expected range.

New engineering features default to fork-owned files only. Adding or widening
an upstream insertion requires updating this ledger in the same PR.

| Upstream file | Purpose | Fork symbols used | Expected lines |
| --- | --- | --- | --- |
| `packages/views/projects/components/project-detail.tsx` | header entry links | `ProjectEngineeringHeaderActions` (`project-engineering-entry.tsx`) | 2 |
| `packages/views/layout/panels/work-tree.tsx` | sidebar row menu entry | `ProjectEngineeringMenuItems` (`project-engineering-menu-item.tsx`) | 2 |
| `packages/core/realtime/use-realtime-sync.ts` | WS subscriptions + workspace-wide invalidation | `subscribeLabrastroEngineeringEvents` (`labrastro-engineering-realtime.ts`), `projectKeys.engineeringRoot` | 4 |
| `packages/core/types/events.ts` | event names + payload-map entries | `Eng.*` from `labrastro-engineering-events.ts` (re-exported) | 8 |
| `packages/core/projects/queries.ts` | engineering keys merged into `projectKeys` + option re-exports | `engineeringProjectKeys` (`engineering-queries.ts`) | 4 |
| `packages/core/projects/mutations.ts` | delete-project cleanup + hook re-exports | `projectKeys.engineeringAll`, `export * from "./engineering-mutations"` | 2 |
| `packages/core/api/index.ts` | schema/type re-exports | `export * from "./labrastro-engineering-exports"` | 1 |
| `apps/desktop/src/renderer/src/App.tsx` | re-auth destination restore, logout clear, expiry preserve | `engineeringReauthDestination` etc. (`platform/engineering-deep-links.ts`) | 5 |
| `apps/desktop/src/renderer/src/stores/tab-store.ts` | `?page=&section=&thread=` landing on a matched tab | `applyEngineeringWikiLanding` (`platform/engineering-deep-links.ts`) | 4 |
| `apps/desktop/src/renderer/src/routes.tsx` | desktop route entry | `ProjectEngineeringPage` | 3 |
| `packages/core/paths/paths.ts` | `projectEngineering(id, target?: {page?, section?, thread?})` path builder | — | 2 |
| `packages/views/projects/components/index.ts` | barrel export | `EngineeringOverview` | 1 |
| `packages/views/i18n/resources-types.ts` | locale resource typing | `engineering.json` | 2 |
| `packages/core/diagnostics/diagnostic-context.ts` | redacted path pattern | — | 1 |
| `server/cmd/server/router.go` | route registration | `RegisterLabrastroEngineeringRoutes` | 1 |
| `server/cmd/multica/main.go` | baseline CLI exit code hook | `labrastroBaselineExitCode` | 1 |
| `server/cmd/multica/cmd_project.go` | CLI subcommand registration | `newLabrastroProjectBaselineCmd`, `newLabrastroProjectEngineeringCmd` | 2 |
| `server/internal/handler/project_resource.go` | claim-time engineering context injection | `appendEngineeringProjectDescription` | 1 |
| `server/internal/handler/project.go` | delete-project cascade | `deleteProjectEngineering` (`labrastro_engineering.go`), baseline attachment cleanup | 4 |
| `server/internal/service/issue.go` | lazy comment carrier: option, preparation, transactional binding | `BaselineThreadID`, `prepareBaselineThread`, `bindBaselineThread` | 3 |
| `server/internal/handler/workspace.go` | delete-workspace cascade | `deleteWorkspaceEngineeringAndProjects`, baseline attachment cleanup | 5 |
| `packages/core/package.json` | engineering subpath exports | `./projects/baseline-wiki-diff`, `./projects/wikilink-resolution` | 2 |

"Expected lines" uses one mechanical metric: added lines vs the recorded
upstream base that mention an engineering/baseline/wikilink identifier
(`git diff -U0 <base> HEAD -- <file>`), using base
`35b54a3742bb51bdf5ffa688655367ec98044862` (v0.13.0; identical counts against
v0.11.1 `e1fe10d6694848e35dd1aa00e08cd11d93e545ac`). Table total: **60 lines**
(17 backend across 7 files + 43 frontend across 15 files; reduced from 61 to
60 during the v0.13.0 sync when upstream removed per-route `handle.title`
from `apps/desktop/src/renderer/src/routes.tsx` in favor of URL-derived tab
subjects). Exclude the unrelated YSK documentation
reference in `events.ts` and tab persistence's `tabStorage?.setBaseline`.
The path builder has two identifier-bearing lines; the old ledger's nine
counted its whole multiline body. When a file's
residual exceeds its expected value after a sync, restore the thin plug before
merging.

Key-generation guard: `engineeringProjectKeys.wikiRoot` keeps wiki reads under
`project-engineering/{wsId}/{projectId}/wiki`, outside the `projects/{wsId}`
prefix that issue and project events invalidate;
`packages/core/projects/queries.test.ts` pins the key shapes so an upstream
key reshape fails tests instead of silently missing cache invalidation.


## High-churn file thin-plug ledger (cmd_issue.go / daemon.go)

`server/cmd/multica/cmd_issue.go` and `server/internal/daemon/daemon.go` are
the two files upstream rewrites most often. Fork implementation code lives in
separate fork-owned files; these two carry only minimal call sites ("thin
plugs"). After every upstream sync, walk this table and confirm each anchor
still compiles and still points at the fork symbol.

The CLI attachment rewrite now uses upstream `applyAttachmentLinks`; its
three fork plugs and dedicated implementation have been retired.

`server/cmd/multica/cmd_issue.go` carries no `issue_dependency` plug since the
v0.13.0 upgrade (OL-1517): all six historical dependency plugs were removed
with the fork's `issue_dependency` backend, and blockers use upstream's native
flags (`--blocked-by`, `--remove-blocked-by`, `--blocked`). The file keeps
exactly three non-dependency differences (`+77 / -28` after Stage 4 dead-guard
slimming) from upstream
`35b54a3742bb51bdf5ffa688655367ec98044862`; after every sync,
`git diff <upstream-sha> -- server/cmd/multica/cmd_issue.go` must show these
and nothing else:

| # | Where | Difference |
| --- | --- | --- |
| 1 | `runIssuePullRequestsLink` | One brand string in the unsynced-PR error. |
| 2 | `runIssueCommentList` | Local flag-combination validation runs before the client, issue resolution and request (`c30be728e`); one copy of the rules. |
| 3 | `issueSearchCmd`, `runIssueSearch` | OL-458 scope and paging in place: `--scope`, `--offset`, the 50-row page clamp (`issueSearchMaxLimit`), the workspace precheck, the paged JSON envelope and the table's `More results available` hint, with the `boolVal` helper they read. |

Each is merged in place, never copied into a fork-owned file beside the
upstream function. Blockers are read from upstream `effective_issue_blocker`
by the fork-owned `issue_graph.{go,sql}`; see [the graph API](../issue-graph-api.md).

### `server/internal/daemon/daemon.go`

| Anchor (function / symbol) | Fork file providing the implementation |
| --- | --- |
| `runHeartbeatTick` (~line 4814) and `handlePendingWorkHint` (~line 4971): `d.client.SendHeartbeat(..., d.heartbeatExtrasFor(rid))` | `planquota_cache.go` |
| `runTask` OnPlanQuota callback (~line 9673) and terminal report (~line 9988): `d.recordTaskPlanQuota(...)` | `planquota_cache.go` |
| Terminal usage conversion (~line 9996): `reportedTaskUsageEntries(provider, result.Usage)` | `labrastro_task_usage.go` |
| `removeStaleRuntime` / `applyRegisterResponseInPlace` (~lines 1565, 1635, 1645): `d.planQuotaCache.Delete(...)` — one-line cache eviction next to upstream runtime-row deletion | `planquota_cache.go` (field) |
| `Daemon` struct fields `planQuotaCache`, `jevClient`, `jevSamples`, `jevProbe`, `hostMetrics`, `stepEffort`, `nativeMedia*` — field declarations stay in daemon.go; all methods live in fork files | `planquota_cache.go`, `jevprobe.go`, `hostmetrics.go`, `thinking_step.go`, `media.go` |
| DSH reason consts `dshMissingProfileReason` (~line 2585) etc. — in-place rebrand + rewording of upstream consts; not movable | `dsh_profile.go` (shared) |

`planquota_kimi.go`'s loopback same-UID peer-proof security boundary
(`/proc/net/tcp` + `lsof`) is a hard red line: never move, weaken, or "clean
it up" while reshuffling any daemon code.

Line numbers drift with every sync — the symbol names are the stable anchors.
When a file's plug grows beyond the shapes above, move the growth into the
fork file before merging.

## Plugin-route re-evaluation triggers

OL-1298 (Master, 2026-11-09) decided the engineering module stays in the fork
core repo. Re-evaluate migrating it to an upstream plugin service only when
ALL of the following hold; until then, do not reopen the question:

1. Upstream provides a project-level `Surface` mount point (`project_page`)
   that supports a fill (viewport-covering) layout.
2. The upstream `surface-bridge` natively supports URL-route synchronization
   and deep-link navigation.
3. Upstream fixes #8960 (daemon token issuance with HTTP-only agent hooks),
   agent hooks carry `task`/`issue` context, and Antigravity supports MCP (or
   our agents no longer run on AGY).
4. Upstream provides plugin-triggered agent runs (#8851-class) plus read
   interfaces for projects, members and roles.
