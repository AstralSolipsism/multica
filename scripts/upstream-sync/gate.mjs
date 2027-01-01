#!/usr/bin/env node
// Ledger-driven machine review for an upstream sync. The ledger
// (scripts/upstream-sync/ledger.json) is the only place the rules live: which
// upstream files may carry fork plugs and how large their residual may be, the
// one migration the fork rewrites, the brand overlays, and the risk keywords.
//
//   detect  is this change an upstream sync that needs the full review?
//   check   run the review: upstream migrations 0-diff, thin-plug anchors and
//           residual line budgets, new upstream image assets, gofmt exceptions
//           against the upstream blobs, brand overlay keys upstream removed,
//           and capture_issue_wakeup / foreign-key / permission signals.
//
// Baselines are resolved at run time: the previous upstream baseline is
// `git merge-base` of the fork's base branch and the upstream ref, independent of
// the ledger's measurement tag. Rules that already have a gate are invoked, not
// copied: the rehearsal chains scripts/brand/sync.mjs, check-branding.mjs,
// check-gofmt.sh, check-migration-numbers.mjs and the wakeup-capture Go test.
//
// Usage:
//   node scripts/upstream-sync/gate.mjs detect [--base origin/main] [--head HEAD]
//           [--branch <name>] [--upstream-ref origin/upstream] [--event <name>]
//   node scripts/upstream-sync/gate.mjs check [--base origin/main] [--head HEAD]
//           [--upstream-ref origin/upstream] [--branch <name>] [--json <file>] [--ledger <file>]
//
// Exit codes: 0 nothing to review or no error, 1 review errors, 2 could not run.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { migrationNumber } from "../check-migration-numbers.mjs";
import {
  blobs, branchChangedPaths, changedPaths, commitCount, commitSha, extension, fileStem, filesAt, git,
  isAncestor, lines, mergeBase, numstat, objectSha, prefetch, releaseTags, treeBlobs,
} from "./git.mjs";
import ledger from "./ledger.json" with { type: "json" };

const MIGRATIONS = "server/migrations";
const SEVERITIES = ["info", "hint", "risk", "error"];
const finding = (severity, code, path, message) => ({ severity, code, path, message });
const under = (rule, path) => rule.endsWith("/") ? path.startsWith(rule) : rule === path;

/** Whitespace-insensitive form for anchor and keyword matching. */
function squeeze(text) {
  let out = "";
  let blank = false;
  for (const ch of text) {
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      blank = out.length > 0;
      continue;
    }
    if (blank) out += " ";
    out += ch;
    blank = false;
  }
  return out;
}

function finish(id, title, findings) {
  const status = SEVERITIES.findLast((severity) => findings.some((entry) => entry.severity === severity)) ?? "info";
  return { id, title, status, findings };
}

function migrationStem(path) {
  const name = path.slice(MIGRATIONS.length + 1);
  return name.endsWith(".up.sql") ? name.slice(0, -".up.sql".length) : name.slice(0, -".down.sql".length);
}

/**
 * Whether SQL `body` (squeezed, lower case, comments removed) defines
 * `CREATE [OR REPLACE] FUNCTION [public.]<name> (`: the rule of the Go
 * inventory (TestLabrastroWakeupCaptureMigrationInventory), token by token, so
 * whitespace between the function name and the parenthesis never hides it.
 */
function definesFunction(body, name) {
  const tokens = body.split(" ").filter(Boolean);
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (tokens[i] !== "create") continue;
    let j = i + 1;
    if (tokens[j] === "or" && tokens[j + 1] === "replace") j += 2;
    if (tokens[j] !== "function") continue;
    let target = tokens[j + 1];
    if (target.startsWith("public.")) target = target.slice("public.".length);
    if (!target.startsWith(name)) continue;
    const rest = target.slice(name.length);
    if (rest.startsWith("(") || (rest === "" && tokens[j + 2]?.startsWith("("))) return true;
  }
  return false;
}

