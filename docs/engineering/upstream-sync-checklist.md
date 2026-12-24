# Upstream sync checklist

Complete this checklist in the sync PR against explicit fork-base, upstream
and resulting head SHAs. The [retained fork product constraints](#retained-fork-product-constraints)
remain acceptance criteria. A clean merge is insufficient. The external
conversation boundary was retired by OL-1274; Feishu ingress, task tokens and
wakeups follow upstream.

Current upstream baseline: **v0.17.2**, commit
`a1b38eb190cb0c5f07378279d05f3f5960c37cc8`. Each sync's
merge lineage, migration evidence and measurements are recorded in its sync PR
and upgrade issue, not in per-sync ledger files under `docs/engineering/`
(OL-1539).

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

- [ ] Run `TestLegacyForeignKeysMatchList` and check the application cascades for
  tables without foreign keys. `DeleteChatSessionRows` must delete the tip source
  (9025) for both session and account deletion. Issue deletion must clear tips
  and milestone assignments (9083), and skill deletion must clear placements
  (9001). Exercise `TestLabrastroTipChatLifecycle`, `TestLabrastroDeleteIssueMilestone`
  and `TestLabrastroDeleteSkillPlacement` against migrated PostgreSQL.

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
- [ ] The manifest only covers known assets. On every sync, mechanically
  inventory added or modified binaries and images (`.svg`, `.png`, `.ico`,
  `.icns`, `.webp`, `.gif`) in `<prev-upstream-sha>..<new-upstream-sha>`.
  Scan changed lines for Electron `nativeImage` and tray icons, favicons,
  Apple touch icons, Open Graph images, inline `<svg` and `data:image`.
  Inspect new standalone page headers in a browser and verify the merged
  tree against the inventory. Redraw product branding with the Labrastro
  paw or wordmark and register the assets in `scripts/brand/labrastro-assets.json`
  and `.gitattributes`. Record the inventory in the sync PR.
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
  [isolated retained E2E gate](ci-gates.md) with all seven specs listed by
  `playwright.retained.config.ts` (`testMatch` is the source of truth). Record
  the exact head SHA, run URL, test outcomes and report artifact. A skipped,
  failed or missing selected job is not a pass; never substitute a production
  smoke run. A new one-off native UTF-8 PostgreSQL 17 instance is equivalent to
  the container recipe on a sandbox without container permission
  ([CI gates](ci-gates.md#retained-product-e2e)).
- [ ] Require `CI required` (both validated aggregates) on the final PR head.
  GitHub `main` branch protection is a one-time repository administration
  setting and an independent optional operations recommendation
  ([CI gates](ci-gates.md#main-branch-protection)), not a per-sync check item:
  an unprotected `main` must not block the sync (OL-1349).
  Follow the workspace review rule, including two sequential expert approvals
  for CI/release changes. Leave merge to the reviewer; migration/deployment,
  release publication and live feed activation remain separately authorized.

## Upstream ownership since v0.17.2

- Use the upstream GitHub App connection, installation reuse and permission
  checks. Keep migrations 079 and 133. Do not restore the OL-928 installation
  listing, binding routes or client overrides. Before deployment verify
  `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_SLUG`,
  `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` and `GITHUB_APP_BOT_USER_ID`.
- Use upstream Antigravity MCP handling (#13126), terminal tool steps and
  billing (#13130), Codex pool safety (#13132), skill Markdown links (#13506),
  table behavior (#13539) and Composio fixtures (#13540). Do not replay these
  patches. Keep the independent branding, stdin and supplemental prompt
  behavior, explicit-zero usage accounting, Wiki links and math coverage.
- Leave `FF_MULTICA_V1` off by default. Keep the flat mention picker with
  cached Wiki suggestions and reserved search slots. Check localized release
  copy for 0.17.0–0.17.2 and the self-hosted exclusion of `workspace-plans`.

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
  and fork translations live in the per-locale brand overlays (`pt-BR` keeps
  upstream source bundles `0-diff` and reuses the `en` fork fallback like `es`,
  [branding.md](branding.md)). Command names, environment variables,
  package/protocol identifiers, licenses, attribution and upstream repository
  links keep their technical/legal identity.
- Marketing retirement (OL-14, OL-133) is enforced at fork-owned gates while
  the upstream implementations stay in the tree, `0-diff` and dormant:
  - `apps/web/lib/labrastro-marketing.ts` owns the retired public route trees
    (`/about`, `/homepage`, `/changelog`, `/contact-sales`, `/pricing`, `/terms`,
    `/usecases` and descendants); `proxy.ts` applies it first and rewrites to
    Next's not-found page (404 + noindex, matcher covers dotted slugs) and
    `app/sitemap.ts` filters upstream entries through the same policy and uses
    the instance's deployment URL.
  - `packages/core/onboarding/step-order.ts` keeps the questionnaire steps out
    of the persisted order; navigation and the completion-time questionnaire
    flush derive from the same list, so setup never rewrites historical answers.
  - `packages/views/onboarding/labrastro-marketing.ts` keeps the upstream cloud
    cards unmounted in `step-platform-fork.tsx` and `step-runtime-connect.tsx`
    on Web and Desktop (upstream `v0.14.1` removed the cloud slide from
    `runtimes-intro.tsx`).
  - Upstream `server/internal/handler/contact_sales.go` is retained `0-diff`
    and dormant; `/api/contact-sales` stays unregistered.
  - Keep `StarPrompt` unmounted and `SHOW_MULTICA_HELP_LINKS` false for both
    the Help menu entry and its star-count query. Keep `star-prompt/*`,
    `platform/github-star.ts`, `handler/github_star_relay*.go` and
    `daemon/github_star*.go` identical to upstream. Leave both
    `/api/me/star-prompt/github-star/*` and
    `/api/daemon/runtimes/{runtimeId}/github-star/*` unregistered (POST
    `check` and `star` under the former must return 404). Keep the daemon's
    `github-star-v1` capability and `github_star` pending-work dispatch disabled.
    In `apps/desktop/src/main/index.ts`, leave `setupGithubStar()` unregistered.
    Keep the main and shared GitHub star modules, tests and preload bridge
    identical to upstream.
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
| `packages/views/whats-new/releases.ts` | 0.16.0 Labrastro highlight registration | `withLabrastroWhatsNewReleases` (`labrastro-releases.ts`) | 3 |
| `packages/views/whats-new/heroes.test.tsx` | self-hosted exclusion of `workspace-plans` hero assertion | — | 1 |
| `packages/views/projects/components/project-detail.tsx` | project shell wiring (tabs, sidebar collapse, overview/wiki slots) | `useProjectEngineeringShell`, `cleanProjectTabParams` (`project-engineering-entry.tsx`), `EngineeringIssuesContext` | 21 |
| `packages/core/command-bar/context-store.ts` | Wiki page-local navigation context | `kind: "wiki"` | 1 |
| `packages/views/search/use-root-model.ts` | baseline Wiki search model plug | `useWikiSearch`, `WikiSearchModel` (`labrastro-wiki-search.tsx`) | 6 |
| `packages/views/search/root-view.tsx` | baseline Wiki ranked and page-prioritized group slot | `WikiSearchGroup` (`labrastro-wiki-search.tsx`) | 12 |
| `packages/core/types/api.ts` | project table and pending issue filters | `IssueTableFilters.milestone`, `ListIssuesParams.engineering_pending` | 2 |
| `packages/core/api/client.ts` | serialize pending filter | `engineering_pending` | 1 |
| `server/internal/handler/issue.go` | pending list and milestone cleanup | `engineeringPendingPredicate`, `LabrastroDeleteEngineeringIssueMilestones` | 4 |
| `packages/core/issues/stores/view-store.ts` | view-local filter and resets | `engineeringMilestone` | 4 |
| `packages/views/issues/surface/use-issue-surface-controller.ts` | table spec, active filters and selection scope | `useEngineeringMilestone` | 7 |
| `packages/views/issues/surface/use-issue-surface-data.ts` | client-side Gantt membership | `useEngineeringGanttIssues` | 2 |
| `packages/views/issues/components/issues-header.tsx` | native filter menu | `EngineeringMilestoneFilter` | 6 |
| `packages/views/issues/components/filter-chips-bar.tsx` | removable filter chip | `useEngineeringChip` | 4 |
| `packages/views/issue-views/view-header.tsx` | show native chips for transient project filters | `milestoneActive` | 5 |
| `packages/views/issues/components/batch-action-toolbar.tsx` | shared project selection action | `LabrastroBatchMilestoneAction` | 2 |
| `server/internal/handler/issue_table_query.go` | project filter and SQL predicate | `engineeringStageID`, `Milestone.appendPredicate` | 2 |
| `packages/views/projects/components/project-overview.tsx` | `wikiTab` slot in `ProjectTabs` and engineering overview slot | `wikiTab` | 3 |
| `packages/core/realtime/use-realtime-sync.ts` | WS subscriptions + workspace-wide invalidation | `subscribeLabrastroEngineeringEvents` (`labrastro-engineering-realtime.ts`), `invalidateLabrastroEngineeringQueries` | 5 |
| `packages/core/types/events.ts` | event names + payload-map re-export (carries engineering events via `labrastro-events.ts`) | `LabrastroWSEventType`, `LabrastroWSEventPayloadMap` (`labrastro-events.ts`) | 4 |
| `packages/core/projects/queries.ts` | engineering keys merged into `projectKeys` + option re-exports | `engineeringProjectKeys` (`engineering-query-keys.ts`), `engineering-queries.ts` | 4 |
| `packages/core/projects/mutations.ts` | delete-project cleanup + hook re-exports | `projectKeys.engineeringAll`, `export * from "./engineering-mutations"` | 2 |
| `packages/core/api/index.ts` | schema/type re-exports | `export * from "./labrastro-engineering-exports"` | 1 |
| `apps/desktop/src/renderer/src/App.tsx` | re-auth destination restore, logout clear, expiry preserve | `engineeringReauthDestination` etc. (`platform/engineering-deep-links.ts`) | 5 |
| `apps/desktop/src/renderer/src/stores/tab-store.ts` | `?page=&section=&thread=` landing on a matched tab | `applyEngineeringWikiLanding` (`platform/engineering-deep-links.ts`) | 4 |
| `apps/desktop/src/renderer/src/routes.tsx` | desktop route entry | `ProjectEngineeringPage` | 3 |
| `packages/core/paths/paths.ts` | project and Wiki deep links | `projectEngineering`, `ProjectDetailTarget.milestone` | 6 |
| `packages/core/paths/tab-presentation.ts` | desktop tab title for engineering subpage | `subject.section === "engineering"` | 2 |
| `packages/core/paths/tab-subject.ts` | desktop tab subject parse/key for engineering subpage | `section?: "engineering"` | 4 |
| `packages/views/projects/components/index.ts` | barrel export | `EngineeringOverview` | 1 |
| `packages/views/i18n/resources-types.ts` | locale resource typing | `engineering.json` | 2 |
| `packages/core/diagnostics/diagnostic-context.ts` | redacted path pattern | — | 1 |
| `packages/core/package.json` | engineering subpath exports | `./projects/baseline-wiki-diff`, `./projects/wiki-markdown`, `./projects/wikilink-resolution`, `./projects/wiki-frontmatter` | 4 |
| `packages/views/package.json` | Quartz graph runtime and TypeScript declarations | `pixi.js`, `@tweenjs/tween.js`, `d3-drag`/`d3-force`/`d3-selection`/`d3-zoom`, four `@types/d3-*` packages | 10 |
| `packages/views/issues/components/issue-detail.tsx` | issue sidebar/peek baseline backlinks | `IssueBaselineRefsSection` (`labrastro-issue-baseline-refs.tsx`) | 3 |
| `packages/views/rich-content/rich-content.tsx` | `mention://wiki/...` & bare Wiki URL unfurl chips | `tryRenderWikiMention`, `renderWikiMentionChip` (`engineering-baseline-mention-card.tsx`) | 7 |
| `packages/views/editor/attachment-preview-modal.tsx` | lazy GLB preview branch and icon | `LabrastroGlbPreview` | 5 |
| `packages/views/editor/hooks/use-inline-media-url.ts` | share preview retry and recovery with the lazy viewer | `retryAttachmentPreview`, `recoverFailedPreview` | 2 |
| `packages/views/editor/utils/preview.ts` | GLB type, detection and preview eligibility | `glb` | 3 |
| `packages/views/editor/utils/file-icon.ts` | GLB file icon | `glb` | 1 |
| `packages/views/editor/utils/link-handler.ts` | extend `parseWorkspaceEntityLink` for `?tab=wiki&page=...` project links | `parseWikiProjectQuery`, `WikiMentionRef` (`labrastro-wiki-link.ts`) | 8 |
| `packages/views/editor/schema/mention.ts` | omit `@` prefix for `wiki` mentions in text/markdown codec | — (`type === "wiki"`) | 2 |
| `packages/views/editor/extensions/mention-view.tsx` | inline TipTap NodeView chip for `type === "wiki"` | `WikiMentionCardById` (`engineering-baseline-mention-card.tsx`) | 3 |
| `packages/views/editor/extensions/mention-suggestion.tsx` | Flat Wiki rows, relevance merge, reserved slots, project prefetch and cache subscription | `WikiMentionRow`, `buildWikiMentionItems`, `withCachedWikiMentions`, `isWikiMentionCacheEvent`, `RESERVED_WIKI_SLOTS` | 24 |
| `packages/views/editor/extensions/index.ts` | forward `getWikiActiveProjectId` to `createMentionSuggestion` | `getWikiActiveProjectId` | 2 |
| `packages/views/editor/content-editor.tsx` | optional `mentionProjectId` prop + active project context resolver for Wiki `@` prefetch | `resolveActiveWikiProjectId` (`labrastro-wiki-mention-suggestion.ts`) | 4 |
| `packages/views/editor/link-hover-card.tsx` | suppress redundant raw URL hover card on `.wiki-mention` chips | — (`wiki-mention`) | 1 |
| `packages/views/editor/styles/prose.css` | strip generic link underline on `a.wiki-mention` and clamp `span.wiki-chip` in table cells | — (`wiki-mention`, `wiki-chip`) | 3 |
| `packages/views/chat/components/use-chat-context-items.ts` | current-page `wiki` (`?tab=wiki`) & `doc` context route resolution | `parseLabrastroContextRoute`, `useLabrastroChatPageContext` (`labrastro-chat-page-context.ts`) | 2 |
| `packages/views/chat/components/chat-input.tsx` | truncate wiki context preview chip, show project subtitle, forward `mentionProjectId` | `mentionProjectId` | 1 |
| `apps/mobile/lib/markdown/markdown.tsx` | open `mention://wiki/...` deep link on web | `buildMobileWikiMentionUrl` (`labrastro-wiki-mention.ts`) | 4 |
| `server/internal/integrations/channel/workspace_reference_links.go` | rewrite outbound `mention://wiki/...` links to web URLs | `resolveLabrastroWikiReference` (`labrastro_wiki_reference.go`) | 2 |
| `server/internal/service/builtin_skills/multica-platform/SKILL.md` | route baseline Wiki tool contracts & docs/baseline boundary | `references/project-baseline.md` | 2 |
| `server/internal/service/builtin_skills/multica-platform/references/mentions.md` | document render-only `mention://wiki/...` protocol & CLI read command | — (`mention://wiki/`) | 4 |
| `server/cmd/server/router.go` | route registration | `RegisterLabrastroEngineeringRoutes` | 1 |
| `server/cmd/multica/main.go` | baseline CLI exit code hook | `labrastroBaselineExitCode` | 1 |
| `server/cmd/multica/cmd_project.go` | CLI subcommand registration | `newLabrastroProjectBaselineCmd`, `newLabrastroProjectEngineeringCmd` | 2 |
| `server/internal/handler/project_resource.go` | claim-time engineering context injection | `appendEngineeringProjectDescription` | 1 |
| `server/internal/handler/project.go` | delete-project cascade | `deleteProjectEngineering` (`labrastro_engineering.go`), baseline attachment cleanup | 4 |
| `server/internal/service/issue.go` | lazy comment carrier: option, preparation, transactional binding | `BaselineThreadID`, `prepareBaselineThread`, `bindBaselineThread` | 3 |
| `server/internal/handler/workspace.go` | delete-workspace cascade | `deleteWorkspaceEngineeringAndProjects`, baseline attachment cleanup | 5 |
| `server/internal/handler/file.go` | baseline wiki page attachment resolve/validate/persist/publish | `resolveBaselineAttachment`, `validateBaselineAttachmentOwner`, `persistBaselineAttachment`, `publishBaselineAttachment` | 5 |
| `server/internal/handler/project_access.go` | page-bound attachment visibility: the page's project decides and an orphan page fails closed, also for a caller whose empty hidden set skips the owner lookups; `requireAttachmentVisible` keeps such rows out of the "outside any issue" guest branch | `baselineAttachmentInHiddenProject` ×2 (`labrastro_baseline_attachment.go`), `att.BaselinePageID` | 4 |

"Expected lines" uses one mechanical metric: added lines vs the recorded
upstream base `a1b38eb190cb0c5f07378279d05f3f5960c37cc8` (v0.17.2). Count matching added lines, including comments, with this command
for each file except `packages/views/package.json` and the two What's New files.
For `whats-new/releases.ts`, verify the wrapper import, invocation and closing
`]);` against the diff. For `whats-new/heroes.test.tsx`, verify the single
removed `workspace-plans` fixture and the Labrastro label in `pinned-comments`.
Neither registration uses engineering names.

```sh
git diff -U0 a1b38eb190cb0c5f07378279d05f3f5960c37cc8 HEAD -- "$file" |
  grep '^+' | grep -Eiv '^\+\+\+|YSK|tabStorage[?]\.setBaseline' |
  grep -Eic 'engineering|milestone|baseline|wiki|LabrastroWSEvent|glb|retryAttachmentPreview|recoverFailedPreview'
```

When a file's residual exceeds its expected value after a sync, restore the thin
plug before merging. For `packages/core/package.json`, also verify the Wiki
parser's catalog entries for `mdast-util-gfm-table`, `micromark-extension-gfm-table`
and the dev dependency `micromark-util-types`.

For `packages/views/package.json`, check the ten graph dependency entries
and their lockfile resolutions directly, then run `pnpm check:deps-catalog` and
`pnpm --filter @multica/views exec vitest run projects/components/engineering-baseline-graph.test.ts`.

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
flags (`--blocked-by`, `--remove-blocked-by`, `--blocked`). During OL-1537,
`runIssueSearch` moved into fork-owned `cmd_labrastro_issue_search.go`. The
file keeps exactly three non-dependency differences from upstream
`a1b38eb190cb0c5f07378279d05f3f5960c37cc8`; after every sync,
`git diff <upstream-sha> -- server/cmd/multica/cmd_issue.go` must show these
and nothing else:

| # | Where | Difference |
| --- | --- | --- |
| 1 | `runIssuePullRequestsLink` | One brand string in the unsynced-PR error. |
| 2 | `runIssueCommentList` | Local flag-combination validation runs before the client, issue resolution and request (`c30be728e`); one copy of the rules. |
| 3 | `issueSearchCmd`, `issueSearchMaxLimit`, `runIssueSearch` | OL-458 `--scope`/`--offset` flags and the 50-row page clamp (`issueSearchMaxLimit`) declared in place. `runIssueSearch` stays at its upstream position (OL-1850) and makes three calls into fork-owned `cmd_labrastro_issue_search.go`: `applyIssueSearchPage` (workspace/`--scope`/`--offset` preflight and the effective `--limit`/`--offset`/`--scope`), `issueSearchJSONPage` (the `limit`/`offset`/`has_more` envelope) and `printIssueSearchHasMore` (the table `--offset` hint). |

OL-1753 registers `agent folder` in the fork-owned `cmd_agent_folder.go`
via `agentCmd.AddCommand(newAgentFolderCmd())`. No insertion in `cmd_agent.go`
is needed. Verify the single `references/agent-folders.md` routing row in the
built-in `multica-platform/SKILL.md` separately from the engineering count.

Blockers are read from upstream `effective_issue_blocker` by the fork-owned
`issue_graph.{go,sql}`; see [the graph API](../issue-graph-api.md).

### `server/internal/daemon/daemon.go`

| Anchor (function / symbol) | Fork file providing the implementation |
| --- | --- |
| `Daemon` embedded `daemonLabrastroState` (~line 572), `d.initLabrastro()` (~line 1019), `d.startLabrastroLoops()` (~line 2440) — fork state and lifecycle live in fork files | `labrastro_daemon_hooks.go`, `planquota_cache.go`, `hostmetrics.go`, `media.go` |
| `SendHeartbeatBatch` (~5224) uses `heartbeatBatchExtras(batch)` keyed by runtime ID. Single heartbeats (~5285, ~5447) use the same `heartbeatExtrasFor` directly. | `labrastro_client.go`, `planquota_cache.go` |
| Terminal usage conversion (~line 10820): `reportedTaskUsageEntries(provider, result.Usage)` | `labrastro_task_usage.go` |
| Task launch (~line 10406): `ctx = withThinkingLevel(ctx, thinkingLevel)` after `resolveTaskModelSelection`; drain loop (~line 11682): `msg = tagThinkingMessage(ctx, msg)` — the fixed-level transcript tag behind the thinking badge. Adaptive thinking was retired (OL-1846): no Jev, sample or step-effort plug remains | `thinking_tag.go` |
| `removeStaleRuntime` / `applyRegisterResponseInPlace` (~lines 1696, 1766, 1776): `d.planQuotaCache.Delete(...)` — one-line cache eviction next to upstream runtime-row deletion | `planquota_cache.go` (field on `daemonLabrastroState`) |
| DSH reason consts `dshMissingProfileReason` (~line 2712) etc. — in-place rebrand + rewording of upstream consts; not movable | `dsh_profile.go` (shared) |

Keep `startLabrastroLoops` limited to host metrics, Kimi, OMP and media.
Do not restore `antigravityPlanQuotaLoop`. Antigravity uses upstream
`agy usage --output-format json` and `rate_limits` for both the status bar
and Runtimes. Only OMP and Kimi use the daemon's `plan_quota` cache.
Keep the task completion path free of quota writes. Verify the media router
and all three Runtimes views prefer the latest observation (official on ties).

`planquota_kimi.go`'s loopback same-UID peer-proof security boundary
(`/proc/net/tcp` + `lsof`) is a hard red line: never move, weaken, or "clean
it up" while reshuffling any daemon code.

### `server/pkg/agent` quota boundaries

- `agent.go` keeps OMP options, tips, reply expectations and message
  metadata. Keep quota delivery on upstream rate-limit hooks.
- `claude.go` keeps branding, tips and stream message attribution.
  Use upstream `parseClaudeRateLimitEvent` for the entire quota path.
- `codex.go` keeps the Labrastro Agent SDK title. Pool safety checks for open
  commands, collaboration calls and active agents, their resets in
  `codex_process.go`, `codexResultUsageMap` and JSONL parsing follow upstream.
  Fork media jobs use the shared owned-process wait path.

## Restored host-file thin plugs (OL-1850)

Six upstream files once carried whole upstream functions cut out into fork
files, so every sync met a delete/modify conflict on them. Those functions
are back at their upstream positions; the fork difference is the plug below.
After every sync, confirm each plug still compiles, still points at the fork
symbol, and that no whole-function copy has reappeared in a fork file.

| Upstream file | Anchor (function / block) | Plug | Fork symbol / file |
| --- | --- | --- | --- |
| `server/internal/integrations/lark/outbound.go` | `processEvent` → `sendChatReply`; `sendChatReply` body | The call passes `inst.BotOpenID` instead of `mentionOpenID(binding)`. `literal := strings.ContainsAny(content, "<&")` and `mentions := p.replyMentionIDs(...)` open the body; a literal body skips `linkReplyReferences` and the card decision and `deliver` routes it to `sendLiteralReply`; both mention prefixes and the media card body use the plural helpers. The media lease, card-refused downgrade and attachment hand-off are upstream's | `replyMentionIDs`, `sendLiteralReply`, `prependTextMentions`, `prependMarkdownMentions` (`reply_mentions.go`) |
| `server/internal/handler/project_access.go` | `attachmentInHiddenProject`, `requireAttachmentVisible` | Every owner (`IssueID`, `CommentID`, baseline page) is checked in turn through `ownerInHiddenProject`; never collapse this back to upstream's single-branch `switch`, which lets a mixed row through its more permissive owner. The page owner is one tail call. Upstream's `hidden.Empty()` early return is the same call: a caller who sees every project skips the owner lookups, never the orphan-page check (a row without a page still answers without a query). `requireAttachmentVisible` reads its 404 wording once (`attachmentNotFoundText`) and keeps `BaselinePageID` out of the "outside any issue" guest branch | `baselineAttachmentInHiddenProject`, `attachmentNotFoundText`, `requireAttachmentVisibleWithNotFound` (`labrastro_baseline_attachment.go`) |
| `server/internal/handler/agent.go` | `UpdateAgent`, before the runtime-loading condition | `levelInRequest := req.ThinkingLevel != nil` and `clearLegacyThinkingLevel(&req, existing)`; the condition tests `levelInRequest`. The MUL-2339 `thinking_level` block itself is upstream's | `clearLegacyThinkingLevel` (`labrastro_agent_thinking.go`) |
| `server/internal/handler/daemon.go` | `buildClaimedTaskResponse`, `!forceFresh` chat block | Two lines: `latest := h.applyChatSessionCandidateGap(r.Context(), task, cs.ID, contextRevision, &resp)` after `contextRevision`, and `latest.discloseFallbackGap(err, prior.SessionID, &resp)` after `GetLastChatTaskSession`. The fallback `switch` and the MUL-5305 rollout query are upstream's, agent-scoped since v0.17.2 like the candidate lookup in the plug. `pkg/agent` is imported under upstream's name; the import order and struct alignment differ only because upstream's file is not gofmt-clean and the fork's must be | `chatSessionCandidate`, `applyChatSessionCandidateGap`, `discloseFallbackGap` (`labrastro_daemon_claim.go`) |
| `server/internal/daemon/dsh_profile_test.go` | `TestDshProfileWithExplicitHomeOnly`, `TestDshMulticaProfilePresent` | Upstream tests in place, adapted to the launcher-level `dshMulticaProfileState` through the `dshLauncherForHome` fixture; the fork-only multibyte-tail and migration-refusal cases stay in `dsh_profile_labrastro_test.go` | `dshLauncherForHome` (same file), `dsh_profile_labrastro_test.go` |

`server/cmd/multica/cmd_issue.go` completes the six; its plug is row 3 of
[the high-churn ledger](#high-churn-file-thin-plug-ledger-cmd_issuego--daemongo).

### Auth and account-deletion thin-plug anchors

| Upstream file | Plug & invariant | Fork symbol / file |
| --- | --- | --- |
| `server/internal/middleware/auth.go` | Retains `auth.WithIdentity(...)` injection across `task` and unified `pat` (cached + DB via `resolvePAT`, forwarding `PATAuth.expiresAt`) authentication branches alongside upstream `NewTaskRun` and `withPersonalAccessToken` (after upstream `MUL-10482` retired `mcn_`). Rejects JWTs issued for `media-job`. Identity is required by `labrastro_engineering.go` (`auth.IdentityFromContext`). | `auth.WithIdentity` (`internal/auth/`) |
| `server/internal/handler/account_deletion_cleanup.go` | Calls `LabrastroDeletePersonalDataByUser` right after upstream `DeletePersonalDataByUser` in `accountDeletionPersonalData` to delete per-user `quota_source`, `labrastro_issue_tip_state` and `labrastro_known_topic` rows; pairs with `deleteWorkspaceEngineeringAndProjects` (`handler/workspace.go`) and `LabrastroDeleteTipChatSession` (`handler/chat.go`). | `LabrastroDeletePersonalDataByUser` (`pkg/db/queries/labrastro_ysk.sql`) |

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
