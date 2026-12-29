#!/usr/bin/env node
// Rehearse an upstream sync without touching main or the official repository.
//
// Fetches multica-ai/multica read-only into a private ref namespace, trial-merges
// the chosen ref into the fork's base branch in a temporary worktree with the
// brand merge driver on, runs the ledger review (gate.mjs) and then the gates
// that already exist (skipped when their toolchain is absent). The result is a
// structured report with a light/heavy channel decision.
//
// `--publish --report <report.json>` acts on such a report: it moves this
// repository's `upstream` branch forward whenever the release descends from it,
// and, when the report says nothing outside generated files conflicts, pushes
// the trial merge as `sync/upstream-<label>` and opens or updates its draft
// PR. Publishing runs git and gh only; it never executes code from the merged
// tree, so the job that holds the write token never runs unreviewed upstream
// code. Everything the report claims is verified again before anything is
// written: where git will actually fetch and push (rewrites applied), the
// release as the official repository holds it under the report's own name
// (fetched anew, whatever the checkout already held), and the base as the
// fork's mainline stands now. A push of files under
// .github/workflows needs a credential with the Workflows permission, which
// the default GITHUB_TOKEN never has; the workflow's publish job uses the
// repository secret UPSTREAM_SYNC_TOKEN when it exists.
//
// Usage (from any checkout of the fork, remote `origin` = the fork):
//   node scripts/upstream-sync/rehearse.mjs [--ref <tag|sha|branch>] [--label <name>]
//       [--official <url>] [--no-fetch] [--base origin/main] [--out <dir>] [--github-output <file>] [--ledger <file>]
//   node scripts/upstream-sync/rehearse.mjs --publish --report <report.json> [--official <url>] [--no-fetch] [--ledger <file>]
//
// The ledger names the official repository (official) and the fork's mainline
// branch (baseBranch).
//
// Exit codes: 0 completed, 1 it could not complete.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { checkImports } from "./imports.mjs";
import { checkSync, describe } from "./gate.mjs";
import {
  commitSha, config, git, githubRepository, isAncestor, isRelease, isSha, lines, objectSha, redact, releaseRank, remoteRepository, treeBlobs,
  unresolvedPaths,
} from "./git.mjs";
import ledger from "./ledger.json" with { type: "json" };