/**
 * Upstream migrations must arrive byte-identical. The only exceptions are the
 * migrations the fork deliberately keeps its own version of, file by file:
 * every file the fork had before the sync (`base`) must still be there,
 * byte for byte, whatever upstream did to it; a file that is gone, adopted
 * from upstream or rewritten is an error, and so is a listed file the fork
 * never had a version of.
 */
function migrations({ cwd, head, base, upstreamRef, delta, ledger: rules }) {
  const findings = [];
  const upstream = new Map(treeBlobs(upstreamRef, cwd, [`${MIGRATIONS}/`]).map((entry) => [entry.path, entry.oid]));
  const fork = new Map(treeBlobs(head, cwd, [`${MIGRATIONS}/`]).map((entry) => [entry.path, entry.oid]));
  const exceptionFiles = new Set(rules.migrationExceptions.flatMap((stem) => ["up", "down"].map((direction) => `${MIGRATIONS}/${stem}.${direction}.sql`)));
  for (const [path, oid] of upstream) {
    const stem = migrationStem(path);
    if ((migrationNumber(stem) ?? 0) >= rules.forkMigrationRange) {
      findings.push(finding("error", "upstream-migration-in-fork-range", path,
        `number ${migrationNumber(stem)} is inside the fork's ${rules.forkMigrationRange}+ range; renumber the fork migrations that collide`));
    }
    const ours = fork.get(path);
    if (ours === undefined) {
      findings.push(finding("error", "upstream-migration-removed", path, "exists upstream but not in the fork; upstream migrations are never deleted"));
    } else if (ours !== oid && !exceptionFiles.has(path)) {
      findings.push(finding("error", "upstream-migration-rewritten", path,
        "differs from upstream; a migration already recorded on installed databases stays byte-identical unless it is listed in migrationExceptions"));
    }
  }
  const controlled = new Map(treeBlobs(base, cwd, [...exceptionFiles]).map((entry) => [entry.path, entry.oid]));
  for (const path of exceptionFiles) {
    const file = path.slice(MIGRATIONS.length + 1);
    const before = controlled.get(path);
    if (before === undefined) {
      // The fork had no version of this file before the sync, so there is none to keep.
      if (fork.has(path) && !upstream.has(path)) {
        findings.push(finding("error", "migration-exception-unknown-upstream", path, "is listed in migrationExceptions but upstream has no such file"));
      } else if (upstream.has(path)) {
        findings.push(finding("error", "migration-exception-without-fork-version", path,
          `the fork had no version of ${file} before the sync; drop it from migrationExceptions, or restore the fork version before syncing`));
      }
      continue;
    }
    const ours = fork.get(path);
    const theirs = upstream.get(path);
    if (ours === undefined) {
      findings.push(finding("error", "migration-exception-removed", path,
        `the fork's ${file} is gone after the sync; restore it from ${base.slice(0, 12)}, whatever upstream did to it`));
    } else if (ours !== before) {
      findings.push(finding("error", ours === theirs ? "migration-exception-adopted" : "migration-exception-rewritten", path,
        ours === theirs
          ? `now carries upstream's ${file}; the fork keeps its own (restore it from ${base.slice(0, 12)})`
          : `differs from the fork version before the sync (${base.slice(0, 12)}); restore it, or change it in a PR of its own`));
    }
    if (theirs !== undefined && delta.changed.has(path)) {
      findings.push(finding("risk", "migration-exception-upstream-changed", path,
        "upstream changed a file of the migration the fork keeps an exception for; re-apply the fork version deliberately"));
    }
  }
  return finish("migrations", "Upstream migrations stay byte-identical", findings);
}

