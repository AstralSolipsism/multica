#!/usr/bin/env node
// Rehearse an upstream sync without touching main or the official repository.
//
// Fetches multica-ai/multica read-only into a private ref namespace, trial-merges
// the chosen ref into the fork's base branch in a temporary worktree with the
// brand merge driver on, runs the ledger review (gate.mjs) and then the gates
// that already exist (skipped when their toolchain is absent). The result is a
// structured report with a light/heavy channel decision.
//
// With --publish it additionally moves this repository's `upstream` branch
// forward whenever the release descends from it, and idempotently creates or
// updates the draft `sync/upstream-<label>` PR when nothing outside generated
// files conflicts. Publishing runs git and gh only; it never executes code
// from the merged tree, so the job that holds the write token never runs
// unreviewed upstream code.
//
// Usage (from any checkout of the fork, remote `origin` = the fork):
//   node scripts/upstream-sync/rehearse.mjs [--ref <tag|sha|branch>] [--label <name>]
//       [--official <url>] [--no-fetch] [--base origin/main] [--out <dir>]
//       [--publish] [--body <file>] [--github-output <file>]
//
// Exit codes: 0 rehearsal completed, 1 it could not complete.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { checkSync, describe } from "./gate.mjs";
import { commitSha, digits, git, isAncestor, isSha, lines } from "./git.mjs";
import ledger from "./ledger.json" with { type: "json" };

export const OFFICIAL = "https://github.com/multica-ai/multica.git";
const NAMESPACE = "refs/upstream-sync";
const MARKER = "Upstream-sync-rehearsal:";
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Bring the official tags and main into a private namespace, anonymously even
 * when the checkout stored a token; local tags are never rewritten. A named
 * `ref` lands under heads, a commit SHA under commits, so a commit that is on
 * neither main nor a tag can still be resolved.
 */
export function fetchOfficial(cwd, official, ref) {
  const target = !ref ? [] : [isSha(ref) ? `${ref}:${NAMESPACE}/commits/${ref}` : `+refs/heads/${ref}:${NAMESPACE}/heads/${ref}`];
  git(["-c", "http.https://github.com/.extraheader=", "fetch", "--no-tags", official,
    `+refs/tags/*:${NAMESPACE}/tags/*`, `+refs/heads/main:${NAMESPACE}/heads/main`, ...target], { cwd });
}