const NAMESPACE = "refs/upstream-sync";
const MARKER = "Upstream-sync-rehearsal:";
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Bring the official tags and main into a private namespace, anonymously even
 * when the checkout stored a token; local tags are never rewritten. A named
 * branch lands under heads, a commit SHA under commits; `heads` takes every
 * official branch. An object the clone already has is not transferred again
 * (GitHub even serves a fork's own commits), so the fetch alone proves
 * nothing about where a commit comes from; `resolveRef` checks that official
 * history contains it.
 */
export function fetchOfficial(cwd, official, { ref, heads = false } = {}) {
  const targets = [];
  if (ref) targets.push(isSha(ref) ? `${ref}:${NAMESPACE}/commits/${ref}` : `+refs/heads/${ref}:${NAMESPACE}/heads/${ref}`);
  if (heads) targets.push(`+refs/heads/*:${NAMESPACE}/heads/*`);
  git(["fetch", "--no-tags", official, `+refs/tags/*:${NAMESPACE}/tags/*`, `+refs/heads/main:${NAMESPACE}/heads/main`, ...targets], { cwd, auth: "" });
}

/**
 * Resolve a tag, SHA or branch of the official repository to a commit and a
 * branch-safe label. Only the private namespace counts: a commit is an
 * upstream release only when history fetched from the official repository
 * (its tags, main, or a branch fetched by name) contains it, never because it
 * happens to exist in this fork.
 */
export function resolveRef(cwd, ref) {
  const prefix = `${NAMESPACE}/tags/`;
  const tags = lines(git(["for-each-ref", "--format=%(refname)", prefix], { cwd })).map((name) => name.slice(prefix.length));
  const wanted = ref || tags.filter(isRelease).sort(releaseRank).at(-1);
  if (!wanted) throw new Error("no official release tag was fetched");
  if (isSha(wanted)) {
    if (!commitSha(`${NAMESPACE}/commits/${wanted}`, cwd)) return null;
    const history = lines(git(["for-each-ref", `--contains=${wanted}`, "--format=%(refname)", prefix, `${NAMESPACE}/heads/`], { cwd }));
    return history.length > 0 ? { ref: wanted, sha: wanted, label: wanted.slice(0, 12) } : null;
  }
  const found = [`${prefix}${wanted}`, `${NAMESPACE}/heads/${wanted}`].find((candidate) => commitSha(candidate, cwd));
  return found ? { ref: wanted, sha: commitSha(found, cwd), label: wanted } : null;
}

/** Drop every ref of the private namespace. What an earlier run left there says nothing about the official repository now: a tag it revoked, a branch that moved or was deleted, a commit fetched earlier. */
function forgetOfficial(cwd) {
  const refs = lines(git(["for-each-ref", "--format=%(refname)", NAMESPACE], { cwd }));
  if (refs.length > 0) git(["update-ref", "--stdin"], { cwd, input: refs.map((ref) => `delete ${ref}\n`).join("") });
}

/**
 * Fetch `ref` from the official repository and resolve it. On the network the
 * namespace is rebuilt first, so every ref the resolution sees was fetched
 * from the official repository in this run. A commit SHA that no tag or main
 * contains is looked up where it can only come from, the official branches,
 * which are fetched for that purpose: a fresh checkout can rehearse any commit
 * of an official branch by its SHA. Off the network (`--no-fetch`) the
 * namespace is read as it stands.
 */
function settleRef(cwd, official, ref, fetch) {
  if (!fetch) return resolveRef(cwd, ref);
  forgetOfficial(cwd);
  fetchOfficial(cwd, official);
  let target = resolveRef(cwd, ref);
  if (target) return target;
  try {
    fetchOfficial(cwd, official, { ref });
  } catch {
    // No branch of that name (or the repository is unreachable): unresolvable below.
  }
  target = resolveRef(cwd, ref);
  if (target || !isSha(ref)) return target;
  fetchOfficial(cwd, official, { ref, heads: true });
  return resolveRef(cwd, ref);
}

/**
 * Whether a path may take the fork's side without a person: a lockfile, or a
 * Go file both sides hold as generated code (the "Code generated … DO NOT
 * EDIT." first line of the Go convention, which sqlc writes and a hand-written
 * file in its output directory does not). The fork's deletion counts as its
 * side; upstream's does not: a Go file upstream deleted while the fork
 * changed it cannot be confirmed generated on both sides and leaves the fork
 * copy without its source. Anything else, a hand-written file in a
 * generator's directory included, goes to a person.
 */
export function isGenerated(path, { cwd, ours, theirs, rules = ledger } = {}) {
  if (rules.generatedPaths.includes(path)) return true;
  if (!path.endsWith(".go")) return false;
  const upstreamHas = objectSha(`${theirs}:${path}`, cwd) !== null;
  return upstreamHas && marksGenerated(cwd, theirs, path)
    && (!objectSha(`${ours}:${path}`, cwd) || marksGenerated(cwd, ours, path));
}

function marksGenerated(cwd, ref, path) {
  const bytes = git(["show", `${ref}:${path}`], { cwd, encoding: "buffer" });
  const first = bytes.toString("utf8").split("\n")[0].trim();
  return first.startsWith("// Code generated ") && first.endsWith(" DO NOT EDIT.");
}

/**
 * Group each conflicted path by what it means for the fork. `generated` is
 * the set of paths that may take the fork's side (`isGenerated`).
 */
export function classifyConflicts(conflicts, { brandAssets, generated = new Set(), rules = ledger }) {
  const classes = { migrations: [], brandAssets: [], thinPlugs: [], generated: [], other: [] };
  const plugs = new Set(rules.thinPlugs.map((plug) => plug.path));
  for (const path of conflicts) {
    if (path.startsWith("server/migrations/")) classes.migrations.push(path);
    else if (brandAssets.has(path)) classes.brandAssets.push(path);
    else if (plugs.has(path)) classes.thinPlugs.push(path);
    else if (generated.has(path)) classes.generated.push(path);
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
    return { worktree, conflicts: unresolvedPaths(worktree) };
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

/**
 * The gates that already exist: the trusted checkout's scripts and
 * dependencies, run against the merged tree. A gate that reads the tree's
 * contents (`needsCleanTree`) waits for a merge without conflict markers; the
 * ones that read git objects do not, and run where those objects are (`cwd`,
 * the fork's clone: the snapshot commit exists there and nowhere else).
 */
export const defaultGates = ({ cwd, repo, root, base, head, conflicts = [], rules = ledger }) => [
  { id: "imports", title: "Relative imports in packages (TS/TSX)", needs: join(repo, "node_modules/typescript"), run: () => checkImports(cwd, head, conflicts) },
  { id: "brand-sync", title: "node scripts/brand/sync.mjs --check", command: [process.execPath, join(repo, "scripts/brand/sync.mjs"), "--check", "--root", root], cwd: repo, needsCleanTree: true },
  { id: "branding", title: "node scripts/check-branding.mjs", command: [process.execPath, join(repo, "scripts/check-branding.mjs"), root], cwd: repo, needs: join(repo, "node_modules/typescript"), needsCleanTree: true },
  { id: "migration-numbers", title: "node scripts/check-migration-numbers.mjs", command: [process.execPath, join(repo, "scripts/check-migration-numbers.mjs"), "--base", base, "--head", head], cwd },
  { id: "gofmt", title: "bash scripts/check-gofmt.sh", command: ["bash", join(repo, "scripts/check-gofmt.sh")], cwd: root, needs: "gofmt", needsCleanTree: true },
  ...rules.goTests.map(({ id, package: pkg, test }) => ({
    id, title: `go test ${pkg} -run ${test}`, command: ["go", "test", pkg, "-run", test, "-count=1"], cwd: join(root, "server"), needs: "go", needsCleanTree: true,
  })),
];

/** Run each gate; one whose toolchain (`needs`) is absent, or that needs a clean tree, is skipped, never green. */
export function runGates(gates, conflicts = 0) {
  return gates.map(({ needs, needsCleanTree, run, ...gate }) => {
    if (needsCleanTree && conflicts > 0) return { ...gate, status: "skipped", note: "waits for a merge without conflict markers" };
    if (needs && (needs.includes("/") ? !existsSync(needs) : !onPath(needs))) {
      return { ...gate, status: "skipped", note: `${needs.split("/").at(-1)} is not installed` };
    }
    if (run) return { ...gate, ...run() };
    const result = spawnSync(gate.command[0], gate.command.slice(1), { cwd: gate.cwd, encoding: "utf8" });
    const output = (result.error ? result.error.message : `${result.stdout ?? ""}${result.stderr ?? ""}`)
      .trim().split("\n").slice(-12).join("\n");
    return { id: gate.id, title: gate.title, status: result.status === 0 ? "pass" : "fail", note: result.status === 0 ? "" : output };
  });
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

/**
 * A push GitHub refused for lack of the Workflows permission, said in terms
 * of what to do: the default GITHUB_TOKEN never has it, so changes under
 * .github/workflows need the scoped credential (or a hand push). Any other
 * failure stays git's.
 */
function refused(error, what, repository) {
  if (!error.message.includes("without `workflows` permission")) throw error;
  return new Error(`GitHub refused to push ${what}: the push changes files under .github/workflows and this run's credential has no Workflows permission, `
    + `which the default GITHUB_TOKEN never has. Set the repository secret UPSTREAM_SYNC_TOKEN to a token on ${repository} with Contents, Workflows and `
    + `Pull requests read and write, or push ${what} by hand`);
}

/** Move this repository's `upstream` branch to `sha` when that is a fast-forward; never force it. */
export function pushUpstream({ cwd, sha, repository }) {
  const current = lines(git(["ls-remote", "--heads", "origin", "refs/heads/upstream"], { cwd }))[0]?.split("\t")[0] ?? null;
  if (current === null) return { pushed: false, note: "origin has no upstream branch; left as is" };
  if (current === sha) return { pushed: false, note: "already at this commit" };
  git(["fetch", "--quiet", "--no-tags", "origin", "refs/heads/upstream"], { cwd });
  let descends;
  try {
    descends = isAncestor(current, sha, cwd);
  } catch {
    descends = false; // the branch tip is not available locally: do not risk a non-fast-forward
  }
  if (!descends) return { pushed: false, note: "this release does not descend from upstream; branch left as is" };
  try {
    git(["push", "origin", `${sha}:refs/heads/upstream`], { cwd });
  } catch (error) {
    throw refused(error, `\`upstream\` to ${sha.slice(0, 12)}`, repository);
  }
  return { pushed: true, note: "" };
}

/**
 * Push the trial merge as the sync branch unless someone advanced it by hand.
 * Only generated files may still conflict: the fork copy stands for a file
 * the fork has, and the fork's deletion stands for one it has not.
 */
export function pushSyncBranch({ cwd, worktree, base, upstream, label, conflicts, rules = ledger, repository }) {
  const branch = `${rules.draftBranchPrefix}${label}`;
  const remote = lines(git(["ls-remote", "--heads", "origin", `refs/heads/${branch}`], { cwd }))[0]?.split("\t")[0] ?? "";
  if (remote) {
    git(["fetch", "--no-tags", "origin", `refs/heads/${branch}`], { cwd });
    if (!git(["log", "-1", "--format=%B", "FETCH_HEAD"], { cwd }).includes(MARKER)) {
      return { branch, pushed: false, commit: remote, pullRequest: "left untouched", note: "carries commits that are not the rehearsal's; left untouched" };
    }
  }
  const forkHas = new Set(treeBlobs(base, cwd, conflicts).map((entry) => entry.path));
  for (const path of conflicts) {
    if (forkHas.has(path)) {
      // Generated files conflict on every sync; the fork copy stands until they are regenerated.
      git(["checkout", "--ours", "--", path], { cwd: worktree });
      git(["add", "--", path], { cwd: worktree });
    } else {
      git(["rm", "--quiet", "--", path], { cwd: worktree });
    }
  }
  const message = [`Trial merge of multica-ai/multica ${label} (${upstream.sha}) into main, opened by the upstream sync rehearsal.`,
    conflicts.length > 0 ? `Conflicts in generated files keep the fork copy; regenerate them (${rules.generatedPaths.join(", ")}, sqlc output) before review.` : "",
    `${MARKER} ${upstream.sha}`].filter(Boolean).join("\n");
  // A fixed date makes reruns produce the same commit, so an unchanged rehearsal pushes nothing new.
  const env = { GIT_AUTHOR_DATE: upstream.date, GIT_COMMITTER_DATE: upstream.date };
  // The checkout's identity when it has one; the Actions bot otherwise.
  git(["-c", `user.name=${config("user.name", cwd) ?? "github-actions[bot]"}`,
    "-c", `user.email=${config("user.email", cwd) ?? "41898282+github-actions[bot]@users.noreply.github.com"}`,
    "commit", "--no-verify", "--quiet", "-m", `Sync upstream ${label}\n${message}`], { cwd: worktree, env });
  try {
    git(["push", `--force-with-lease=refs/heads/${branch}:${remote}`, "origin", `HEAD:refs/heads/${branch}`], { cwd: worktree, env });
  } catch (error) {
    throw refused(error, `\`${branch}\``, repository);
  }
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
  try {
    return `created ${run(["pr", "create", ...scope, "--draft", "--base", "main", "--head", branch, "--title", title, "--body-file", bodyFile]).trim()}`;
  } catch (error) {
    // A repository setting, not a token permission: an owner turns it on once under Settings → Actions → General.
    if (!error.message.includes("not permitted to create or approve pull requests")) throw error;
    throw new Error(`GitHub Actions is not permitted to create pull requests in ${repository} ("Allow GitHub Actions to create and approve pull requests" is off); `
      + `\`${branch}\` is pushed, so open its draft PR by hand until an owner enables the setting`);
  }
}

const count = (list) => `${list.length} ${list.length === 1 ? "path" : "paths"}`;
const findingsOf = (check) => check.findings.filter((entry) => entry.severity !== "info");
const LIST_LIMIT = 15;

/** Markdown for the job summary and the draft PR body. */
export function renderReport(report, { pullRequestBody = false } = {}) {
  const { status, upstream, channel, publishable, publish, fastForward, upstreamBranch, conflicts, conflictClasses, review, gates } = report;
  if (status === "up-to-date") {
    const branch = upstreamBranch
      ? (upstreamBranch.pushed ? ` The \`upstream\` branch was fast-forwarded to it.` : ` The \`upstream\` branch: ${upstreamBranch.note}.`)
      : "";
    return [`## Upstream sync rehearsal: ${upstream.label}`, "",
      `- \`${upstream.label}\` at \`${upstream.sha.slice(0, 12)}\` is already contained in the fork base; nothing to merge or publish.${branch}`, ""].join("\n");
  }
  const classes = Object.entries(conflictClasses ?? {}).filter(([, paths]) => paths.length > 0);
  const out = [
    `## Upstream sync rehearsal: ${upstream.label}`, "",
    `- Upstream \`${upstream.label}\` at \`${upstream.sha.slice(0, 12)}\`: ${review ? `${review.delta.commits} commits and ${review.delta.files} changed paths since baseline \`${review.upstreamBase.slice(0, 12)}\`` : "trial merge only"}.`,
    `- Channel: **${channel}**${publishable ? " (no conflicts outside generated files)" : " (conflicts need a manual sync)"}.`,
    pullRequestBody
      ? "- Opened by the upstream sync rehearsal (`scripts/upstream-sync/rehearse.mjs --publish`) as a draft. Pushes to this branch start no workflow (this repository's `push` triggers are `main` only). Opened with the default `GITHUB_TOKEN`, this PR's `pull_request` runs wait for approval (Approve workflows to run); opened with the scoped `UPSTREAM_SYNC_TOKEN`, they start at once."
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
    out.push("### Machine review", "", "| Check | Status | Findings |", "| --- | --- | ---",
      ...review.checks.map((check) => `| ${check.title} | ${check.status} | ${findingsOf(check).length} |`), "",
      ...review.checks.flatMap((check) => findingsOf(check).slice(0, LIST_LIMIT)
        .map(({ severity, path, message }) => `- ${severity} \`${path}\`: ${message}`)),
      ...(review.checks.some((check) => findingsOf(check).length > LIST_LIMIT) ? ["- … the complete list is in the run's report.json"] : []), "");
  }
  if (gates) {
    out.push("### Existing gates on the merged tree", "", "| Gate | Status | Note |", "| --- | --- | --- |",
      ...gates.map((gate) => `| ${gate.title} | ${gate.status} |${gate.status === "pass" ? "" : ` ${gate.note.split("\n")[0]}`} |`), "",
      ...gates.filter((gate) => gate.status === "fail").map((gate) => `<details><summary>${gate.title}</summary>\n\n\`\`\`\n${gate.note}\n\`\`\`\n</details>`), "");
  }
  return out.join("\n");
}