/** Incoming migration SQL is scanned for the signals the ledger names. */
function incomingMigrations({ cwd, upstreamRef, delta, ledger: rules }) {
  const findings = [];
  const paths = delta.files
    .filter(({ status, path }) => status !== "D" && path.startsWith(`${MIGRATIONS}/`) && path.endsWith(".up.sql"))
    .map(({ path }) => path);
  for (const [path, bytes] of filesAt(upstreamRef, paths, cwd)) {
    // Comment lines describe intent; only statements count as a signal.
    const body = squeeze(bytes.toString("utf8").split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n")).toLowerCase();
    if (definesFunction(body, rules.wakeupCapture.function.toLowerCase())) {
      findings.push(finding("risk", "wakeup-capture-redefined-upstream", path,
        `redefines ${rules.wakeupCapture.function}; add a fork migration after every 9xxx one that re-applies the newest upstream definition verbatim, then update the wakeup-capture inventory`));
    }
    for (const [signal, keywords] of Object.entries(rules.riskSignals)) {
      if (keywords.some((keyword) => ` ${body} `.includes(` ${squeeze(keyword).toLowerCase()} `))) {
        findings.push(finding("risk", `migration-${signal}`, path, `incoming migration carries a ${signal} statement; review it against the fork's schema rules`));
      }
    }
  }
  return finish("incoming-migrations", "Incoming migration risk signals", findings);
}

/** Each ledger host keeps its anchors and stays within its residual line budget. */
function thinPlugs({ cwd, head, upstreamRef, delta, conflicts, ledger: rules }) {
  const findings = [];
  const plugs = rules.thinPlugs;
  const paths = plugs.map((plug) => plug.path);
  const contents = filesAt(head, paths, cwd);
  const stats = numstat(upstreamRef, head, paths, cwd);
  for (const plug of plugs) {
    const { path } = plug;
    if (plug.risk && delta.changed.has(path)) {
      findings.push(finding("risk", "boundary-changed-upstream", path, `upstream changed a ${plug.risk} boundary the fork plugs into`));
    }
    if (conflicts.includes(path)) {
      findings.push(finding("info", "plug-conflicted", path, "residual is measured again once the conflict is resolved"));
      continue;
    }
    const bytes = contents.get(path);
    if (!bytes) {
      findings.push(finding("error", "plug-file-missing", path, "is not in the reviewed tree"));
      continue;
    }
    const text = squeeze(bytes.toString("utf8"));
    for (const anchor of plug.anchors) {
      if (!text.includes(squeeze(anchor))) findings.push(finding("error", "plug-anchor-missing", path, `anchor not found: ${anchor}`));
    }
    for (const retired of plug.absent ?? []) {
      if (text.includes(squeeze(retired))) findings.push(finding("error", "plug-retired-symbol-restored", path, `retired symbol is back: ${retired}`));
    }
    const residual = stats.get(path);
    if (!residual) {
      findings.push(finding("hint", "plug-host-identical", path, "now matches upstream; drop the ledger entry, or restore the plug if it was lost"));
      continue;
    }
    if (residual.added > plug.maxAdded || residual.removed > plug.maxRemoved) {
      findings.push(finding("error", "plug-budget-exceeded", path,
        `residual +${residual.added}/-${residual.removed} exceeds the budget +${plug.maxAdded}/-${plug.maxRemoved}; move the growth into the fork-owned file or re-review the ledger entry in this PR`));
    }
    if (delta.changed.has(path)) {
      findings.push(finding("info", "plug-host-changed-upstream", path, `upstream changed this host; fork residual is +${residual.added}/-${residual.removed}`));
    }
  }
  return finish("thin-plugs", "Thin-plug anchors and residual line budgets", findings);
}

/** New or changed upstream images must be retained brand assets or reviewed as non-brand. */
function brandAssets({ cwd, head, delta, ledger: rules }) {
  const findings = [];
  const manifestPath = rules.brand.manifest;
  const manifest = filesAt(head, [manifestPath], cwd).get(manifestPath);
  if (!manifest) return finish("brand-assets", "New upstream image assets", [finding("error", "brand-manifest-missing", manifestPath, "is not in the reviewed tree")]);
  const suffixes = rules.brand.assetSuffixes;
  // A dynamic metadata image (Next.js `opengraph-image.tsx` and friends) draws
  // the product mark in code; it is a brand asset like any shipped picture.
  const isAsset = (path) => {
    const lower = path.toLowerCase();
    return suffixes.some((suffix) => lower.endsWith(suffix))
      || (rules.brand.metadataFiles.includes(fileStem(lower)) && rules.brand.metadataCode.includes(extension(lower)));
  };
  for (const { status, path } of delta.files) {
    if (!isAsset(path)) continue;
    const retained = Object.hasOwn(JSON.parse(manifest.toString("utf8")).assets, path);
    if (status === "D") {
      findings.push(finding(retained ? "error" : "hint", "brand-asset-removed-upstream", path,
        retained ? "upstream removed a retained brand asset; keep the fork copy deliberately" : "upstream removed this image; drop any stale disposition"));
      continue;
    }
    if (retained) {
      findings.push(finding("risk", "brand-asset-changed-upstream", path, "the brand merge driver keeps the fork copy; confirm with node scripts/brand/sync.mjs --check"));
      continue;
    }
    const disposition = Object.entries(rules.brand.nonBrandAssets).find(([key]) => under(key, path));
    findings.push(disposition
      ? finding("info", "brand-asset-reviewed", path, disposition[1])
      : finding("error", "brand-asset-unregistered", path,
        `${status === "A" ? "new" : "changed"} upstream image is neither in ${manifestPath} nor reviewed under brand.nonBrandAssets; brand it, or record why it carries no product mark`));
  }
  return finish("brand-assets", "New upstream image assets", findings);
}

/** gofmt exceptions must still name the unformatted upstream original, byte for byte. */
function gofmtExceptions({ cwd, head, upstreamRef, ledger: rules }) {
  const findings = [];
  const text = filesAt(head, [rules.gofmtExceptions], cwd).get(rules.gofmtExceptions);
  if (!text) return finish("gofmt-exceptions", "gofmt exceptions match the upstream blobs", [finding("error", "gofmt-exceptions-missing", rules.gofmtExceptions, "is not in the reviewed tree")]);
  for (const line of text.toString("utf8").split("\n")) {
    const entry = line.trim();
    if (!entry || entry.startsWith("#")) continue;
    const [blob, path] = entry.split(" ");
    const upstreamBlob = objectSha(`${upstreamRef}:${path}`, cwd);
    if (upstreamBlob === null) {
      findings.push(finding("hint", "gofmt-exception-stale", path, "upstream no longer has this file; drop the exception"));
    } else if (upstreamBlob !== blob) {
      findings.push(finding("error", "gofmt-exception-drifted", path,
        `upstream now has blob ${upstreamBlob.slice(0, 12)} but the exception records ${blob.slice(0, 12)}; take the new upstream blob ID, or drop the entry when upstream is formatted now`));
    } else if (objectSha(`${head}:${path}`, cwd) !== blob) {
      findings.push(finding("hint", "gofmt-exception-inert", path, "the fork edited this file, so the exception no longer applies; drop it"));
    }
  }
  return finish("gofmt-exceptions", "gofmt exceptions match the upstream blobs", findings);
}

function leafPaths(value, prefix = "") {
  if (value === null || typeof value !== "object") return [prefix];
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key));
}