function releaseRank(a, b) {
  const left = a.slice(1).split(".").map(Number);
  const right = b.slice(1).split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

const isRelease = (name) => name.startsWith("v") && !name.includes("-") && name.slice(1).split(".").every(digits);

/** Resolve a tag, SHA or branch of the official repository to a commit and a branch-safe label. */
export function resolveRef(cwd, ref) {
  const prefix = `${NAMESPACE}/tags/`;
  const tags = lines(git(["for-each-ref", "--format=%(refname)", prefix], { cwd })).map((name) => name.slice(prefix.length));
  const wanted = ref || tags.filter(isRelease).sort(releaseRank).at(-1);
  if (!wanted) throw new Error("no official release tag was fetched");
  for (const candidate of [`${prefix}${wanted}`, `${NAMESPACE}/heads/${wanted}`, `${NAMESPACE}/commits/${wanted}`, wanted]) {
    const sha = commitSha(candidate, cwd);
    if (sha) return { ref: wanted, sha, label: isSha(wanted) ? wanted.slice(0, 12) : wanted };
  }
  return null;
}

export const isGenerated = (path, rules = ledger) =>
  rules.generatedPaths.some((rule) => rule.endsWith("/") ? path.startsWith(rule) : rule === path);

/** Group each conflicted path by what it means for the fork. */
export function classifyConflicts(conflicts, { brandAssets, rules = ledger }) {
  const classes = { migrations: [], brandAssets: [], thinPlugs: [], generated: [], other: [] };
  const plugs = new Set(rules.thinPlugs.map((plug) => plug.path));
  for (const path of conflicts) {
    if (path.startsWith("server/migrations/")) classes.migrations.push(path);
    else if (brandAssets.has(path)) classes.brandAssets.push(path);
    else if (plugs.has(path)) classes.thinPlugs.push(path);
    else if (isGenerated(path, rules)) classes.generated.push(path);
    else classes.other.push(path);
  }
  return classes;
}

export function removeWorktree(cwd, worktree) {
  for (const args of [["worktree", "remove", "--force", worktree], ["worktree", "prune"]]) {
    spawnSync("git", args, { cwd, stdio: "ignore" });
  }
  rmSync(worktree, { recursive: true, force: true });
}

// The trial merge and its snapshot commit are thrown away, so they carry their
// own identity: a CI checkout configures none.
const IDENTITY = ["-c", "user.name=upstream-sync", "-c", "user.email=upstream-sync@localhost"];

/** Merge `theirs` into `ours` in a throwaway worktree with the brand driver on. */
export function trialMerge(cwd, ours, theirs) {
  const worktree = mkdtempSync(join(tmpdir(), "upstream-sync-"));
  try {
    git(["worktree", "add", "--detach", worktree, ours], { cwd });
    const merge = spawnSync("git", ["-c", "merge.labrastro-brand.driver=true", ...IDENTITY, "merge", "--no-commit", "--no-ff", theirs],
      { cwd: worktree, encoding: "utf8" });
    // A conflicted merge stops with MERGE_HEAD in place; any other nonzero exit is a tool failure.
    const stopped = existsSync(join(git(["rev-parse", "--git-dir"], { cwd: worktree }).trim(), "MERGE_HEAD"));
    if (merge.status !== 0 && !(merge.status === 1 && stopped)) throw new Error(`git merge exited ${merge.status}: ${merge.stderr.trim()}`);
    const conflicts = lines(git(["diff", "--name-only", "--diff-filter=U"], { cwd: worktree }));
    return { worktree, conflicts };
  } catch (error) {
    removeWorktree(cwd, worktree);
    throw error;
  }
}

/** Commit the trial merge as it stands so the review can read it through git. */
function snapshot(worktree, conflicts) {
  if (conflicts.length > 0) git(["add", "--", ...conflicts], { cwd: worktree });
  git([...IDENTITY, "commit", "--no-verify", "--quiet", "-m", "upstream-sync rehearsal"], { cwd: worktree });
  return commitSha("HEAD", worktree);
}

/** Whether `command` is on PATH; go and gofmt have no version flag to probe with. */
const onPath = (command) => (process.env.PATH ?? "").split(delimiter).some((dir) => existsSync(join(dir, command)));

/** The gates that already exist, run from the trusted checkout against the merged tree. */
export const defaultGates = ({ repo, root, base, head, rules = ledger }) => [
  { id: "brand-sync", title: "node scripts/brand/sync.mjs --check", command: [process.execPath, join(repo, "scripts/brand/sync.mjs"), "--check", "--root", root], cwd: repo },
  { id: "branding", title: "node scripts/check-branding.mjs", command: [process.execPath, join(repo, "scripts/check-branding.mjs"), root], cwd: repo, needs: join(repo, "node_modules/typescript") },
  { id: "migration-numbers", title: "node scripts/check-migration-numbers.mjs", command: [process.execPath, join(repo, "scripts/check-migration-numbers.mjs"), "--base", base, "--head", head], cwd: repo },
  { id: "gofmt", title: "bash scripts/check-gofmt.sh", command: ["bash", join(repo, "scripts/check-gofmt.sh")], cwd: root, needs: "gofmt" },
  { id: "wakeup-capture", title: `go test ${rules.wakeupCapture.package} -run ${rules.wakeupCapture.test}`, command: ["go", "test", rules.wakeupCapture.package, "-run", rules.wakeupCapture.test, "-count=1"], cwd: join(root, "server"), needs: "go" },
];

/** Run each gate; one whose toolchain (`needs`: a command or a file) is absent is skipped, never green. */
export function runGates(gates) {
  return gates.map(({ needs, ...gate }) => {
    if (needs && (needs.includes("/") ? !existsSync(needs) : !onPath(needs))) {
      return { ...gate, status: "skipped", note: `${needs.split("/").at(-1)} is not installed` };
    }
    const result = spawnSync(gate.command[0], gate.command.slice(1), { cwd: gate.cwd, encoding: "utf8" });
    const output = (result.error ? result.error.message : `${result.stdout ?? ""}${result.stderr ?? ""}`)
      .trim().split("\n").slice(-12).join("\n");
    return { id: gate.id, title: gate.title, status: result.status === 0 ? "pass" : "fail", note: result.status === 0 ? "" : output };
  });
}

/** `owner/repository` of a GitHub remote, whatever its protocol; undefined for any other host or a local path. */
function githubRepository(url) {
  const lower = url.trim().toLowerCase();
  const path = lower.startsWith("git@github.com:") ? lower.slice("git@github.com:".length) : lower.split("://")[1]?.slice("github.com/".length);
  return path?.endsWith(".git") ? path.slice(0, -".git".length) : path;
}

/** Whether this repository's `upstream` branch is behind `sha` and `sha` descends from it. */
export function fastForwardable(cwd, sha) {
  const current = commitSha("refs/remotes/origin/upstream", cwd);
  if (current === null || current === sha) return false;
  try {
    return isAncestor(current, sha, cwd);
  } catch {
    return false; // `sha` is not available locally, so it cannot be shown to descend from the branch
  }
}

/** Move this repository's `upstream` branch to `sha` when that is a fast-forward; never force it. */
export function pushUpstream({ cwd, sha }) {
  const current = lines(git(["ls-remote", "--heads", "origin", "refs/heads/upstream"], { cwd }))[0]?.split("\t")[0] ?? null;
  if (current === null) return { pushed: false, note: "origin has no upstream branch; left as is" };
  if (current === sha) return { pushed: false, note: "already at this commit" };
  let descends;
  try {
    descends = isAncestor(current, sha, cwd);
  } catch {
    descends = false; // the branch tip is not available locally: do not risk a non-fast-forward
  }
  if (!descends) return { pushed: false, note: "this release does not descend from upstream; branch left as is" };
  git(["push", "origin", `${sha}:refs/heads/upstream`], { cwd });
  return { pushed: true, note: "" };
}

/** Push the trial merge as the sync branch unless someone advanced it by hand. */
export function pushSyncBranch({ cwd, worktree, upstream, label, conflicts, rules = ledger }) {
  const branch = `${rules.draftBranchPrefix}${label}`;
  const remote = lines(git(["ls-remote", "--heads", "origin", `refs/heads/${branch}`], { cwd }))[0]?.split("\t")[0] ?? "";
  if (remote) {
    git(["fetch", "--no-tags", "origin", `refs/heads/${branch}`], { cwd });
    if (!git(["log", "-1", "--format=%B", "FETCH_HEAD"], { cwd }).includes(MARKER)) {
      return { branch, pushed: false, commit: remote, note: "carries commits that are not the rehearsal's; left untouched" };
    }
  }
  if (conflicts.length > 0) {
    // Generated files conflict on every sync; the fork copy stands until they are regenerated.
    git(["checkout", "--ours", "--", ...conflicts], { cwd: worktree });
    git(["add", "--", ...conflicts], { cwd: worktree });
  }
  const message = [`Trial merge of multica-ai/multica ${label} (${upstream.sha}) into main, opened by the upstream sync rehearsal.`,
    conflicts.length > 0 ? `Conflicts in generated files keep the fork copy; regenerate them (${rules.generatedPaths.join(", ")}) before review.` : "",
    `${MARKER} ${upstream.sha}`].filter(Boolean).join("\n");
  // A fixed date makes reruns produce the same commit, so an unchanged rehearsal pushes nothing new.
  const env = { GIT_AUTHOR_DATE: upstream.date, GIT_COMMITTER_DATE: upstream.date };
  // The checkout's identity when it has one; the Actions bot otherwise.
  const config = (key, fallback) => {
    const result = spawnSync("git", ["config", key], { cwd, encoding: "utf8" });
    return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : fallback;
  };
  git(["-c", `user.name=${config("user.name", "github-actions[bot]")}`,
    "-c", `user.email=${config("user.email", "41898282+github-actions[bot]@users.noreply.github.com")}`,
    "commit", "--no-verify", "--quiet", "-m", `Sync upstream ${label}\n${message}`], { cwd: worktree, env });
  git(["push", `--force-with-lease=refs/heads/${branch}:${remote}`, "origin", `HEAD:refs/heads/${branch}`], { cwd: worktree, env });
  return { branch, pushed: true, commit: commitSha("HEAD", worktree), note: "" };
}

/**
 * Create the draft PR once, then only refresh its body on later rehearsals.
 * Every call names `repository`: this fork's `gh` would otherwise address the
 * official parent repository.
 */
export function syncPullRequest({ repository, branch, title, bodyFile, run }) {
  const scope = ["--repo", repository];
  const existing = JSON.parse(run(["pr", "list", ...scope, "--head", branch, "--state", "open", "--json", "number"]));
  if (existing.length > 0) {
    run(["pr", "edit", ...scope, String(existing[0].number), "--body-file", bodyFile]);
    return `updated #${existing[0].number}`;
  }
  return `created ${run(["pr", "create", ...scope, "--draft", "--base", "main", "--head", branch, "--title", title, "--body-file", bodyFile]).trim()}`;
}

const count = (list) => `${list.length} ${list.length === 1 ? "path" : "paths"}`;
const findingsOf = (check) => check.findings.filter((entry) => entry.severity !== "info");
const LIST_LIMIT = 15;

/** Markdown for the job summary and the draft PR body. */
export function renderReport(report, { pullRequestBody = false } = {}) {
  const { status, upstream, channel, publishable, publish, fastForward, upstreamBranch, conflicts, conflictClasses, review, gates } = report;
  if (status === "up-to-date") {
    return [`## Upstream sync rehearsal: ${upstream.label}`, "",
      `- \`${upstream.label}\` at \`${upstream.sha.slice(0, 12)}\` is already contained in the fork base; nothing to merge or publish.`, ""].join("\n");
  }
  const classes = Object.entries(conflictClasses ?? {}).filter(([, paths]) => paths.length > 0);
  const out = [
    `## Upstream sync rehearsal: ${upstream.label}`, "",
    `- Upstream \`${upstream.label}\` at \`${upstream.sha.slice(0, 12)}\`: ${review ? `${review.delta.commits} commits and ${review.delta.files} changed paths since baseline \`${review.upstreamBase.slice(0, 12)}\`` : "trial merge only"}.`,
    `- Channel: **${channel}**${publishable ? " (no conflicts outside generated files)" : " (conflicts need a manual sync)"}.`,
    pullRequestBody
      ? "- Opened by the upstream sync rehearsal (`scripts/upstream-sync/rehearse.mjs --publish`) as a draft. CI starts with the next push to this branch."
      : `- Draft PR: ${publish ? `\`${publish.branch}\` ${publish.pushed ? "pushed" : "kept"} (${publish.pullRequest})` : "none (rehearsal only)"}.`,
    `- \`upstream\` branch: ${upstreamBranch
      ? (upstreamBranch.pushed ? "fast-forwarded to this release" : upstreamBranch.note)
      : fastForward ? "fast-forwards to this release" : "stays where it is; this release does not descend from it"}.`,
    "",
    "### Trial merge", "",
    `- Conflicts: ${count(conflicts)}${classes.length > 0 ? ` (${classes.map(([name, paths]) => `${name} ${paths.length}`).join(", ")})` : ""}.`,
    "",
  ];
  if (review) {
    const { added, modified, removed } = review.delta.migrations;
    out.push("### Migration delta", "",
      `- Added upstream: ${added.length > 0 ? added.map((stem) => `\`${stem.split("_")[0]}\``).join(", ") : "none"}; modified: ${modified.length}; removed: ${removed.length}.`, "");
    out.push("### Machine review", "", "| Check | Status | Findings |", "| --- | --- | --- |",
      ...review.checks.map((check) => `| ${check.title} | ${check.status} | ${findingsOf(check).length} |`), "",
      ...review.checks.flatMap((check) => findingsOf(check).slice(0, LIST_LIMIT)
        .map(({ severity, path, message }) => `- ${severity} \`${path}\`: ${message}`)),
      ...(review.checks.some((check) => findingsOf(check).length > LIST_LIMIT) ? ["- … the complete list is in the run's report.json"] : []), "");
  }
  if (gates) {
    out.push("### Existing gates on the merged tree", "", "| Gate | Status |", "| --- | --- |",
      ...gates.map((gate) => `| ${gate.title} | ${gate.status} |`), "",
      ...gates.filter((gate) => gate.status === "fail").map((gate) => `<details><summary>${gate.title}</summary>\n\n\`\`\`\n${gate.note}\n\`\`\`\n</details>`), "");
  }
  return out.join("\n");
}