/**
 * Run one rehearsal. `cwd` is a checkout of the fork (remote `origin`), `repo`
 * the trusted checkout whose scripts and dependencies are used. Nothing is
 * written: the trial merge lives in a temporary worktree.
 */
export function rehearse({ cwd, repo = REPO, rules = ledger, base = `origin/${rules.baseBranch}`, ref, label, official, fetch = true, gates = defaultGates }) {
  official ??= rules.official;
  let target = settleRef(cwd, official, ref, fetch);
  if (!target) throw new Error(`cannot resolve upstream ref "${ref}": it is not a tag, main or a branch of the official repository`
    + `${isSha(ref) ? `, and no official tag, main or branch contains that commit` : ""}`);
  target = { ...target, label: label ?? target.label, date: git(["log", "-1", "--format=%cI", target.sha], { cwd }).trim() };
  const baseSha = commitSha(base, cwd);
  if (!baseSha) throw new Error(`base ${base} does not resolve to a commit`);
  // Whether the fork's `upstream` branch can move is independent of whether main still needs the merge.
  const common = { upstream: target, base: baseSha, fastForward: fastForwardable(cwd, target.sha), publish: null, conflicts: [], conflictClasses: null, review: null, gates: null };
  if (isAncestor(target.sha, baseSha, cwd)) return { ...common, status: "up-to-date", channel: "light", publishable: false };

  const { worktree, conflicts } = trialMerge(cwd, baseSha, target.sha);
  try {
    const generated = new Set(conflicts.filter((path) => isGenerated(path, { cwd, ours: baseSha, theirs: target.sha, rules })));
    const conflictClasses = classifyConflicts(conflicts, {
      brandAssets: new Set(Object.keys(JSON.parse(git(["show", `${baseSha}:${rules.brand.manifest}`], { cwd })).assets)),
      generated,
      rules,
    });
    const publishable = generated.size === conflicts.length;
    const head = snapshot(worktree, conflicts);
    const review = checkSync({ cwd, head, base: baseSha, upstreamRef: target.sha, conflicts, ledger: rules, containsUpstream: true });
    const runs = runGates(gates({ cwd, repo, root: worktree, base: baseSha, head, conflicts, rules }), conflicts.length);
    const heavy = conflicts.length > 0 || review.checks.some((check) => check.status === "error" || check.status === "risk")
      || runs.some((gate) => gate.status === "fail");
    return {
      ...common, status: "rehearsed", channel: heavy ? "heavy" : "light", publishable, conflicts, conflictClasses, review, gates: runs,
    };
  } finally {
    removeWorktree(cwd, worktree);
  }
}

