#!/usr/bin/env node
// Shared, read-only candidate preflight. Build integration lives with each
// component; this script never fetches, tags, builds, uploads or activates.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isCliEntrypoint, normalizeGitVersion } from "../apps/desktop/scripts/package.mjs";

export { isCliEntrypoint };
export const RELEASE_REPOSITORY = "AstralSolipsism/multica";
// CDN origin every candidate web build bakes in for /_next/static. An unset
// NEXT_ASSET_PREFIX builds same-origin assets, so candidate entries resolve
// it through resolveCandidateAssetPrefix and assert the built output carries it.
export const PRODUCTION_ASSET_PREFIX = "https://static.outlune.com";
const TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-labrastro\.([1-9]\d*)$/;

// Shared release-script primitives. Every candidate script already imports
// this module, so they live here rather than in a new cross-directory file.
export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function writeFileAtomic(path, content) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

/** `parseArgs` with the release scripts' shared invocation shape. */
export function parseCli(options, { allowPositionals = false } = {}) {
  return parseArgs({ options, allowPositionals });
}

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

/** Mirrors the web app's build-time plug: trim, then drop trailing slashes. */
export function normalizeAssetPrefix(raw) {
  let prefix = raw.trim();
  while (prefix.endsWith("/")) prefix = prefix.slice(0, -1);
  return prefix;
}

/**
 * The assetPrefix a candidate web build must carry. Unset means the
 * production CDN origin; an explicit value must be exactly an https origin.
 * An empty, slash-only or non-https value would silently fall back to
 * same-origin assets, so it is rejected instead of passed through.
 */
export function resolveCandidateAssetPrefix(env = process.env) {
  if (env.NEXT_ASSET_PREFIX === undefined) return PRODUCTION_ASSET_PREFIX;
  const prefix = normalizeAssetPrefix(env.NEXT_ASSET_PREFIX);
  let url = null;
  try { url = new URL(prefix); } catch { /* reported below with the other non-origins */ }
  requireThat(url?.protocol === "https:" && url.origin === prefix,
    `NEXT_ASSET_PREFIX must be an https:// origin such as ${PRODUCTION_ASSET_PREFIX}, or unset (got ${JSON.stringify(env.NEXT_ASSET_PREFIX)})`);
  return prefix;
}

function tagParts(tag) {
  const match = TAG_PATTERN.exec(tag);
  return match && match[0] === tag ? match.slice(1).map(BigInt) : null;
}

const NEXT_ENV_DTS = "apps/web/next-env.d.ts";

/**
 * The only tracked path a Next.js build itself rewrites: `next dev` writes
 * `.next/dev/types/...` imports into next-env.d.ts while `next build` writes
 * `.next/types/...`, so whichever variant is committed, the other mode's run
 * leaves the worktree dirty (OL-1102). Every other dirty path still fails
 * the clean-tree check; this one generated file is exempt in BOTH variants.
 */
function isGeneratedNextEnvPath(relativePath) {
  return relativePath === NEXT_ENV_DTS;
}

function cleanTreePaths(cwd) {
  // --porcelain -z: NUL-separated entries. Rename/copy entries carry TWO
  // NUL-separated paths (new then old); both belong to the entry, so both
  // land in the dirty list and an entry passes only if every path is exempt.
  const out = execFileSync(
    "git", ["status", "--porcelain", "-z", "--untracked-files=all"],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const paths = [];
  const entries = out.split("\0").filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    paths.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") paths.push(entries[++i]);
  }
  return paths;
}