/**
 * Run one rehearsal. `cwd` is a checkout of the fork (remote `origin`), `repo`
 * the trusted checkout whose scripts and dependencies are used, and
 * `repository` the `owner/name` that owns the draft PR when `origin` is not a
 * GitHub remote (tests; CI derives it from `origin`).
 */
export function rehearse({ cwd, repo = REPO, base = "origin/main", ref, label, official = OFFICIAL, fetch = true,
  publish = false, bodyFile, rules = ledger, run, gates = defaultGates, repository }) {
  if (fetch) fetchOfficial(cwd, official);
  let target = resolveRef(cwd, ref);
  if (!target && fetch) {
    // A branch, or a commit only reachable from one, needs its own fetch.
    try {
      fetchOfficial(cwd, official, ref);
    } catch {
      // Reported below as an unresolvable ref.
    }
    target = resolveRef(cwd, ref);
  }
  if (!target) throw new Error(`cannot resolve upstream ref "${ref}"`);
  target = { ...target, label: label ?? target.label, date: git(["log", "-1", "--format=%cI", target.sha], { cwd }).trim() };
  const baseSha = commitSha(base, cwd);
  if (!baseSha) throw new Error(`base ${base} does not resolve to a commit`);
  if (isAncestor(target.sha, baseSha, cwd)) {
    return { upstream: target, base: baseSha, status: "up-to-date", channel: "light", publishable: false, fastForward: false,
      publish: null, conflicts: [], conflictClasses: null, review: null, gates: null };
  }
  const { worktree, conflicts } = trialMerge(cwd, baseSha, target.sha);
  try {
    const conflictClasses = classifyConflicts(conflicts, {
      brandAssets: new Set(Object.keys(JSON.parse(git(["show", `${baseSha}:${rules.brand.manifest}`], { cwd })).assets)),
      rules,
    });
    const publishable = conflicts.every((path) => isGenerated(path, rules));
    const result = {
      upstream: target, base: baseSha, status: "rehearsed", publishable,
      fastForward: fastForwardable(cwd, target.sha), conflicts, conflictClasses, publish: null,
    };
    if (publish) {
      // Publishing stays git-only: the merged tree is never executed here.
      const fork = githubRepository(git(["remote", "get-url", "--push", "origin"], { cwd }));
      if (fork && fork === githubRepository(official)) throw new Error("refusing to publish: origin push URL is the official repository");
      const owner = fork ?? repository ?? process.env.GITHUB_REPOSITORY;
      if (publishable && !owner) throw new Error("cannot tell which repository owns the draft PR: origin is not a GitHub remote; set GITHUB_REPOSITORY");
      // The branch moves whenever the release descends from it, heavy sync included; the draft PR needs a clean merge.
      result.upstreamBranch = pushUpstream({ cwd, sha: target.sha });
      if (!publishable) return { ...result, channel: "heavy", review: null, gates: null };
      result.publish = pushSyncBranch({ cwd, worktree, upstream: target, label: target.label, conflicts, rules });
      // The rehearse job hands over its full report; only a standalone run writes its own summary.
      const file = bodyFile ?? join(worktree, "upstream-sync-summary.md");
      if (!bodyFile) writeFileSync(file, renderReport({ ...result, review: null, gates: null }, { pullRequestBody: true }));
      result.publish.pullRequest = syncPullRequest({
        repository: owner, branch: result.publish.branch, title: `Sync upstream ${target.label}`, bodyFile: file, run: run ?? defaultRunner,
      });
      return { ...result, channel: "light", review: null, gates: null };
    }
    const head = snapshot(worktree, conflicts);
    const review = checkSync({ cwd, head, base: baseSha, upstreamRef: target.sha, conflicts, ledger: rules, containsUpstream: true });
    // The existing gates read the merged tree from disk; conflict markers would only add noise.
    const runs = conflicts.length === 0 ? runGates(gates({ repo, root: worktree, base: baseSha, head, rules })) : null;
    const heavy = conflicts.length > 0 || review.checks.some((check) => check.status === "error" || check.status === "risk")
      || runs.some((gate) => gate.status === "fail");
    return { ...result, channel: heavy ? "heavy" : "light", review, gates: runs };
  } finally {
    removeWorktree(cwd, worktree);
  }
}