/** Leaf key paths (`namespace.key.child`) of the source dictionaries upstream ships for `locale`. */
function dictionaryKeys(cwd, source, locale, ref) {
  const entries = treeBlobs(ref, cwd, [`${source}/${locale}/`]).filter((entry) => entry.path.endsWith(".json"));
  const contents = blobs(entries.map((entry) => entry.oid), cwd);
  const keys = new Set();
  for (const entry of entries) {
    const namespace = fileStem(entry.path);
    for (const key of leafPaths(JSON.parse(contents.get(entry.oid).toString("utf8")))) keys.add(`${namespace}.${key}`);
  }
  return keys;
}

/** Brand overrides whose upstream key disappeared in the delta are dead weight. */
function brandOverlays({ cwd, head, upstreamRef, upstreamBase, ledger: rules }) {
  const findings = [];
  for (const { overlay, source } of rules.brand.overlays) {
    const files = treeBlobs(head, cwd, [`${overlay}/`]);
    const contents = blobs(files.map((file) => file.oid), cwd);
    for (const file of files) {
      const before = dictionaryKeys(cwd, source, fileStem(file.path), upstreamBase);
      if (before.size === 0) continue;
      const after = dictionaryKeys(cwd, source, fileStem(file.path), upstreamRef);
      for (const key of leafPaths(JSON.parse(contents.get(file.oid).toString("utf8")))) {
        if (before.has(key) && !after.has(key)) {
          findings.push(finding("hint", "brand-overlay-key-removed-upstream", file.path, `${key} no longer exists upstream; drop the override`));
        }
      }
    }
  }
  return finish("brand-overlays", "Brand overrides still target live upstream keys", findings);
}

