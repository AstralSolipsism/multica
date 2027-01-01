# Upstream sync checklist

Complete this checklist in the sync PR against explicit fork-base, upstream
and resulting head SHAs. The [retained fork product constraints](#retained-fork-product-constraints)
remain acceptance criteria. A clean merge is insufficient. The external
conversation boundary was retired by OL-1274; Feishu ingress, task tokens and
wakeups follow upstream.

The mechanical checks live in `scripts/upstream-sync` and are driven by
[`ledger.json`](../../scripts/upstream-sync/ledger.json), the single source of
truth for thin-plug anchors and residual line budgets, the one migration the
fork rewrites, the brand overlays and the risk signals. The ledger's `baseline` records
the release tag and SHA used to measure `thinPlugs`. For each sync, compare
every budget with `git diff --numstat v0.19.2..HEAD` using the reviewed tag.
Set both counts exactly and remove any host that now matches upstream after
checking that its behavior is intact. The gate still derives the prior
baseline from Git ancestry at run time.

- `.github/workflows/upstream-sync-rehearse.yml` (scheduled, or manual with a
  tag, SHA or branch) fetches `multica-ai/multica` read-only, fast-forwards
  the `upstream` branch, trial-merges with the brand driver, runs every check
  below plus the existing gates, and writes a report with a light/heavy
  channel decision. The `upstream` branch moves forward whenever the release
  descends from it, heavy sync included. A draft `sync/upstream-<ref>` PR opens
  or updates only when nothing outside generated files conflicts; a heavy sync
  without one turns the run red once the branch has moved. Generated means
  `pnpm-lock.yaml` or a Go file that both sides open with the Go convention's
  `// Code generated … DO NOT EDIT.` line (sqlc's output); a hand-written file
  inside a generator's directory (`server/pkg/db/generated/comment_row.go` and
  its likes) conflicts for a person, and so does a file either side stopped
  marking or a Go file upstream deleted while the fork changed it. The
  workflow never pushes to the official repository and never merges into
  `main`.
- Even during conflicts the rehearsal resolves relative imports in
  `packages/**/*.ts` and `.tsx` against the Git snapshot. Missing targets
  include the caller and line. Conflicted callers or targets count as
  unverified, so a partial scan without known failures reports `skipped`.
  This checks paths only. Rerun type checks after resolving conflicts.
- The `CI` job `upstream-sync` runs the ledger review on every `sync/*`
  branch (the workflow's `sync/upstream-<ref>` or a manual `sync/OL-…`), on
  changes that merge upstream ancestry the base lacks, on changes to the
  gate's own files or any thin-plug host and on full runs. Other PRs pay only the detection
  step (`scripts/upstream-sync/ci-detect.sh`, which fails the step when the
  detection itself fails rather than skipping the review). The upstream
  baseline is the tip the head merged; for a head that merely contains the
  `upstream` branch it is the newest official release the head contains
  (`git ls-remote --tags`, read-only) when that is newer than the branch, with
  a hint to fast-forward the branch; an official repository that cannot be
  asked fails the review as "could not run" (exit 2, nothing attributed to
  the head) rather than measure it against a branch that may be behind.
  After a manual merge, follow [Fast-forward the fork mirror](#fast-forward-the-fork-mirror).
- The workflow runs on the default branch only. Its credential is the
  repository secret `UPSTREAM_SYNC_TOKEN` when it exists (a fine-grained
  token or GitHub App token on this repository alone with Contents,
  Workflows and Pull requests read and write) and the built-in `GITHUB_TOKEN`
  otherwise. What each one cannot do, and what it triggers:
  - The built-in token never has the Workflows permission. A release that
    changes files under `.github/workflows` (upstream's `ci.yml` changes ride
    along) is refused at the push, and `publish` fails naming the secret,
    before anything is written. Configure `UPSTREAM_SYNC_TOKEN` (Settings →
    Secrets and variables → Actions) to let those releases through.
  - Opening the draft PR with the built-in token needs the repository setting
    "Allow GitHub Actions to create and approve pull requests" (Settings →
    Actions → General → Workflow permissions); until an owner enables it,
    `publish` fails naming the sync branch it pushed, and the draft PR is
    opened from the branch by hand. A token in `UPSTREAM_SYNC_TOKEN` with
    Pull requests write opens it regardless of that setting.
  - Pushes with either credential start no workflow: this repository's `push`
    triggers are `main` only, and events caused by the built-in
    `GITHUB_TOKEN` create no run at all. The draft PR's `pull_request` runs
    (`CI`, `migration-numbers`, `mobile-verify` and `release.yml`'s
    validation, each by path) wait for approval when the PR was opened with
    the built-in token (**Approve workflows to run** on the PR) and start at
    once when it was opened with `UPSTREAM_SYNC_TOKEN`. No release or
    deployment workflow is triggered either way.
- A `--ref` that is a full 40-character SHA is official only when an official
  tag, `main` or branch contains it; a commit only an official branch reaches
  costs one fetch of every official branch (about two minutes and 400 MB on a
  runner). A commit of this fork is refused even though GitHub serves it from
  the official URL.
- `--publish --report <report.json>` trusts nothing the checkout remembers:
  the private refs it holds from the official repository are dropped and
  fetched again, and the report's ref must resolve to the commit the report
  reviewed. A tag revoked or a branch moved since the rehearsal is refused
  before any write, with a message to run the rehearsal again. `--no-fetch`
  reads the refs as they stand and is for offline use only.
- Locally, from a checkout whose `origin` is the fork:

  ```sh
  node scripts/upstream-sync/rehearse.mjs --ref v0.19.2 --out /tmp/upstream-sync
  node scripts/upstream-sync/gate.mjs check --base origin/main --head HEAD
  ```

Each sync's merge lineage, migration evidence and measurements are recorded in
its sync PR and upgrade issue, not in per-sync ledger files under
`docs/engineering/` (OL-1539).

## Fast-forward the fork mirror

When the gate reports `upstream-branch-behind`, verify that the push URL of
`origin` belongs to `AstralSolipsism/multica`. Resolve the official tag from
the read-only source and compare the commit with the reviewed release SHA.
For v0.19.2 the expected commit is `88c2c27dfcafa429ed3a039a801a4921a18b630f`.
Both ancestry checks must pass before an authorized maintainer pushes.

```sh
set -e
git remote get-url --push origin
git fetch --no-tags origin main upstream
git fetch --no-tags https://github.com/multica-ai/multica.git refs/tags/v0.19.2
release=$(git rev-parse 'FETCH_HEAD^{commit}')
test "$release" = 88c2c27dfcafa429ed3a039a801a4921a18b630f
git merge-base --is-ancestor origin/upstream "$release"
git merge-base --is-ancestor "$release" origin/main
git diff --name-only origin/upstream "$release" -- .github/workflows
```

Skip the push if the mirror already contains the release. If the histories
diverge, stop and review the ancestry. Never force-push or publish the fork
merge commit to this ref. The v0.19.1 to v0.19.2 delta leaves workflows
unchanged. If a future release changes them, the fork credential also
needs Workflows write. Verify the remote tip and rerun the gate.

```sh
git push origin "$release:refs/heads/upstream"
git ls-remote origin refs/heads/upstream
git fetch --no-tags origin upstream
node scripts/upstream-sync/gate.mjs check --base origin/main --head HEAD
```

## Migration identity and execution order

- [ ] The review's `migrations` check requires every upstream migration to be
  byte-identical in the fork. The only exception is
  `467_autopilot_trigger_creator_from_autopilot` (`migrationExceptions` in the
  ledger): the fork version changes column comments only and never infers a
  legacy trigger's principal from its autopilot creator; its no-backfill
  behavior and unresolved-trigger denial must survive. The exception is
  policed file by file: each of its up and down SQL must equal the fork's
  version before the sync (`main`), so adopting upstream's up or down SQL
  alone is an error, never a pass. A rewritten, removed or adopted-override
  migration is an error; an upstream change to the exception is a risk to
  re-review. For every exception carried forward, record
  filename, upstream SHA, fork SHA, before/after behavior, rationale, affected
  existing installations and new-install/upgrade evidence in the sync PR
  (reconcile the historical record with OL-110 T14; never rewrite a migration
  already recorded on an installed database).
- [ ] `incoming-migrations` flags an upstream migration that redefines
  `capture_issue_wakeup` (fork 9009/9028, restored to upstream 579 by 9066) or
  carries a foreign-key or permission statement; it reads the incoming SQL
  from git, so a conflicted rehearsal reports it too. For the wakeup capture
  run from `server/`: `go test ./internal/migrations -run TestLabrastroWakeupCapture -count=1`
  (the rehearsal and `backend-tests` run it as well; the rehearsal's Go gates
  wait for a merge without conflict markers).
- [ ] If that inventory fails after an upstream replacement, add a **new fork
  migration** after every existing 9xxx one that re-applies the newest
  upstream definition verbatim; a fresh install runs 9009/9028/9066 after any
  upstream migration and would otherwise end on the older body. Do not merely
  update the expected filenames. Point `TestLabrastroWakeupCaptureMatchesUpstream`
  at the new pair and verify both fresh-install and upgrade order.

- [ ] Run `TestDatabaseHasNoForeignKeys` and the `TestLabrastroWakeupCapture`
  tests in `server/internal/migrations`. Exercise both a fresh database and
  a database migrated from the pre-sync fork. Roll back and reapply just the
  incoming versions (1082–1086 for v0.19.2) on disposable databases, then
  verify that neither database has foreign keys in the public schema.
- [ ] Verify application cascades for the fork tables.
  `DeleteChatSessionRows` must delete the tip source
  (9025) for both session and account deletion. Issue deletion must clear tips
  and milestone assignments (9083), and skill deletion must clear placements
  (9001). Exercise `TestLabrastroTipChatLifecycle`, `TestLabrastroDeleteIssueMilestone`
  and `TestLabrastroDeleteSkillPlacement` against migrated PostgreSQL.

## v0.19.2 upgrade checks

- [ ] Compare both directions of `1082_agent_instruction_change`,
  `1083_task_usage_hourly_recompute_dirty_agents`,
  `1084_issue_normalized_title_idx`, `1085_github_pull_request_local_reporter`
  and `1086_task_usage_hourly_agent_lookup` byte for byte with the tag.
  Verify the title index is valid and the hourly rollup uses the final
  agent lookup after fresh install and upgrade.
- [ ] Verify `FF_TWO_FACTOR_RUNS=false` on the target deployment before rollout.
  Migration 1082 creates the table regardless of the flag. With the default
  off, unattended runs should proceed without a verification hold.
  Check project chat and check-ins with `new_project` always on and confirm
  that changing an Engineering lead still requires the current decision maker.
- [ ] At a separately authorized release, verify a `v0.19.2-labrastro.1`
  candidate against the previous installed fork. Check the CLI and Windows
  installer against the internal `/downloads/latest.json`, verify archive
  checksums and the staged CLI version, and confirm Web and Desktop report
  the intended version and retain Labrastro branding. Keep mirror pushes,
  tagging, deployment and feed activation separate from the sync PR.

## Go formatting scope

- [ ] The review's `gofmt-exceptions` check requires every entry of
  `scripts/gofmt-upstream-exceptions.txt` to still name the unformatted
  upstream original at its exact blob. `gofmt-exception-drifted` means upstream
  changed the file: when it is still unformatted, record the blob ID of the
  reviewed upstream commit (`git rev-parse "<upstream-sha>:<path>"`, compared
  with `git hash-object --no-filters -- "<path>"`); when upstream is formatted
  now, drop the entry. `gofmt-exception-stale` (upstream deleted the file) and
  `gofmt-exception-inert` (the fork edited it, so it no longer applies) are
  cleanup hints: remove the entry. Never refresh a hash from fork content or
  exempt an entire directory; CI needs neither the upstream ref nor its history.
- [ ] Run `bash scripts/check-gofmt.test.sh` and `bash scripts/check-gofmt.sh`.
  Record list changes and the upstream commit in the sync PR; manifest-only
  changes must still run `backend-format`.

## Product and delivery gates

- [ ] Before the merge, run `git config merge.labrastro-brand.driver true` so
  the reviewed brand assets keep the fork copy instead of conflicting. After
  it, `node scripts/brand/sync.mjs --check` must pass; restore any reported
  asset from the fork parent (see [scripts/brand/README.md](../../scripts/brand/README.md)).
- [ ] The review's `brand-assets` check covers every image (`.svg`, `.png`,
  `.ico`, `.icns`, `.webp`, `.gif`, …) that upstream added or changed in
  `<upstream-base>..<upstream-ref>`: each must be a retained asset in
  `scripts/brand/labrastro-assets.json` (the merge driver keeps the fork copy)
  or be recorded under `brand.nonBrandAssets` in the ledger with the reason it
  carries no product mark. Redraw product branding with the Labrastro paw or
  wordmark when upstream's change matters, registering the asset in the
  manifest and `.gitattributes`. `brand-overlays` lists overrides in
  `packages/views/locales/brand/*.json` and `apps/mobile/locales/brand/*.json`
  whose upstream key was deleted; drop them.
- [ ] The machine scan covers image files only. Scan the upstream diff for
  Electron `nativeImage` and tray icons, favicons, Apple touch icons, Open
  Graph images, inline `<svg` and `data:image`, and inspect new standalone
  page headers in a browser.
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
  patches. Follow v0.19.1 for Antigravity stdin, stop handling and upload
  parsing. Verify exact attachment counts, native media execution, explicit-zero
  usage accounting, branding, Wiki links and math coverage.
- Use `MULTICA_ENV_PUBLIC_HOST` for direct LAN or VPN access to declared
  and detected environments. Keep the preview proxy and daemon tunnel retired.
- Keep `FF_TWO_FACTOR_RUNS` off by default. Check passkeys, TOTP, disabled
  accounts, security headers and Wiki Agent token epoch isolation.
- Check `TestFetchPRSnapshotRESTRerunSequence`, `TestSnapshotSameAttemptRefresh`
  (in memory) and `TestSnapshotAttemptPins` (PostgreSQL). Superseded checks
  must drop out before evidence collection. A completion for the same attempt
  keeps its original scope, and a late pending response cannot replace it.
- Leave `FF_MULTICA_V1` off by default. Keep the flat mention picker with
  cached Wiki suggestions and reserved search slots. Check localized release
  copy through 0.19.0, the engineering governance highlight and the
  self-hosted exclusion of `workspace-plans`.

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

## Thin-plug ledger

The engineering module (project engineering overview / baseline wiki,
[labrastro-engineering-api.md](labrastro-engineering-api.md)) lives in
fork-owned files; so do the CLI search, daemon, YSK, media and quota
features. Upstream files may only carry thin registration or call plugs.
`thinPlugs` in `scripts/upstream-sync/ledger.json` is the ledger: for each
upstream file it names the anchors (exact fork symbols or fragments that must
still be present), any symbol that must stay retired, and the residual line
budget (`git diff --numstat <upstream> <fork> -- <file>`). Before and after
every sync, `node scripts/upstream-sync/gate.mjs check` walks it: a missing
anchor, a restored symbol or a residual over budget is an error, and an
upstream change to a file marked as a permissions boundary is a risk.

New fork features default to fork-owned files only. Adding or widening an
upstream insertion, or changing what a plug calls, updates the ledger entry in
the same PR with the reason; the budget is the reviewed residual, never a
round number above it. When a residual exceeds its budget after a sync,
restore the thin plug before merging rather than raising the budget.

OL-2084 keeps the PR comparison and evidence fields on the upstream types.
`ghsnapshot/labrastro_snapshot_reports.go` selects reports for linked jobs.
`labrastro_report_pins.go` freezes evidence separately for each workspace
under the PR lock. Verify base-only retargets through both the webhook and
daemon paths. Automatic completion must call `allowPRAutoComplete` inside the
write transaction. Keep `handler/issue_workflow_entry.go`, `handler/search.go`
and `pkg/agent/stderr_tail.go` identical to upstream. They need no ledger rows.

In `internal/cli/update.go` the deletion budget includes retired GitHub
Releases and Homebrew update paths. Keep release selection and staged binary
verification in `labrastro_update.go`. Check that a legacy numeric installation
can upgrade, only a Labrastro release can be targeted, and a failed checksum
or version probe leaves the installed binary intact.

The two high-churn hosts deserve the discipline most: upstream rewrites
`server/cmd/multica/cmd_issue.go` and `server/internal/daemon/daemon.go`
often. Fork implementation code stays in separate fork-owned files
(`cmd_labrastro_issue_search.go` holds the search page helpers that
`runIssueSearch` calls; `labrastro_daemon_hooks.go`, `planquota_cache.go`,
`hostmetrics.go`, `media.go` and `thinking_tag.go` hold the daemon plugs)
and the hosts carry only the anchors the ledger names. In particular:

- The CLI attachment rewrite uses upstream `applyAttachmentLinks`; it carries
  no fork plug. Blockers use upstream's native flags (`--blocked-by`,
  `--remove-blocked-by`, `--blocked`) read by fork-owned `issue_graph.{go,sql}`
  ([the graph API](../issue-graph-api.md)); no `issue_dependency` plug exists.
- OL-1753 registers `agent folder` in the fork-owned `cmd_agent_folder.go` via
  `agentCmd.AddCommand(newAgentFolderCmd())`. Verify the single
  `references/agent-folders.md` routing row in the built-in
  `multica-platform/SKILL.md` separately from the ledger.
- `runIssueCommentList` validates flag combinations locally before it looks up
  credentials or calls the client. The ledger's `cmd_issue.go` entry carries
  no anchor for that order; the fork-owned Go test
  `TestRunIssueCommentListFlagGuardsBeforeCredentials` (`cmd_issue_labrastro_test.go`)
  holds it, and the rehearsal runs it (`goTests` in the ledger).
- Keep `startLabrastroLoops` limited to host metrics, Kimi, OMP and media. Do
  not restore `antigravityPlanQuotaLoop` (the ledger rejects it). Antigravity
  uses upstream `agy usage --output-format json` and `rate_limits` for both the
  status bar and Runtimes; only OMP and Kimi use the daemon's `plan_quota`
  cache. Since OL-1922 the Kimi and OMP collectors are event-driven: they
  observe when a runtime of theirs joins the local set and after a task on
  that provider exits (`prepareTaskLabrastroHooks` only signals the collector
  — the task path itself stays free of quota writes), and nothing polls on a
  timer. The quota_source job is retired with them: the owner's Runtimes page
  refreshes stale own sources on demand, from a list fetched for the current
  visit while the page is in view. Media workers claim on the server's
  `daemon:media_available` hint (hub methods in `daemonws/labrastro_media.go`,
  the daemon's dispatch in `wakeup.go`, the server advertising
  `media-available-hint-v1` in the heartbeat ack) and back off while idle only
  on a connection that negotiated that capability; otherwise they keep the
  fixed poll. Verify the media router and all three Runtimes views prefer the
  latest observation (official on ties).
- `planquota_kimi.go`'s loopback same-UID peer-proof security boundary
  (`/proc/net/tcp` + `lsof`) is a hard red line: never move, weaken, or "clean
  it up" while reshuffling any daemon code.
- `server/pkg/agent` quota boundaries: `agent.go` keeps OMP options, tips,
  reply expectations and message metadata, with quota delivery on upstream
  rate-limit hooks; `claude.go` keeps branding, tips and stream message
  attribution and uses upstream `parseClaudeRateLimitEvent` for the entire
  quota path; `codex.go` keeps the Labrastro Agent SDK title. Pool safety
  checks for open commands, collaboration calls and active agents, their
  resets in `codex_process.go`, `codexResultUsageMap` and JSONL parsing
  follow upstream; fork media jobs use the shared owned-process wait path.
- Auth and account deletion: `server/internal/middleware/auth.go` retains
  `auth.WithIdentity(...)` injection across the `task` and unified `pat`
  authentication branches (cached and DB via `resolvePAT`, forwarding
  `PATAuth.expiresAt`) alongside upstream `NewTaskRun` and
  `withPersonalAccessToken`, and rejects JWTs issued for `media-job`; the
  identity is required by `labrastro_engineering.go`.
  `server/internal/handler/account_deletion_cleanup.go` calls
  `LabrastroDeletePersonalDataByUser` right after upstream
  `DeletePersonalDataByUser` in `accountDeletionPersonalData`, deleting
  per-user `quota_source`, `labrastro_issue_tip_state` and
  `labrastro_known_topic` rows; it pairs with
  `deleteWorkspaceEngineeringAndProjects` (`handler/workspace.go`) and
  `LabrastroDeleteTipChatSession` (`service/chat_session_delete.go`).
- `packages/core/package.json` also carries the Wiki parser's catalog entries
  (`mdast-util-gfm-table`, `micromark-extension-gfm-table` and the dev
  dependency `micromark-util-types`); `packages/views/package.json` carries the
  ten Quartz graph dependency entries. Check their lockfile resolutions
  directly, then run `pnpm check:deps-catalog` and
  `pnpm --filter @multica/views exec vitest run projects/components/wiki/engineering-baseline-graph.test.ts`.

Key-generation guard: `engineeringProjectKeys.wikiRoot` keeps wiki reads under
`project-engineering/{wsId}/{projectId}/wiki`, outside the `projects/{wsId}`
prefix that issue and project events invalidate;
`packages/core/projects/queries.test.ts` pins the key shapes so an upstream
key reshape fails tests instead of silently missing cache invalidation.

Six hosts once carried whole upstream functions cut out into fork files, so
every sync met a delete/modify conflict on them: `cmd_issue.go`,
`server/internal/integrations/lark/outbound.go`,
`server/internal/handler/project_access.go`, `agent.go` and `daemon.go` under
that directory, and `server/internal/daemon/dsh_profile_test.go`. Since
OL-1850 those functions are back at their upstream positions and each host
carries only its plug; the implementation stays in the fork-owned file the
ledger entry's purpose names. After every sync, confirm each plug still
points at the fork symbol and that no whole-function copy has reappeared in a
fork file. What the anchors and the budgets cannot express:

- `cmd_issue.go`: `runIssueSearch` keeps its upstream position and makes
  three calls into `cmd_labrastro_issue_search.go`: `applyIssueSearchPage`
  (workspace, `--scope` and `--offset` preflight and the effective page),
  `issueSearchJSONPage` (the `limit`/`offset`/`has_more` envelope) and
  `printIssueSearchHasMore` (the table `--offset` hint).
- `lark/outbound.go`: `processEvent` passes the bot's `inst.BotOpenID`; the
  trigger's verified recipients come from `replyMentionIDs`
  (`reply_mentions.go`). A body carrying `<` or `&` goes out as a literal
  post (`sendLiteralReply`) and skips `linkReplyReferences` and the card
  decision. The media lease, card-refused downgrade and attachment hand-off
  are upstream's.
- `handler/project_access.go`: every owner (`IssueID`, `CommentID`, baseline
  page) is checked in turn through `ownerInHiddenProject`; never collapse
  this back to upstream's single-branch `switch`, which lets a mixed row
  through its more permissive owner. The page owner is one tail call.
  Upstream's `hidden.Empty()` early return is the same call: a caller who
  sees every project skips the owner lookups, never the orphan-page check (a
  row without a page still answers without a query).
  `requireAttachmentVisible` keeps `BaselinePageID` out of the "outside any
  issue" guest branch.
- `handler/daemon.go`: the import order and struct alignment differ from
  upstream only because upstream's file is not gofmt-clean and the fork's
  must be. The fallback `switch` and the prior-session query are upstream's;
  the fork adds the candidate lookup ahead of that query and the fallback
  gap between it and the `switch`. `gateTipChatClaim` is the chat claim's
  access check (403 `chat source access revoked`): an upstream change to the
  chat block of `buildClaimedTaskResponse` needs a review of that gate.
- `server/internal/daemon/dsh_profile_test.go`: the upstream tests run
  against the launcher-level `dshMulticaProfileState` (`dsh_profile_home.go`),
  which reads `DSH_HOME` from the launcher and never from its own
  environment; the fork-only multibyte-tail and migration-refusal cases stay
  in `dsh_profile_labrastro_test.go`.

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