/**
 * Act on a rehearsal report. Nothing the report says is trusted past the
 * checks that can be made again, and every one of them runs before the first
 * write:
 *
 * - where the writes go: every fetch and push URL of `origin` as git will use
 *   it (rewrites applied), and the repository this runs in, must be the
 *   ledger's fork and never the official repository;
 * - the release: resolved again by the report's own name from refs fetched
 *   anew from the official repository (nothing an earlier run left in the
 *   checkout counts), it must be the commit the report reviewed;
 * - the base: the fork's mainline as origin holds it now must be the commit
 *   the report reviewed, so a stale or altered report never builds a sync
 *   branch on anything else;
 * - the merge: rebuilt from that base and release, it may conflict in
 *   generated files only.
 *
 * The merged tree is never executed.
 */
export function publish({ cwd, report, official, fetch = true, rules = ledger, run = defaultRunner }) {
  official ??= rules.official;
  if (!report?.upstream?.ref || !report.upstream.sha || !report.base || !["rehearsed", "up-to-date"].includes(report.status)) {
    throw new Error("the report is not a rehearsal report (status, base and upstream.ref/sha are required)");
  }
  const fork = remoteRepository(cwd);
  const officialRepository = githubRepository(official);
  const here = process.env.GITHUB_REPOSITORY?.toLowerCase();
  if (fork === officialRepository || here === officialRepository) throw new Error("refusing to publish: origin is the official repository");
  if (fork !== rules.fork || (here && here !== rules.fork)) {
    throw new Error(`refusing to publish: origin and this run must be ${rules.fork}, found origin ${fork}${here ? ` and run ${here}` : ""}`);
  }
  const target = settleRef(cwd, official, report.upstream.ref, fetch);
  if (!target) {
    throw new Error(`cannot confirm ${report.upstream.ref} in the official repository (no tag, main or branch of it holds commit ${report.upstream.sha.slice(0, 12)} now): `
      + "the ref is gone or the report was altered; run the rehearsal again");
  }
  if (target.sha !== report.upstream.sha) {
    throw new Error(`the report names ${report.upstream.ref} at ${report.upstream.sha.slice(0, 12)} but the official repository holds it at ${target.sha.slice(0, 12)}: `
      + "the ref moved or the report was altered; run the rehearsal again");
  }
  if (fetch) git(["fetch", "--quiet", "--no-tags", "origin", `refs/heads/${rules.baseBranch}`], { cwd });
  const mainline = commitSha(fetch ? "FETCH_HEAD" : `refs/remotes/origin/${rules.baseBranch}`, cwd);
  if (!mainline) throw new Error(`origin/${rules.baseBranch} does not resolve; the report's base cannot be checked`);
  if (report.base !== mainline) {
    throw new Error(`the report reviewed base ${report.base.slice(0, 12)} but origin/${rules.baseBranch} is at ${mainline.slice(0, 12)}: `
      + "main moved since the rehearsal, or the base is not the mainline; run the rehearsal again");
  }
  const baseSha = report.base;
  target.label = report.upstream.label;
  target.date = git(["log", "-1", "--format=%cI", target.sha], { cwd }).trim();

  const result = { ...report, publish: null, upstreamBranch: pushUpstream({ cwd, sha: target.sha, repository: fork }) };
  if (report.status === "up-to-date" || !report.publishable) return result;

  const { worktree, conflicts } = trialMerge(cwd, baseSha, target.sha);
  try {
    // The same base and the same release give the same merge; anything else means the report is stale.
    const generated = new Set(conflicts.filter((path) => isGenerated(path, { cwd, ours: baseSha, theirs: target.sha, rules })));
    if (generated.size !== conflicts.length) {
      throw new Error(`the merge of ${target.label} into ${baseSha.slice(0, 12)} conflicts outside generated files (${conflicts.filter((path) => !generated.has(path)).slice(0, 5).join(", ")}); the report no longer describes it`);
    }
    result.publish = pushSyncBranch({ cwd, worktree, base: baseSha, upstream: target, label: target.label, conflicts, rules, repository: fork });
    if (result.publish.pushed) {
      // The draft PR carries the rehearse job's full report, rendered for the PR.
      result.publish.body = renderReport({ ...result, publish: { ...result.publish, pullRequest: "" } }, { pullRequestBody: true });
      const bodyFile = join(worktree, "upstream-sync-pr-body.md");
      writeFileSync(bodyFile, `${result.publish.body}\n`);
      result.publish.pullRequest = syncPullRequest({
        repository: fork, branch: result.publish.branch, title: `Sync upstream ${target.label}`, bodyFile, run,
      });
    }
  } finally {
    removeWorktree(cwd, worktree);
  }
  return result;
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
  // A flag without a value, or followed by another flag, is a usage error, not an empty string.
  const flag = (name) => {
    const at = argv.indexOf(name);
    const value = at === -1 ? undefined : argv[at + 1];
    if (at !== -1 && (value === undefined || value.startsWith("--"))) throw new Error(`${name} needs a value`);
    return value;
  };
  const mode = argv.includes("--publish") ? "publish" : "rehearsal";
  try {
    const rules = flag("--ledger") ? JSON.parse(readFileSync(flag("--ledger"), "utf8")) : ledger;
    const common = { cwd: process.cwd(), official: flag("--official") ?? rules.official, fetch: !argv.includes("--no-fetch"), rules };
    let report;
    if (mode === "publish") {
      const reportFile = flag("--report");
      if (!reportFile) throw new Error("--publish needs --report <report.json>");
      report = publish({ ...common, report: JSON.parse(readFileSync(reportFile, "utf8")) });
    } else {
      report = rehearse({ ...common, base: flag("--base") ?? `origin/${rules.baseBranch}`, ref: flag("--ref"), label: flag("--label") });
    }
    const summary = renderReport(report);
    if (mode === "publish") {
      // The publish job's own record; the full report stays in the rehearse job's artifact.
      console.log(summary);
      return 0;
    }
    const out = flag("--out");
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
      label: report.upstream.label,
    });
    return 0;
  } catch (error) {
    console.error(redact(`${mode} failed: ${error.message}`));
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