/**
 * The upstream tip a sync merged, when its history says: a parent of a merge
 * on the first-parent line of `base..head` that is outside `base` and shares
 * only upstream history with the fork (their merge base is an upstream
 * commit). A manual sync PR names the tip nowhere and the `upstream` branch
 * may not have moved yet; a merged feature branch or a pull-request merge
 * commit shares fork history and is not mistaken for one.
 */
export function mergedUpstream(base, head, upstreamRef, cwd) {
  for (const merge of lines(git(["rev-list", "--first-parent", "--merges", `${base}..${head}`], { cwd }))) {
    const [, ...parents] = git(["rev-list", "--parents", "-n", "1", merge], { cwd }).trim().split(" ");
    const tip = parents.find((parent) => !isAncestor(parent, base, cwd)
      && isAncestor(mergeBase(parent, base, cwd), upstreamRef, cwd));
    if (tip) return tip;
  }
  return null;
}

/**
 * The newest official release `head` contains beyond `floor`: a sync merged
 * by hand leaves the `upstream` branch behind, and the fork is then reviewed
 * against the release it actually carries, not against the stale branch. The
 * official repository has to answer: tags that cannot be listed are an error,
 * never "no newer release", which would measure the head against a branch
 * that may be behind and blame the head for the difference.
 */
function containedRelease(head, floor, official, cwd) {
  let tags;
  try {
    tags = releaseTags(official, cwd);
  } catch (error) {
    throw new Error("the fork contains the `upstream` branch, so the release it carries is read from the official repository's tags, which cannot be listed: "
      + `${error.message}`);
  }
  return tags.find(({ sha }) => commitSha(sha, cwd) && isAncestor(floor, sha, cwd) && isAncestor(sha, head, cwd)) ?? null;
}

/**
 * Review `head` (the fork after the merge) against `upstreamRef` with `base`
 * (the fork before the merge).
 *
 * The upstream tip under review is the one `head` merged: named by a merge in
 * its history, or simply contained in it, as the newest official release it
 * contains when that is newer than the `upstream` branch (a hint then asks
 * for the branch to be fast-forwarded). Until the fork takes newer upstream
 * history (the `upstream` branch moves first, a draft PR is still open), a
 * head without it is reviewed in its steady state against the merge base, so
 * a full run or a change to the gate's files never reports the new history as
 * lost. A `sync/*` branch is held to the tip, and so is a caller that states
 * `containsUpstream` (the rehearsal's snapshot). `conflicts` lists paths still
 * unresolved.
 */
