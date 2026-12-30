# CI gates

The `CI` workflow keeps `frontend` and `backend` as its scope aggregates.
`scripts/ci-scope.mjs` validates the path decision and every dependency result:
selected jobs must succeed and only unselected jobs may be skipped. Daily and
manual runs select all scopes. After this workflow has merged into `main`, the
optional [branch protection rule](#main-branch-protection) takes **`CI required`**
as its required check:
it always runs and requires both aggregates to succeed, rejecting failed,
cancelled, skipped or missing results. The release workflow also has a `backend`
job, so its skipped packaging result must not be mistaken for the CI gate.

## Local unit test entries

`pnpm test` is the bounded local contract suite. It runs the shared branding,
YSK, notification, Inbox, comment-composer, engineering-navigation and shell
contracts in parallel with one Vitest worker per package, plus the complete
Mobile Vitest suite. Keep this default entry under one minute; do not raise individual
test timeouts or use cache hits to claim the budget.

`pnpm test:full` preserves the original unsharded Core, Views, Desktop, Web, UI
and Docs run for extended validation. `scripts/check.sh` calls this full entry.
CI remains authoritative for full coverage: `frontend-test` runs every package
except Docs, Mobile and Views, while both `frontend-views-test` shards run the
complete Views suite. The bounded default is a fast development gate, never a
replacement for the full CI or release/sync evidence.

## Go formatting

`backend-format` runs on the backend scope and feeds `backend`. It executes
`bash scripts/check-gofmt.sh` from the repository root. It recursively checks
Go files throughout `server/`, including tests, and fails on unformatted files
or formatter errors. Fork-owned files and fork edits to upstream files must
be formatted; unmodified upstream files must not acquire fork-only whitespace
changes just to satisfy this gate.

`scripts/gofmt-upstream-exceptions.txt` records the paths and Git blob IDs of
unformatted upstream originals, with the full upstream source commit in a
comment. The gate skips a listed path only when `git hash-object --no-filters`
matches that exact content. Editing or renaming the file automatically removes
its exemption; a stale entry cannot hide an unformatted fork edit. The gate
never rewrites files. Missing or malformed manifests fail closed, and manifest
changes select the backend CI scope.

This content-pinned list works with shallow checkouts and without network
access or an upstream ref in CI. It requires explicit reconciliation during
each [upstream sync](upstream-sync-checklist.md#go-formatting-scope): retain only
byte-identical, unformatted upstream originals, and take hashes from the
reviewed upstream commit, never from fork changes. The initial ten exceptions
come from `2ea01ae4ef55de4310b99af192d2dbd367832883`.

`bash scripts/check-gofmt.test.sh` proves that untouched upstream snapshots
pass without rewriting, while new fork files, edits to an exempted path and
syntax errors fail. Fixtures cover the repository's Go root, `server/cmd/`,
nested tests and paths with spaces. The regression uses the same no-argument
command as CI from a disposable root with no Git history. Run both commands
locally with Git and the CI Go 1.26 toolchain on `PATH`.

## Upstream sync gate

The `upstream-sync` job feeds `backend` and is selected on every run through
the `always` scope, so a skipped or failed result fails `CI required`. Its
first step, `scripts/upstream-sync/ci-detect.sh`, decides in seconds whether
the change is an upstream sync — the branch is under `sync/`, the head merges
upstream ancestry the base lacks, the change touches the gate's own files
(`gatePaths` in `scripts/upstream-sync/ledger.json`), or the run is a
scheduled or manual full run — and only then runs
`node scripts/upstream-sync/gate.mjs check`. The script prints the one
`run=true|false` line the second step reads and fails the step when the
detection itself fails (a base that does not resolve is a broken run, never an
ordinary change), so a review that could not run never reads as a skip. Every
other pull request pays one blobless checkout and that detection step.

The review is ledger-driven and records no commit: it takes the previous
upstream baseline from `git merge-base`. A head that merged upstream names the
tip in its own merge commit, so a manual sync is reviewed against what it
merged. A head that has not taken the `upstream` branch's newest history yet
(the rehearsal moved the branch first, a draft PR is still open) is reviewed in
its steady state against the merge base, so the branch moving never turns a
full run or an ordinary pull request red; only a `sync/*` branch is held to the
tip. The job installs nothing; the gates the
[rehearsal](upstream-sync-checklist.md) chains (`scripts/brand/sync.mjs`,
`check-branding.mjs`, `check-gofmt.sh`, `check-migration-numbers.mjs` and the
wakeup-capture Go test) already run in their own jobs on the same pull request.

## Retained product E2E

`retained-e2e-tests` feeds `frontend`, including when only backend/migrations or
E2E files changed. The scope covers Web/Desktop/shared code, backend, fixtures,
the dedicated configuration/runner and dependency inputs. Documentation-only
changes do not allocate the browser runner.

The job installs locked dependencies and Chromium, then runs:

```bash
bash scripts/test-retained-e2e.sh
```

The script builds the actual Go server and production Web app, applies all
migrations to the job's disposable PostgreSQL 17 service, and runs exactly the
seven specs in `playwright.retained.config.ts` `testMatch`: `onboarding-smoke.spec.ts`,
`dag-task-lines.spec.ts`, `comments.spec.ts`, `labrastro-comments-composer.spec.ts`,
`labrastro-marketing-boundary.spec.ts`, `labrastro-wiki-comments.spec.ts` and
`labrastro-wiki-rich-content.spec.ts`. That configuration is the single source
of truth: a spec added there must also be added to the runner's precheck and to
the [sync checklist](upstream-sync-checklist.md#product-and-delivery-gates).
Before any build or
migration, it verifies that all required spec files exist; a rename or deletion
fails the gate instead of silently running fewer files. It uses local test
credentials, API `127.0.0.1:18080`, Web `127.0.0.1:13000` and database
`labrastro_e2e` on `127.0.0.1:15432`. It overwrites inherited application/database
URLs and disables email delivery, self-host/Next.js telemetry and PostHog
analytics (`DO_NOT_TRACK=1`, `NEXT_TELEMETRY_DISABLED=1`,
`ANALYTICS_DISABLED=1`), including when the shell supplies a PostHog key.
No production secret is needed.
No daemon/agent process, production account or production database participates.

Use a disposable checkout without root `.env`/`.env.worktree` or Web dotenv
overrides. The runner rejects those files before building or migrating.
Playwright owns both service processes, refuses to reuse an existing server,
waits for readiness and stops the processes on completion. Tests run with one
worker, no retries and `forbidOnly`; existing product assertions remain intact.
The artifact `retained-e2e-<run_id>-<run_attempt>` retains setup/build logs, the
HTML report, screenshots and failure traces for seven days. Server output also
appears in the job log.

For local reproduction, first provision a **new disposable** PostgreSQL service
with the same database, user/password `labrastro_e2e` and loopback port 15432.
For example, on a host with Docker, from that disposable checkout:

```bash
docker run --rm --detach --name labrastro-retained-e2e-db \
  -e POSTGRES_DB=labrastro_e2e -e POSTGRES_USER=labrastro_e2e \
  -e POSTGRES_PASSWORD=labrastro_e2e -p 127.0.0.1:15432:5432 \
  pgvector/pgvector:pg17
trap 'docker stop labrastro-retained-e2e-db' EXIT
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium
bash scripts/test-retained-e2e.sh
```

A sandbox without container permission is equivalent: provision a **new
one-off native** PostgreSQL 17 instance instead of the container — a fresh
UTF-8 cluster created for this run, with the contrib extensions (`pgcrypto`
and `pg_trgm`; the optional `pg_bigm`/`pg_cron` steps already skip when
unavailable) and the same role, database and loopback port 15432. The
isolation requirement is what matters, not the container: port 15432 must be
free before that instance starts, the role/database setup and the runner
below talk only to the instance started for this run (stop at once if it
fails to start; never continue against a port another process owns), and the
instance and its data directory are removed afterwards. A sync or acceptance
task must not block on the container form (OL-1349).

Do not point this recipe at a shared database or tunnel production to the test
port. Existing developer checkouts should continue using their managed
`make up`/`make down` environment and ordinary `playwright.config.ts`.

If the hosted job cannot run, record its actual failed step and logs. The
temporary release gate is this same full command on a disposable supported
Linux host against the exact reviewed candidate SHA, with every retained test
passing and the report attached to the release handoff. Missing browser,
database, build or test evidence blocks release; a skip, unit-only result or
an existing-account smoke test does not satisfy this gate.

## Main branch protection

This is a one-time repository administration setting and an independent,
optional operations recommendation for the repository owner — not a per-PR,
per-sync or per-release gate. Agents hold no branch-administration access; an
unprotected `main` (for example a `404 Branch not protected` lookup) must not
block, hold or fail a sync, review or merge (OL-1349). The workspace
discipline — PR, green `CI required`, cross-family review before merge —
applies either way.

A repository administrator configuring it should apply the following in this
order:

1. **Require a pull request: on. Required approvals: 0** (leave **Require
   approvals** unchecked). Authors and reviewing agents share the GitHub
   identity `AstralSolipsism`, which cannot approve its own PR. Requiring even
   one GitHub approval with administrator enforcement would prevent every
   agent-authored PR from merging. Dismissing stale GitHub approvals is therefore
   not applicable. The workspace still requires two sequential expert reviews
   for high-risk changes, each recording approval of the final head SHA in the
   issue; a new head needs fresh review.
2. **After this PR has merged into `main`**, require the successful
   **`CI required`** check from GitHub Actions and require branches to be up to
   date before merge. Before that merge, other PRs' merge refs do not contain
   this job, so requiring it would block them on a check they cannot produce.
   Update other open PR branches from the new `main` so their new runs include
   the check.

Enforce the rules for administrators and bypass-capable roles as well; leave
no direct-push/bypass allowance, force pushes or deletions. This change adds no
requirement to resolve GitHub review conversations; any such separate policy
is Master's decision.

After saving the rule, verify in GitHub that an ordinary direct update to main
is disallowed and a PR with a failed/missing required aggregate cannot merge;
use the rule UI/API, not a destructive test push. Token access to repository
content does not establish access to branch administration. When the current
token is denied, list these exact settings as the recommendation for Master
without changing identities, and continue the task without waiting on it.

See [GitHub's branch protection reference](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
and [Playwright's service lifecycle](https://playwright.dev/docs/test-webserver).

## Per-case evidence for linked pull requests

Keep the required CI jobs and the C4 test bindings. The GitHub App needs
Actions and Contents read access in addition to the usual PR check permissions.
Enroll each producer in `.github/test-evidence.json` on the default branch.
Use the exact displayed job name, including matrix values. For example, a
repository using nextest can add this entry to the configuration object.

```json
{
  "native": {
    "workflow": ".github/workflows/ci.yml",
    "artifact": "native-cases",
    "format": "nextest",
    "target": "x86_64-unknown-linux-gnu",
    "files": [".config/nextest.toml"],
    "prefixes": ["shop::orders/"]
  }
}
```

- List all local collector inputs in `files`, including scripts and action
  locks. The workflow and these files must match the base revision. Use an
  isolated runner that keeps the report, uploader and credentials outside
  the test process's control. Check the actual checkout against the Actions
  merge SHA and record its two parents. Changes to the trust path take
  effect on subsequent PRs after review and merge.
- Each selector matches one full entry or a prefix ending in `/`. Every
  matching job is required. Use disjoint selectors for shards and repeat a
  selector for required environments. An optional `target` must match the
  recorded target. Keep C4 entries stable and fully qualified.
- For Go, collect the same uncached `go test -json` stream that decides the
  job. See `backend-tests` and `scripts/test-go-evidence.go`. The entry is
  `path/to/file_test.go::TestName/subtest`, the case ID is
  `module/package::TestName/subtest`. The regular group excludes only the
  package successfully executed in isolation.
- For Rust, keep nextest's JUnit XML as `junit.xml`. Use the suite's binary
  ID and full test name, e.g. `shop::orders/invoice::window`. If only console
  output exists, configure `[profile.default.junit]` with `path = "junit.xml"`
  and run `cargo nextest run --locked` for the existing binary tests once.
  Keep separate doctest coverage where applicable. Include `cases.json`
  with string fields `run_id`, `attempt`, `pr`, `commit_sha`, `base_sha`,
  `head_sha` and an `environment` object containing the actual `toolchain`
  and `target`. Rust cases come exclusively from the XML.
- Use an immutable upload step named `Publish test evidence` in that job.
  Upload the files at the archive root under a unique artifact name
  `<artifact>-<github.run_id>-<github.run_attempt>`. Fail on missing files
  and conflicting uploads. Sync the linked PR while checks are queued or
  running. A first sync after completion cannot establish prior scope.
  Inspect `test_evidence[].execution` for the frozen scope and report link,
  or `reason` and `recovery_action` for a gap.