function defaultRunner(args) {
  const result = spawnSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) throw new Error(`gh ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

function writeOutputs(path, values) {
  if (!path) return;
  const delimiter = "upstream_sync_report";
  const encoded = ([key, value]) => value.includes("\n") ? `${key}<<${delimiter}\n${value}\n${delimiter}\n` : `${key}=${value}\n`;
  writeFileSync(path, Object.entries(values).map(encoded).join(""));
}

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(name);
    return at !== -1 && argv[at + 1] ? argv[at + 1] : undefined;
  };
  const publish = argv.includes("--publish");
  try {
    const report = rehearse({
      cwd: process.cwd(),
      base: flag("--base") ?? "origin/main",
      ref: flag("--ref"),
      label: flag("--label"),
      official: flag("--official") ?? OFFICIAL,
      fetch: !argv.includes("--no-fetch"),
      publish,
      bodyFile: flag("--body"),
    });
    const out = flag("--out");
    const summary = renderReport(report);
    if (out) {
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
      writeFileSync(join(out, "report.md"), `${summary}\n`);
    }
    console.log(summary);
    if (report.review) console.log(describe(report.review));
    writeOutputs(flag("--github-output"), {
      status: report.status,
      channel: report.channel,
      publish: String(report.publishable),
      upstream: String(report.fastForward),
      sha: report.upstream.sha,
      label: report.upstream.label,
      summary,
    });
    return 0;
  } catch (error) {
    console.error(`${publish ? "publish" : "rehearsal"} failed: ${error.message}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