export function checkSync({ cwd, head, base, upstreamRef, conflicts = [], branch, containsUpstream = false, ledger: rules = ledger, official = rules.official }) {
  head = commitSha(head, cwd);
  base = commitSha(base, cwd);
  const branchTip = commitSha(upstreamRef, cwd);
  if (!head || !base || !branchTip) throw new Error(`unresolvable ref among head=${head}, base=${base}, upstream=${upstreamRef}`);
  upstreamRef = branchTip;
  const baseline = [];
  const named = mergedUpstream(base, head, branchTip, cwd);
  if (named) upstreamRef = named;
  else if (isAncestor(branchTip, head, cwd)) {
    // The newest official release the fork contains beyond the `upstream` branch.
    const release = containedRelease(head, branchTip, official, cwd);
    if (release && release.sha !== branchTip) {
      upstreamRef = release.sha;
      baseline.push(finding("hint", "upstream-branch-behind", "refs/heads/upstream",
        `origin/upstream is at ${branchTip.slice(0, 12)} while the fork already contains ${release.name} (${release.sha.slice(0, 12)}); fast-forward it: git push origin ${release.sha}:refs/heads/upstream`));
    }
  } else if (!containsUpstream && !branch?.startsWith(rules.syncBranchPrefix)) upstreamRef = mergeBase(head, branchTip, cwd);
  const upstreamBase = mergeBase(base, upstreamRef, cwd);
  const files = changedPaths(upstreamBase, upstreamRef, cwd);
  // Every file the checks read, fetched up front for a blobless checkout.
  const controlled = rules.migrationExceptions.flatMap((stem) => ["up", "down"].map((direction) => `${MIGRATIONS}/${stem}.${direction}.sql`));
  const read = [...new Set([
    ...rules.thinPlugs.map((plug) => plug.path), rules.brand.manifest, rules.gofmtExceptions, ...controlled,
    ...rules.brand.overlays.flatMap(({ overlay, source }) => [overlay, source]),
  ])];
  const incoming = files.filter(({ status, path }) => status !== "D" && path.startsWith(`${MIGRATIONS}/`) && path.endsWith(".up.sql")).map(({ path }) => path);
  prefetch(cwd, head, read);
  prefetch(cwd, upstreamRef, [...read, ...incoming]);
  prefetch(cwd, base, controlled);
  prefetch(cwd, upstreamBase, rules.brand.overlays.map(({ source }) => source));
  const migrationDelta = Object.fromEntries(["A", "M", "D"].map((status) => [
    status === "A" ? "added" : status === "M" ? "modified" : "removed",
    files.filter((entry) => entry.status === status && entry.path.startsWith(`${MIGRATIONS}/`) && entry.path.endsWith(".up.sql"))
      .map((entry) => migrationStem(entry.path)),
  ]));
  const context = {
    cwd, head, base, upstreamRef, upstreamBase, conflicts, ledger: rules,
    delta: { files, migrations: migrationDelta, changed: new Set(files.map(({ path }) => path)) },
  };
  const checks = [
    finish("baseline", `Upstream baseline ${upstreamRef.slice(0, 12)}`, baseline),
    migrations(context), incomingMigrations(context), thinPlugs(context),
    brandAssets(context), gofmtExceptions(context), brandOverlays(context),
  ];
  return {
    head, base, upstreamRef, upstreamBase,
    delta: { commits: commitCount(upstreamBase, upstreamRef, cwd), files: files.length, migrations: migrationDelta },
    conflicts,
    checks,
    ok: checks.every((check) => check.status !== "error"),
  };
}

const severityRank = (report) => Object.fromEntries(SEVERITIES.map((severity) => [
  severity, report.checks.flatMap((check) => check.findings).filter((entry) => entry.severity === severity).length,
]));

/** Plain-text review for the console and the job log. */
export function describe(report) {
  const out = [];
  for (const check of report.checks) {
    out.push(`${check.status.padEnd(5)} ${check.id}: ${check.title}`);
    for (const { severity, path, message } of check.findings.filter((entry) => entry.severity !== "info")) {
      const line = `      ${severity} ${path}: ${message}`;
      if (process.env.GITHUB_ACTIONS) out.push(`::${severity === "error" ? "error" : "warning"} file=${path}::${message}`);
      out.push(line);
    }
  }
  return out.join("\n");
}

