# Labrastro release contract

## Scope and current gate

All project repository reads, fetches, pushes, PRs, tags and Release operations
must explicitly target `AstralSolipsism/multica`. Never let a tool infer the fork's
upstream as its target. Historical module paths and copyright attribution are
not publishing destinations; retain LICENSE and NOTICE.

## Repository boundary with Labrastro-runtime

This repository owns the platform service components only (`backend`, `web`,
`cli`, `desktop`). Agent Runtime container images are built and versioned in
the separate private repository `AstralSolipsism/Labrastro-runtime`; the two
repositories interface exclusively through this project's published CLI
release artifacts — the `multica-cli-<version>-<os>-<arch>` archives
(`.tar.gz`, `.zip` on Windows) and `cli-checksums.txt`. Renaming either side
of that interface is a breaking cross-repository change. See
[local build instructions](../docs/local-builds.md#repository-boundary-with-labrastro-runtime).

`release.yml` contains the complete candidate graph described below. PR/main
events run static verification; only `workflow_dispatch` from fork `main` can
build an existing authorized tag. All jobs default to `contents: read`; only
the final `draft` job has `contents: write`. Every checkout names the fork.
`.goreleaser.yml` packages CLI archives with `release.disable: true`; the final
writer owns draft upload. There are no registry credentials, image export,
Helm push, Homebrew publishing or Desktop `--publish always`.
[GoReleaser's release configuration](https://goreleaser.com/customization/publish/scm/)
distinguishes disabling the Release pipe from merely keeping a release draft.

The GitHub workflow setting was verified as `disabled_manually` on 2026-09-15;
this implementation does not enable it or set repository variables. OL-83 owns
implementation/review; OL-84 owns the authorized tag/build/draft handoff after
merge and acceptance. Normal CI runs candidate contract tests even while
dispatch is disabled. Candidate dispatch runs Go tests, the live vulnerability
scan, frontend tests/typechecks and packaging regressions before draft upload.
There is no vulnerability bypass.

`scripts/candidate.py` generates `candidate-notes.md` for the final draft writer,
recording the source, tag, workflow run and artifact verification status.
GoReleaser's changelog is not used in those notes. Keep CLI packaging compatible
with its default local Git changelog, including a repository with only one tag;
it must not require a GitHub token or GitHub-only changelog template functions.

CI and release jobs require Go `~1.27.4`: at least 1.27.4, while accepting
newer 1.27 patches. This security floor is independent of the development
minimum in `server/go.mod`. A plain `1.27.x` can resolve to an older patch
while the `setup-go` version manifest catches up with an official Go release.
When raising the security floor, update all Go workflows, the shared
`.github/actions/setup-candidate/action.yml` action and the pinned Go builder
image in `Dockerfile` together so shipped binaries also receive the fixes.

The reviewed candidate must also pass the [retained product E2E gate](../docs/engineering/ci-gates.md#retained-product-e2e)
for its exact source SHA. Keep the run URL and report in the release handoff;
when hosted CI is unavailable, use the documented isolated-host gate before
release. A skipped or missing browser result is not release evidence.

PR [#42](https://github.com/AstralSolipsism/multica/pull/42), inspected at
`cb4bf5cbfe11960bd8ab36edda22bc2c542f9214`, remains an unmerged historical patch.
This change preserves its local-source image policy, operations ownership and
separate deployment window. It **replaces** its upstream-owner job guards and
upstream release instructions by removing the old publishing jobs altogether.
The withdrawn GHCR lowercase-owner repair is not retained. Do not merge #42's
workflow over this replacement or restart OL-31 to implement it.

## Source, tag and application version

The candidate identity is `(repository, full commit SHA, tag, version)`:

- Source is one reviewed commit contained in the freshly fetched fork `main`.
  Supply its full 40-character lowercase SHA explicitly; never substitute a
  moving branch or automatically decide that the current checkout is reviewed.
- Tag is exactly `vX.Y.Z-labrastro.N`. `X.Y.Z` matches
  `apps/web/package.json`; `N` is positive. No leading zeros, build suffix,
  `dirty`, `git describe` suffix, plain upstream tag or `0.0.0` base is allowed.
- Application version is the tag without `v`, e.g.
  `v0.4.43-labrastro.2` becomes `0.4.43-labrastro.2`. Use it in CLI/server
  ldflags, Web `NEXT_PUBLIC_APP_VERSION`, Desktop extraMetadata and filenames.
  Tags and download version directories retain `v`. Readers may still encounter
  old binaries reporting a leading `v`; that is input compatibility, not a new
  version sequence.
- For a new candidate on the same base, increment the greatest existing `N` by
  one. On a greater base, start at `1`. Compare components numerically (`.10`
  follows `.9`); never decrement the base. The default `candidate` mode applies
  these global constraints both before and after tagging, excluding only the
  candidate's own tag from comparison. A Labrastro suffix denotes our
  internal sequence even though SemVer calls it a prerelease. Update comparison
  support belongs to OL-80; do not strip arbitrary suffixes to treat dev as a
  release.
- An existing tag must still resolve to exactly that SHA, including annotated
  tags. One source SHA has one Labrastro tag. Never move a tag or reuse an old
  version for changed source. Rebuilding the same identity for verification is
  allowed; overwriting already delivered artifacts is not implicitly allowed.
  Historical verification requires explicit `rebuild` mode and an independently
  reviewed acceptance record on fetched fork `main`, as described below. Source
  ancestry, tag existence and tagger/commit dates cannot establish acceptance:
  a tag newly created on old source must not receive an automatic exemption.
- A proposal may be checked before tagging. It is not a reservation or a release:
  re-fetch the fork's tags and rerun the check before the separately authorized
  tag creation. Candidate packaging and draft delivery require `--require-tag`.

`v0.4.43-labrastro.1` / `9176fda8cd10b79a805702bdb3356e3ab259a94b` is historical.
Master confirmed its production deployment and feed activation in OL-31 on
2026-09-13. Its draft Release status does not mean production is still waiting.
The next candidate must include OL-72 through OL-78 (already in planning baseline
`530ae0385e1aa54d17c13207a275ba416997c104`) and all subsequently reviewed release
changes. The final SHA/tag is chosen by OL-84, not by this foundation PR.

## Executable preflight and build inputs

`node scripts/check-release.mjs` uses Node 22+ and Git only. It reuses the Desktop
version normalizer; existing `make build`, `deriveVersion`, `bundle-cli.mjs` and
development fallback behavior remain available. The script reads local Git data
only. It validates the explicit repository and GitHub context, origin fetch and
push URLs, complete history, clean tracked/staged/untracked source, exact HEAD,
main ancestry, tag/base/version agreement, tag immutability and revision order.
Ignored build output is allowed. One tracked path is exempt from the clean-tree
check: `apps/web/next-env.d.ts`, because Next.js rewrites it itself (`next dev`
and `next build` write different `.next/…/types` imports), so whichever variant
is committed, a build of the other mode leaves it modified. The exemption is
path-exact; any other modified, staged or untracked file still fails preflight.
Use an isolated checkout with no local source
or environment overrides; clean Git state cannot prove ignored inputs or human
review. Fetch freshness and review approval are the caller's responsibility.

From the repository root, first fetch **only the fork**, without forced tag
replacement (a tag conflict is a stop condition):

```bash
git fetch --no-recurse-submodules https://github.com/AstralSolipsism/multica \
  '+refs/heads/main:refs/remotes/origin/main' 'refs/tags/*:refs/tags/*'
```

For **proposal validation**, supply `reviewed_sha` and `reviewed_tag` from the
reviewed candidate record. The full SHA must already be contained in the fetched
fork `main` and include `scripts/check-release.mjs` and its Desktop import; this
requires the release changes to be reviewed and merged first. The planning
baseline `530ae038…` predates the validator and cannot run this entry.
Use an isolated, clean checkout whose origin points only to the fork. The
proposed tag must be unused and the next revision among all fetched candidate
tags (or `.1` for a greater source base). Then run from the repository root:

```bash
set -eu
: "${reviewed_sha:?Set the reviewed full SHA containing the validator on fork main}"
: "${reviewed_tag:?Set the reviewed unused vX.Y.Z-labrastro.N proposal}"
git checkout --detach "$reviewed_sha"
node scripts/check-release.mjs --repository AstralSolipsism/multica \
  --sha "$reviewed_sha" --tag "$reviewed_tag"
```

This creates no tag and never chooses a SHA for you. For example, if that
reviewed commit has package version `0.4.43`, `.1` is the greatest fetched
revision and the proposed tag is `v0.4.43-labrastro.2`, JSON reports
`version: "0.4.43-labrastro.2"`, `commit` equal to `reviewed_sha`,
`tag_exists: false` and `artifact_dir: "dist/candidate/v0.4.43-labrastro.2"`.
A dirty checkout, different HEAD, non-target origin or missing required tag
exits nonzero and emits no metadata on stdout (the one clean-tree exemption is
the generated `apps/web/next-env.d.ts` described above). After a tag is created,
`--require-tag` still rejects skipped revisions and base rollback.

The three required values also have environment equivalents. After the final
tag exists, component build scripts use this common entry before compiling:

```bash
set -eu
# Set these three from the reviewed candidate record, not from git describe.
export LABRASTRO_RELEASE_REPOSITORY=AstralSolipsism/multica
export LABRASTRO_RELEASE_TAG="$reviewed_tag"
export LABRASTRO_RELEASE_SHA="$reviewed_sha"
export LABRASTRO_RELEASE_MODE=candidate
mkdir -p dist
node scripts/check-release.mjs --require-tag > dist/candidate.json
node scripts/check-release.mjs --require-tag --format env > dist/candidate.env
# Import only after the command succeeded; these values are validated tokens.
set -a
. dist/candidate.env
set +a
```

Shell scripts must use `set -e` (or explicitly check exit status), and callers in
other languages must fail on a nonzero subprocess result. JSON exports
`repository`, `tag`, `version`, `commit`, `date`, `source_date_epoch`,
`tag_exists`, `tag_object`, `mode`, `artifact_dir`. `tag_object` is the exact Git
tag ref object ID (the annotated tag object, or commit for a lightweight tag),
and is `null` for an untagged proposal. Env output exports the three inputs plus
`LABRASTRO_RELEASE_MODE`, `VERSION`,
`COMMIT`, `DATE`, `NEXT_PUBLIC_APP_VERSION`, `SOURCE_DATE_EPOCH`, and
`LABRASTRO_ARTIFACT_DIR`. `DATE`/epoch use source commit time; record actual build
time and tool versions separately. Flags that disagree with candidate env fail.
Optional `--version` checks the actual version selected by a builder.
`--mode` / `LABRASTRO_RELEASE_MODE` accepts only `candidate` (default) or
`rebuild`; conflicting flag and environment values fail.

### Historical verification with an acceptance record

While a tagged candidate still satisfies the global sequence, preserve the
successful `candidate.json` from `--require-tag --mode candidate` as
`.github/release-history/<tag>.json` in a separate reviewed commit on fork
`main`, before advancing the candidate sequence. The acceptance record reuses
the preflight JSON. It must contain the exact `repository`,
`tag`, `version`, `commit`, `tag_object`, `tag_exists: true` and
`mode: "candidate"`. Keep the archived successful check with the review evidence;
reviewers must verify acceptance before approving this record. A proposal's
output or another rebuild's output cannot authorize historical verification.
Do not infer or backfill acceptance just from an existing tag or its dates.

The checker reads this fixed path from `refs/remotes/origin/main`, not HEAD,
a local file or an arbitrary caller-supplied record. Authentic, freshly fetched
fork refs and review of main-branch changes are the trust boundary, as for source
approval. Missing/malformed records, changed identity or a replaced annotated
tag object fail closed. The preflight reads acceptance records without writing
them. OL-83/84 own preserving and submitting successful candidate evidence during
handoff. An acceptance record establishes previously accepted identity; the
product build, artifact delivery and operations gates below still apply.

On the clean historical source checkout, set the same explicit repository,
reviewed tag and SHA inputs, fetch fork main/tags as above, then run:

```bash
set -eu
export LABRASTRO_RELEASE_MODE=rebuild
mkdir -p dist
node scripts/check-release.mjs --require-tag > dist/rebuild.json
node scripts/check-release.mjs --require-tag --format env > dist/rebuild.env
```

This example requires the historical source to contain this guarded entry.
For older source, invoke the reviewed current checker by absolute path from a
separate tool checkout, keeping the working directory at the historical SHA.
Build consumers must use the reviewed guard, not an older packaging entry that
lacks it. The same `rebuild` environment is read by GoReleaser's before-hook;
tag-push workflow validation is explicitly pinned to `candidate` mode. A later
version may coexist with an approved historical rebuild, while an unrecorded
retroactive tag remains rejected in both modes. All other source, repository,
version, clean-tree and tag-identity checks still apply to rebuilds (the
clean-tree check carries the same single `apps/web/next-env.d.ts` exemption).

| Existing entry | Required candidate inputs / output | Integration owner |
| --- | --- | --- |
| GoReleaser, repo root | Export the three inputs; `goreleaser release --clean --skip=publish`. The before-hook requires the tag and checks GoReleaser's selected tag/version against them. CLI archives land in `dist/goreleaser/`. No Homebrew or Release write. Snapshot versions fail this candidate entry; use normal source builds for dev. | OL-79 guard; OL-83 collection |
| `make build` / direct Go build | Run preflight first, then `make build VERSION="$VERSION" COMMIT="$COMMIT" DATE="$DATE"`. `GOOS` and `GOARCH` select the binary target; `CGO_ENABLED=0` for distributed CLI. All distributed Go binaries retain full source SHA and Go build metadata. | OL-82 |
| Web standalone | Preflight, then `node scripts/build-candidate-web.mjs`. It runs `STANDALONE=true NEXT_PUBLIC_APP_VERSION="$VERSION" NEXT_ASSET_PREFIX=… pnpm --filter @multica/web build` itself (asset prefix below), refuses output it cannot prove belongs to this version or that baked another asset prefix, and packs standalone output, `.next/static`, public assets, LICENSE/NOTICE and `web-build.json` evidence into `labrastro-web-<version>-linux-amd64-node-standalone.tar.gz` under `C/assets/` plus the inactive `C/downloads/releases/<tag>/`. | OL-81 |
| Desktop `apps/desktop/scripts/package.mjs` | Preflight runs before cleanup/build inside `package.mjs` whenever the three release inputs are set; the preflight version goes to `extraMetadata.version` and the same version/full SHA/date reach `bundle-cli.mjs` as `VERSION`/`COMMIT`/`DATE`. Candidate packaging is always local: `--publish never` is pinned and any other publish mode fails. Invoke through `pnpm -C apps/desktop package -- --linux AppImage --win --x64 --arm64`. Generic internal feed stays configured. Afterwards `node apps/desktop/scripts/stage-candidate.mjs` verifies each target (app version/notices, bundled CLI platform/arch/version, installer hashes, channel pact) and writes the version directory, proposed feeds and inventory below. | OL-81 |
| Local `Dockerfile` / `Dockerfile.web` | Preflight on host source, backend args `VERSION`, `COMMIT`, `DATE`; Web args `NEXT_PUBLIC_APP_VERSION` and `NEXT_ASSET_PREFIX` (asset prefix below). Local image names `labrastro-backend:$LABRASTRO_RELEASE_TAG` and `labrastro-web:$LABRASTRO_RELEASE_TAG`; record full revision/version OCI labels and local Image IDs. Use local build/load, never push. `scripts/local-images.mjs --from-archives backend,web` packages the same tags from the candidate component archives after SHA-256 verification against their builder evidence, without recompiling (web archive is linux/amd64 only; other architectures build web from source). | OL-82 |

The table is the interface for successor work. Web and Desktop candidate
entries are implemented as `scripts/build-candidate-web.mjs`,
`apps/desktop/scripts/package.mjs` candidate mode and
`apps/desktop/scripts/stage-candidate.mjs`. Backend archives now use
`make candidate-backend`; local application images use `make candidate-images`.
Both invoke the common tagged preflight and verify produced bytes; see
[local build instructions](../docs/local-builds.md). Plain development commands
are not verified candidates. `scripts/candidate.py assemble` now consumes all
component outputs in the Actions graph below.
Do not turn a missing bundled CLI, missing toolchain or skipped build into success.

Web/Desktop write `web-inventory.json` / `desktop-inventory.json`; backend
writes `backend-build.json` with its `artifacts[]` array (there is no
`backend-inventory.json`). The aggregation pipeline merges them into
`C/assets/manifest.json`. Desktop staging also emits
`C/assets/desktop-verification.json`, `C/activation/latest.json` and
`C/activation/desktop/*.yml`; Web emits `C/assets/web-build.json`. All of
these are inactive proposals — never live pointer writes.

### Static asset prefix

Production serves `/_next/static` from the CDN origin `https://static.outlune.com`
(`PRODUCTION_ASSET_PREFIX` in `scripts/check-release.mjs`). Every candidate entry
resolves `NEXT_ASSET_PREFIX` through that module: unset means the production
origin; an explicit value must be exactly an `https://` origin. An empty,
slash-only or non-https value is rejected before anything builds — it would
silently fall back to same-origin assets. The `prepare` job fails on such a
dispatch input first.

The baked prefix is asserted, not assumed: Next's own serialized build config
(`required-server-files.json`) must carry exactly the resolved prefix, in the
standalone builder, in `Dockerfile.web` (same `RUN` as the build; `""` is
expected only for `make selfhost`, which keeps development assets same-origin),
in `local-images.mjs` for both image build paths, and in `candidate.py` against
`web-build.json`'s `asset_prefix` during assembly. A web build that fell back to
`""` fails each of them.

After deployment, verify what the browser is actually served:

```bash
node scripts/verify-web-asset-prefix.mjs --require-cf-hit
```

It requires HTTP 200 from `https://multica.outlune.com/login` (override with
`--url`) and follows no redirect. A reference is the complete value enclosing
`/_next/static/` in one of Next's output shapes — an HTML attribute value, a
JSON string of the RSC payload or a `Link` header target — and must start with
the prefix (one that only contains the prefix inside another URL is that other
URL's reference); an occurrence anywhere else, an unclosed value or one with
whitespace inside fails the check. The first referenced asset, query included,
must then return 200 twice (the second response `cf-cache-status: HIT` with
`--require-cf-hit`).

## Artifact directory and inventory

Use `dist/candidate/<tag>/` as the isolated handoff root (`C` below). Build tools
keep their current scratch directories. Collect and verify their finished files
before another Desktop package invocation cleans `apps/desktop/dist`.

```text
C/assets/manifest.json               # flat draft assets and their inventory
C/assets/checksums.txt               # SHA-256 of every other flat asset
C/assets/cli-checksums.txt           # CLI archives only, mapped below
C/assets/release-validation.json     # actual build/test results and omissions
C/assets/<archive, installer, blockmap, channel YAML, evidence files>
C/downloads/cli/<tag>/...             # inactive version directories
C/downloads/desktop/<tag>/...
C/downloads/releases/<tag>/...
C/activation/latest.json             # proposed pointer, never a live write
C/activation/desktop/*.yml            # proposed root feeds with <tag>/ URLs
```

Preserve the OL-31 r2 `manifest.json` / `assemble-downloads.py` semantics:
`artifacts[].name` locates a flat draft asset, `download_path` locates it beneath
`C/downloads`. The r2 assembler needs no new framework; adapt only its input/output
parameters and verification where needed. Do not reuse its fixed old SHA/tag or
claims of validation. r3 operations scripts remain operational handoff material,
not proof of a newly built candidate.

| Kind | Required platforms / architecture | Flat filename | Download path |
| --- | --- | --- | --- |
| CLI | `darwin`, `linux`, `windows` × `amd64`, `arm64` | `multica-cli-<version>-<os>-<arch>.tar.gz` (`.zip` on Windows); keep legacy `multica_<os>_<arch>.<ext>` alongside | `cli/<tag>/<name>` |
| Backend | `linux` × `amd64`, `arm64` | `labrastro-backend-<version>-linux-<arch>.tar.gz` | `releases/<tag>/<name>` |
| Web | `linux/amd64` | `labrastro-web-<version>-linux-amd64-node-standalone.tar.gz` | `releases/<tag>/<name>` |
| Desktop | `linux`, `windows` × `x64`, `arm64` in electron-builder | `labrastro-desktop-<version>-linux-{x86_64,arm64}.AppImage`; `labrastro-desktop-<version>-windows-{x64,arm64}.exe`; generated blockmaps and YAML | `desktop/<tag>/<name>` |
| Feed handoff | all built Desktop targets + CLI pointer | `labrastro-feed-metadata-<version>.tar.gz`, containing `activation/` | `releases/<tag>/<name>` |

Manifest platform/arch use Go spelling (`darwin/linux/windows`, `amd64/arm64`).
`x64` and Linux AppImage `x86_64` both map to `amd64`; builder platform `mac`
maps to `darwin`, `win` to `windows`. Preserve electron-builder's emitted names
and verify them against its metadata; do not rename archives independently of
feed references. The existing Mac path is optional in this first matrix:
`labrastro-desktop-<version>-mac-{x64,arm64}.{dmg,zip}`, plus generated blockmaps
and Mac feeds. Signing/notarization and native installation status must be
recorded separately; Linux/Windows packaging is not Mac validation.

CLI archives retain the executable name `multica` / `multica.exe` at archive
root, LICENSE and NOTICE; GoReleaser also includes README. Both CLI naming schemes
must describe the same target/version. Backend archives contain `server`,
`multica`, `migrate`, existing required backfill tools, complete `migrations/`,
LICENSE and NOTICE. Web/Desktop must preserve Labrastro branding and notices.
The backend and web archives and images also carry the unmodified `ee/LICENSE`
(web: `packages/ee/LICENSE`) that the EE redistribution terms require.

Keep existing manifest identity fields `tag`, `version`, `commit`, `prepared_at`,
`release_state: "draft"`, `release_url` (fork only), `internal_upload_complete`,
`production_inventory_complete`, `deployment_performed`, `images` and `artifacts`.
Do not set operational completion flags from a successful build. Retain image
`build_method: "local_from_source"` or `"local_from_archives"` (archive
packaging additionally records the consumed archive name and SHA-256, which
assembly cross-checks against the candidate's own archive inventory, and
requires — both directions — that only archive packaging carries an archive
anchor),
`registry_required: false`, explicit status and actual local Image IDs when
available; do not require a registry digest.
Add `repository: "AstralSolipsism/multica"` and identify each artifact's
`component`, `os`, `arch` (omit os/arch for shared metadata). Each artifact has:

```text
name          = multica-cli-<version>-linux-amd64.tar.gz
path          = assets/<name>                 (relative to C)
download_path = cli/<tag>/<name>              (relative to C/downloads)
bytes         = actual positive file length
sha256        = actual 64 lowercase hex digits
component     = cli
os            = linux
arch          = amd64
```

Paths must be relative, normalized and unique, with no traversal, symlinks or
absolute URLs; flat names must be unique. Record actual file sizes and hashes,
never placeholders. Inventory lists every deliverable except `manifest.json`
and the global `checksums.txt` to avoid self-hash cycles. Global checksums include
`manifest.json`, CLI checksums and all other flat files, using standard
`<sha256>  <basename>` lines; verify with `sha256sum -c checksums.txt`.
`cli-checksums.txt` lists both CLI archive naming schemes by basename and maps to
`cli/<tag>/checksums.txt`. Manifest and global checksums themselves map to
`releases/<tag>/`. Do not overwrite the CLI checksum list with global checksums.

`release-validation.json` records this identity, tool versions, actual start/end
times, required target matrix, per-target build and validation results, and
explicit failed/skipped/missing items. Keep native smoke, signature/notarization
and feed checks distinct. A complete candidate requires every mandatory target
and required file, no version/SHA/architecture mismatch and verified hashes/feed
references. No skipped or absent required job may be counted as success. OL-83
owns executable aggregation and missing-file/failure checks in `candidate.py`.

## Inactive feed contract and deployment boundary

Installed clients retain `https://multica.outlune.com/downloads` and its existing
redirect to `https://dl.outlune.com/downloads` (the `/downloads/` prefix matters).
Desktop's generic provider remains `/downloads/desktop`. No upstream release API
or GitHub latest endpoint selects an internal version.

`activation/latest.json` is `{"version":"vX.Y.Z-labrastro.N"}`. Versioned Desktop
YAML has normalized `version`, actual `files[].size`, base64 SHA-512 and matching
`path`/`files[].url`. The inactive version directory uses bare installer names;
proposed root feeds in `activation/desktop/` prefix both paths with `<tag>/`.
Verify every reference against bytes in the version directory, including
blockmaps, before upload and again over HTTP before activation.

| Desktop target | Labrastro/generated channel to preserve | Compatibility root feed |
| --- | --- | --- |
| Windows x64 | `labrastro.yml` | `latest.yml` |
| Windows arm64 | `latest-arm64.yml` (explicit runtime channel) | same |
| Linux x64 | `labrastro-linux.yml` | `latest-linux.yml` |
| Linux arm64 | `labrastro-linux-arm64.yml` | `latest-linux-arm64.yml` |
| macOS arm64, optional | `labrastro-mac.yml` | `latest-mac.yml` |
| macOS x64, optional | `latest-x64-mac.yml` (explicit runtime channel) | same |

Preserve any additional generated channel files and verify with the actual
installed electron-updater provider, as OL-31's `stage-desktop.cjs` does. Never
share a feed filename across incompatible architectures. Missing optional Mac
output must not replace the currently working Mac feed with an empty file.

Local validation/build, fork Draft Release handoff, immutable internal version
upload, production deployment, and live feed activation are separate actions.
The draft writer explicitly uses `--repo AstralSolipsism/multica`, the
reviewed full target SHA and `--draft`; it must not publish the draft or select
it as latest. Validate the complete asset set before advertising readiness.
Writing `C/activation/` or attaching its archive authorizes no live pointer change.

Application images are built locally from that same reviewed source; do not
publish to GHCR or pull upstream application images. The operations specialist
owns real access, inventory, local Image ID and version checks, the existing
custom Compose and CLI seed verification (including the OL-31 heavy-image stale
CLI cache failure). Master schedules service changes, migrations, client
upgrades and atomic active-feed switches separately. A repository Compose
example must not replace the production configuration. Keep previous versions
and deployment evidence; failure recovery must not silently combine artifacts
from different builds or reconnect old application code to a new schema.

## Candidate workflow: enable, dispatch, inspect

After OL-83 is reviewed, merged and accepted, OL-84 must choose the reviewed
full SHA and new version, create its immutable tag under the separate tagging
authorization, and configure these fork settings before dispatch:

1. `fork-candidate` environment: require the designated human reviewer and
   restrict deployment branches to `main`. GitHub environment approval is the
   last step before draft writing; reviewers can download the already-assembled
   artifact and inspect validation at that point.
2. Set repository variable `LABRASTRO_CANDIDATE_ENABLED=true` and enable
   `release.yml`. This PR changes neither setting. Blank/false is a hard failure
   on dispatch. A disabled workflow cannot receive dispatches.
3. Ensure hosted Linux amd64, Linux arm64 (`ubuntu-24.04-arm`) and Windows x64
   runners are available, with outbound access to the locked dependencies,
   Go vulnerability database, Electron build tools and Docker base images.
   Lack of a required runner is not permission to omit that matrix row.

With the authorized tag already on the fork:

```bash
gh workflow run release.yml --repo AstralSolipsism/multica --ref main \
  -f tag="$reviewed_tag" -f source_sha="$reviewed_sha"
```

The workflow does not run candidate packaging on tag push, select a version,
create/move tags, activate feeds or upload internally. There is no historical
rebuild dispatch mode. Historical local verification still uses the separately
reviewed history record and component `--mode rebuild` contract above.

`next_asset_prefix` defaults to `https://static.outlune.com`; leave it unset for
production. Passing it explicitly requires an `https://` origin (see
[static asset prefix](#static-asset-prefix)), and empty is rejected.

| Job | Required work and handoff |
| --- | --- |
| `verify`, `prepare` | Static guards/actionlint/GoReleaser check; fresh full fork checkout, exact tag/SHA/main preflight; resolve and validate the asset prefix; refuse any existing Release; preserve successful candidate preflight |
| `qa-go` | Isolated PostgreSQL/Redis, migrations, upstream CLI comparison, guarded race tests including Wiki CLI recovery, live `govulncheck`, Bash installer regressions |
| `qa-web` | Locked pnpm install; Web/Desktop/shared typechecks and tests without Turbo result reuse; packaging/feed, backend, image-contract and aggregate regressions |
| `cli` | GoReleaser `release --clean --skip=publish`, explicitly selected candidate tag; all six targets and both naming schemes |
| `backend` | Existing `make candidate-backend`, independent archive verification; QEMU required for cross-target version execution |
| `web` | Existing Linux x64 standalone builder and its build/inventory evidence |
| `desktop` | Linux and Windows build hosts each package x64 + arm64, stage both targets, seal the **full** target directories in tar plus host verification; Windows also runs PowerShell installer regressions |
| `images` | Both native Linux architectures package backend/Web images from the backend and web jobs' SHA-256-verified candidate archives (amd64: backend+web; arm64: backend from archive, web from source because the web archive is linux/amd64 only), verify actual container bytes — including a real in-image `sharp` native-module load for web (glibc bookworm-slim base matches the CI-built archive) — retain Image IDs and evidence only; no image export or registry push and no duplicate Go/Next.js compile |
| `assemble` | Runs even if a dependency failed/skipped; requires every job and receipt, verifies CLI/backend binaries, Web archive/client version and all Desktop staging inputs/feeds, merges manifest and download tree |
| `draft` | Protected environment; recheck candidate identity and transferred bytes/feeds; create a new incomplete draft, upload, download every remote asset and compare hashes, then mark notes complete |

`scripts/candidate.py start/seal` only record build times, tool versions and
file digests around these existing entries; Actions owns scheduling. All input
artifacts are named `candidate-<run_id>-<run_attempt>-<component>`. Receipts must
match that exact run, attempt, tag, version, full SHA and tag object. Download
keeps component directories separate; missing/extra directories, files, zero
lengths, symlinks in handoff paths, changed hashes and duplicate flat names fail.
Tar transport retains Desktop staging permissions and safe internal links.
Actions' own artifact digest warnings are supplemented with fatal byte checks.
See [artifact behavior](https://docs.github.com/en/actions/tutorials/store-and-share-data)
and [run/attempt context](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts).

The `complete-<run_id>-<run_attempt>` Actions artifact contains `candidate.tar`:
`<tag>/assets/`, `<tag>/downloads/` and `<tag>/activation/`. Extract it in a fresh
directory. `assets/manifest.json` inventories every flat deliverable except
itself/global checksums; every download copy is checked. Local images remain on
disposable runners; the manifest records their measured IDs, and operations
must rebuild and reverify images from the same source on the deployment host.

`release-validation.json.complete=true` establishes mandatory build, byte and
feed completeness. It separately records host/QEMU execution, native install
and GUI, signing/notarization, running Windows exe replacement, upload and
deployment omissions. It does not establish installation or production
readiness. The fork draft is a complete handoff only when `draft` succeeded,
its final notes identify this run/attempt, and its exact remote assets match
the checksums. A partial draft or green subset of jobs is insufficient.

Keep `candidate-preflight.json` from the successful candidate together with
its workflow and validation evidence. Any later `.github/release-history/<tag>.json`
must derive from that real preflight and pass independent review into fork
main. Never commit test receipts or infer acceptance merely from tag existence.

### CLI and daemon compatibility

- CI and `qa-go` run `bash scripts/check-cli-compat.sh` against the commit in
  `scripts/upstream-sync/ledger.json`. The Go suite checks the engineering
  examples against Cobra. To replay the Wiki write, lost response, receipt,
  replay and concurrent edit tests, set `DATABASE_URL` to a disposable migrated
  database and `LABRASTRO_TEST_CLI` to the absolute candidate binary path.
  Run `go test -count=1 -run TestWikiSettingsCLI -v ./internal/handler` from
  `server/`. Check that all three scenarios ran.
- Assembly probes Wiki, review and release-check flags on both unpacked Linux
  binaries using help only. Other targets receive binary metadata checks.
- Before changing either the service or a Runtime, compare the incoming
  built-in references with the CLI actually used by each managed profile.
  Check `multica version --output json`, the running daemon revision, the
  download checksum and the command help. On an unknown flag, stop affected
  writes and upgrade CLI and daemon together. Preserve message IDs, epochs,
  vacancy conditions and review versions. Never fall back to an audited check
  for a preview. After restart confirm the process version and heartbeat,
  then verify the authorized read path and its JSON in a fresh task.
  Keep unverified and unmanaged profiles separate.

## Failure recovery

- **Before draft creation:** inspect the failed job, correct its environment
  or submit a source fix for review. For unchanged source use **Re-run all jobs**
  (or a new dispatch); all receipts are regenerated. Re-run failed jobs alone
  deliberately cannot reuse successful artifacts from an older attempt.
- **During/after upload:** the draft is left with `INCOMPLETE` notes until all
  remote bytes are verified. Any existing Release blocks another upload,
  including incomplete drafts. No automatic delete, `--clobber`, append/resume
  or cleanup of tags occurs. Inspect the fork draft and exact failed run first;
  only after explicit cleanup authorization remove that incomplete draft
  **without deleting the tag**, then rerun all jobs from a fresh checkout.
- **Already complete candidate:** retain it. Do not overwrite it to retry an
  installation or operational step. A code change needs a newly reviewed SHA
  and next authorized version/tag. Stop on a tag conflict or moved tag object.
- **Cancelled, skipped or absent required jobs/files:** assembly fails and no
  complete artifact is produced. Inspect Actions job logs/receipts; absence of
  `release-validation.json` is failure evidence, not an implicit pass. Failed
  runs never write a history acceptance record.

The writer uses [GitHub CLI's `--verify-tag`, `--draft` and `--latest=false`](https://cli.github.com/manual/gh_release_create).
GitHub draft uploads are not transactional; the explicit incomplete notes,
remote download/hash verification and refusal to resume prevent a partial
upload from being advertised as ready.