export function checkRelease({ repository, tag, sha, version, requireTag = false, mode = "candidate" }, cwd = process.cwd(), env = process.env) {
  requireThat(repository === RELEASE_REPOSITORY, `repository must be ${RELEASE_REPOSITORY}`);
  requireThat(!env.GITHUB_REPOSITORY || env.GITHUB_REPOSITORY === repository, "GitHub repository does not match candidate repository");
  requireThat(["candidate", "rebuild"].includes(mode), "mode must be candidate or rebuild");
  requireThat(mode !== "rebuild" || requireTag, "rebuild mode requires --require-tag");
  for (const [key, value] of Object.entries({ REPOSITORY: repository, TAG: tag, SHA: sha, MODE: mode })) {
    const expected = env[`LABRASTRO_RELEASE_${key}`];
    requireThat(!expected || expected === value, `${key} disagrees with the explicit candidate input`);
  }
  const parts = tagParts(tag);
  requireThat(parts && parts.slice(0, 3).some(n => n > 0n), "tag must be vX.Y.Z-labrastro.N with a non-placeholder base and positive N (no leading zeros)");
  requireThat(sha?.length === 40 && /^[0-9a-f]{40}$/.test(sha), "sha must be the reviewed full 40-character commit SHA");
  const normalized = normalizeGitVersion(tag);
  requireThat(version === undefined || version === normalized, "build version does not match the candidate tag (snapshots are not candidates)");

  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const allowedRemotes = [
    `https://github.com/${repository}`, `https://github.com/${repository}.git`,
    `git@github.com:${repository}.git`, `ssh://git@github.com/${repository}.git`,
  ];
  for (const direction of [[], ["--push"]]) {
    const urls = git("remote", "get-url", ...direction, "--all", "origin").split("\n");
    requireThat(urls.every(url => allowedRemotes.includes(url)), "origin must point only to the target fork (fetch and push)");
  }
  requireThat(git("rev-parse", "--is-shallow-repository") === "false", "candidate needs full fork history and tags");
  requireThat(git("rev-parse", "HEAD") === sha, "HEAD is not the reviewed candidate SHA");
  const dirty = cleanTreePaths(cwd).filter(path => !isGeneratedNextEnvPath(path));
  requireThat(dirty.length === 0, `candidate worktree is dirty (including untracked files): ${dirty.join(", ")}`);
  try {
    git("merge-base", "--is-ancestor", sha, "refs/remotes/origin/main");
  } catch {
    throw new Error("candidate SHA must be contained in the fetched fork main");
  }
  const base = parts.slice(0, 3).join(".");
  const webPackage = JSON.parse(git("show", "HEAD:apps/web/package.json"));
  requireThat(webPackage.version === base, "tag base must match apps/web/package.json version");

  const tags = git("tag", "--list", "v*-labrastro.*").split("\n").filter(t => tagParts(t));
  const tagExists = tags.includes(tag);
  if (tagExists) {
    requireThat(git("rev-parse", `refs/tags/${tag}^{commit}`) === sha, "existing candidate tag points to another commit; never move it");
  } else {
    requireThat(!requireTag, "candidate tag is not present; tag creation is a separate authorized step");
  }
  const aliases = git("tag", "--points-at", "HEAD").split("\n").filter(t => tagParts(t) && t !== tag);
  requireThat(aliases.length === 0, "candidate SHA already has another Labrastro tag");

  const identity = {
    repository, tag, version: normalized, commit: sha, tag_exists: tagExists,
    tag_object: tagExists ? git("rev-parse", `refs/tags/${tag}`) : null,
  };
  if (mode === "rebuild") {
    // Only a separately reviewed acceptance record on fetched fork main can
    // authorize historical verification. Local files and tag dates are not proof.
    let record;
    try {
      record = JSON.parse(git("show", `refs/remotes/origin/main:.github/release-history/${tag}.json`));
    } catch {
      throw new Error("rebuild requires a valid history record on fetched fork main");
    }
    requireThat(Object.entries({ ...identity, mode: "candidate" }).every(([key, value]) => record?.[key] === value),
      "history record does not match the accepted candidate identity and tag object");
  } else {
    // A new tag cannot turn a rejected proposal into an accepted candidate.
    // Exclude only this tag, never other tags based on source ancestry or dates.
    let lastRevision = 0n;
    for (const existing of tags) {
      if (existing === tag) continue;
      const previous = tagParts(existing);
      const difference = parts.slice(0, 3).findIndex((n, i) => n !== previous[i]);
      requireThat(difference === -1 || parts[difference] > previous[difference], "candidate base cannot go backwards");
      if (difference === -1 && previous[3] > lastRevision) lastRevision = previous[3];
    }
    requireThat(parts[3] === lastRevision + 1n, "candidate revision must be the next N for this base (start at 1)");
  }

  const epoch = git("show", "-s", "--format=%ct", sha);
  return {
    ...identity, mode,
    date: new Date(Number(epoch) * 1000).toISOString().replace(".000Z", "Z"),
    source_date_epoch: epoch,
    artifact_dir: `dist/candidate/${tag}`,
  };
}

export function releaseEnvironment(metadata) {
  return {
    LABRASTRO_RELEASE_REPOSITORY: metadata.repository,
    LABRASTRO_RELEASE_TAG: metadata.tag,
    LABRASTRO_RELEASE_SHA: metadata.commit,
    LABRASTRO_RELEASE_MODE: metadata.mode,
    VERSION: metadata.version, COMMIT: metadata.commit, DATE: metadata.date,
    NEXT_PUBLIC_APP_VERSION: metadata.version,
    SOURCE_DATE_EPOCH: metadata.source_date_epoch,
    LABRASTRO_ARTIFACT_DIR: metadata.artifact_dir,
  };
}

if (isCliEntrypoint(import.meta.url)) {
  try {
    const { values } = parseCli({
      repository: { type: "string", default: process.env.LABRASTRO_RELEASE_REPOSITORY },
      tag: { type: "string", default: process.env.LABRASTRO_RELEASE_TAG },
      sha: { type: "string", default: process.env.LABRASTRO_RELEASE_SHA },
      mode: { type: "string", default: process.env.LABRASTRO_RELEASE_MODE ?? "candidate" },
      version: { type: "string" },
      "require-tag": { type: "boolean", default: false },
      format: { type: "string", default: "json" },
    });
    requireThat(["json", "env"].includes(values.format), "format must be json or env");
    const metadata = checkRelease({ ...values, requireTag: values["require-tag"] });
    console.log(values.format === "json" ? JSON.stringify(metadata, null, 2)
      : Object.entries(releaseEnvironment(metadata)).map(([key, value]) => `${key}=${value}`).join("\n"));
  } catch (error) {
    console.error(`[release] ${error.message}`);
    process.exitCode = 1;
  }
}