/** Whether the change under review is an upstream sync that needs the full review. */
export function detectSync({ cwd, base, head, branch, upstreamRef, event, ledger: rules = ledger }) {
  // A ref that does not resolve is a broken run, never an ordinary change.
  if (!commitSha(head, cwd) || !commitSha(base, cwd)) throw new Error(`base or head does not resolve: base=${base}, head=${head}`);
  if (event === "schedule" || event === "workflow_dispatch") return { sync: true, reason: "scheduled or manual full run" };
  if (branch?.startsWith(rules.syncBranchPrefix)) return { sync: true, reason: `branch ${branch}` };
  const upstream = commitSha(upstreamRef, cwd);
  if (!upstream) throw new Error(`upstream ref ${upstreamRef} does not resolve to a commit`);
  const merged = mergedUpstream(base, head, upstream, cwd);
  if (merged) return { sync: true, reason: `${head} merges ${merged.slice(0, 12)}` };
  const shared = mergeBase(head, upstream, cwd);
  if (!isAncestor(shared, base, cwd)) return { sync: true, reason: `${head} merges upstream ancestry that ${base} lacks` };
  const gate = rules.gatePaths.flatMap((rule) => branchChangedPaths(base, head, cwd, [rule]));
  if (gate.length > 0) return { sync: true, reason: `changes the sync gate: ${gate.slice(0, 3).join(", ")}` };
  const paths = rules.thinPlugs.map((plug) => plug.path);
  const hosts = paths.length ? branchChangedPaths(base, head, cwd, paths) : [];
  if (hosts.length > 0) return { sync: true, reason: `changes managed hosts: ${hosts.slice(0, 3).join(", ")}` };
  return { sync: false, reason: "ordinary change" };
}

const USAGE = "Usage: node scripts/upstream-sync/gate.mjs detect|check [--base <ref>] [--head <ref>] [--upstream-ref <ref>] [--branch <name>] [--event <name>] [--json <file>] [--ledger <file>]";

function main(argv) {
  try {
    // A flag without a value, or followed by another flag, is a usage error, not an empty string.
    const flag = (name) => {
      const at = argv.indexOf(name);
      const value = at === -1 ? undefined : argv[at + 1];
      if (value === undefined || value.startsWith("--")) {
        if (at !== -1) throw new Error(`${name} needs a value\n${USAGE}`);
        return undefined;
      }
      return value;
    };
    const head = flag("--head") ?? "HEAD";
    let base = flag("--base") ?? "origin/main";
    // A push that creates a branch has no parent to compare with.
    if (base.length === 40 && [...base].every((ch) => ch === "0")) base = head;
    const options = { cwd: process.cwd(), base, head, upstreamRef: flag("--upstream-ref") ?? "origin/upstream" };
    options.ledger = flag("--ledger") ? JSON.parse(readFileSync(flag("--ledger"), "utf8")) : ledger;
    const command = argv.find((arg) => arg === "detect" || arg === "check");
    if (command === "detect") {
      const { sync, reason } = detectSync({ ...options, branch: flag("--branch"), event: flag("--event") });
      console.log(sync);
      console.error(`Upstream sync: ${reason}`);
      return 0;
    }
    if (command === "check") {
      const report = checkSync({ ...options, branch: flag("--branch") });
      console.log(describe(report));
      const { added, modified, removed } = report.delta.migrations;
      console.log(`${report.delta.commits} upstream commit(s), ${report.delta.files} changed path(s), migrations +${added.length}/~${modified.length}/-${removed.length} since baseline ${report.upstreamBase.slice(0, 12)}; ${JSON.stringify(severityRank(report))}`);
      if (flag("--json")) {
        mkdirSync(dirname(flag("--json")), { recursive: true });
        writeFileSync(flag("--json"), `${JSON.stringify(report, null, 2)}\n`);
      }
      return report.ok ? 0 : 1;
    }
    throw new Error(USAGE);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
