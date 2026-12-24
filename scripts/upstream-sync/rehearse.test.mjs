import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { classifyConflicts, defaultGates, fastForwardable, fetchOfficial, isGenerated, publish, rehearse, renderReport, resolveRef, runGates, trialMerge } from "./rehearse.mjs";
import { githubRepository, isSha, remoteRepository } from "./git.mjs";
import ledger from "./ledger.json" with { type: "json" };
import { FORK_URL, commit, git, remotes, RULES, tempDir, write } from "./fixture.mjs";
import { spawnSync as spawn } from "node:child_process";

// CI configures no git identity, in the environment or in any gitconfig; the
// rehearsal has to bring its own, so this file takes ours away.
for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete process.env[key];
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";

const script = fileURLToPath(new URL("./rehearse.mjs", import.meta.url));
const REF = "v0.2.0";
const OFFICIAL = "https://github.com/multica-ai/multica.git";
const says = (text) => (error) => error.message.includes(text);
const node = (code) => ({ id: "probe", title: `node -e ${code}`, command: [process.execPath, "-e", code], cwd: process.cwd() });
const codes = (report, id) => report.review.checks.find((check) => check.id === id).findings.map((entry) => entry.code);
/** Branch name → SHA on the fork's bare `origin`. */
const heads = (r) => Object.fromEntries(git(r.clone, "ls-remote", "--heads", "origin").trim().split("\n")
  .map((line) => { const [sha, ref] = line.split("\t"); return [ref.slice("refs/heads/".length), sha]; }));
/** The gh calls a recording stand-in saw. */
const recorder = (reply = () => "[]\n") => {
  const calls = [];
  const run = (args) => { calls.push(args); return reply(args); };
  return { calls, run };
};
const created = (url) => (args) => args[1] === "list" ? "[]\n" : url;
/** Branch names on the fork's bare `origin`, read from the repository itself. */
const remoteHeads = (r) => git(r.origin, "for-each-ref", "--format=%(refname:short)", "refs/heads").trim().split("\n");
const hexLetter = (sha) => [...sha].some((ch) => "abcdef".includes(ch));
/** Run `fn` with these variables added to the environment, then restore it. */
const withEnv = (environment, fn) => {
  const before = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};
const identity = ["-c", "user.name=upstream-sync test", "-c", "user.email=test@example.invalid"];

test("a clean upstream release rehearses as the light channel and leaves no worktree behind", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n", "docs/shot.png": "png" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [node("process.exit(0)")] });
  assert.equal(report.status, "rehearsed");
  assert.equal(report.channel, "light");
  assert.equal(report.publishable, true);
  assert.equal(report.fastForward, true, "the release descends from the fork's upstream branch");
  assert.deepEqual(report.conflicts, []);
  assert.equal(report.review.ok, true);
  assert.equal(report.review.upstreamRef, r.sha(REF), "the snapshot is reviewed against the release it merged");
  assert.deepEqual(codes(report, "brand-assets"), ["brand-asset-reviewed"]);
  assert.deepEqual(report.review.delta, { commits: 1, files: 2, migrations: { added: [], modified: [], removed: [] } });
  assert.deepEqual(report.gates.map((gate) => gate.status), ["pass"]);
  // The trial merge is read through git; the merged worktree is gone afterwards.
  assert.equal(git(r.clone, "show", `${report.review.head}:docs/new.txt`), "new\n");
  assert.equal(git(r.clone, "worktree", "list").trim().split("\n").length, 1);
  const summary = renderReport(report);
  for (const expected of ["## Upstream sync rehearsal: v0.2.0", "Channel: **light**", "Conflicts: 0 paths", "`upstream` branch: fast-forwards to this release",
    "| node -e process.exit(0) | pass | |", "### Existing gates on the merged tree"]) {
    assert.ok(summary.includes(expected), expected);
  }
});

test("a failing existing gate or a risk finding moves a conflict-free sync to the heavy channel", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  const failing = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [node("process.exit(3)")] });
  assert.equal(failing.channel, "heavy");
  assert.deepEqual(failing.gates.map((gate) => [gate.status, gate.note]), [["fail", ""]]);

  // Upstream redraws a retained brand asset: the merge driver keeps the fork copy and the review flags it.
  write(r.official, { "assets/logo.svg": "<svg>upstream redraw</svg>\n" });
  commit(r.official, "redraw", {});
  git(r.official, "tag", "v0.2.1");
  const redraw = rehearse({ cwd: r.clone, official: r.official, ref: "v0.2.1", rules: RULES, gates: () => [] });
  assert.equal(redraw.channel, "heavy");
  assert.equal(redraw.publishable, true, "a retained asset redraw conflicts with nothing, so a draft PR is still worth opening");
  assert.deepEqual(codes(redraw, "brand-assets"), ["brand-asset-changed-upstream"]);
  assert.equal(git(r.clone, "show", `${redraw.review.head}:assets/logo.svg`), "<svg>labrastro</svg>\n");
});

test("a conflicted rehearsal still reviews from git: a redefined capture function is a risk, tree-reading gates wait", (t) => {
  const r = remotes(t, {
    next: { "README.md": "upstream 2\n", "server/migrations/005_wakeup.up.sql": "CREATE OR REPLACE FUNCTION public.capture_issue_wakeup (\n  p_issue uuid\n) RETURNS void AS $$ BEGIN END $$;\n" },
    fork: { "README.md": "fork notes only\n" },
  });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES,
    gates: () => [{ ...node("process.exit(0)"), id: "tree-reader", title: "reads the merged tree", needsCleanTree: true }, node("process.exit(0)")] });
  assert.deepEqual(report.conflicts, ["README.md"]);
  assert.equal(report.publishable, false);
  assert.deepEqual(codes(report, "incoming-migrations"), ["wakeup-capture-redefined-upstream"], "whitespace before the parenthesis hides nothing");
  assert.equal(report.channel, "heavy");
  assert.deepEqual(report.gates.map((gate) => [gate.id, gate.status, gate.note]), [
    ["tree-reader", "skipped", "waits for a merge without conflict markers"],
    ["probe", "pass", ""],
  ]);
  assert.ok(renderReport(report).includes("| reads the merged tree | skipped | waits for a merge without conflict markers |"));
});

test("conflicts outside generated files block the draft PR; generated-only conflicts stay publishable but heavy", (t) => {
  const r = remotes(t, { next: { "README.md": "upstream 2\n", "pnpm-lock.yaml": "lock 2\n" }, fork: { "pnpm-lock.yaml": "lock fork\n" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [] });
  assert.equal(report.publishable, false);
  assert.equal(report.fastForward, true, "the upstream branch still moves for a heavy sync");
  assert.equal(report.channel, "heavy");
  assert.deepEqual(report.conflictClasses, { migrations: [], brandAssets: [], thinPlugs: ["README.md"], generated: ["pnpm-lock.yaml"], other: [] });
  assert.deepEqual(codes(report, "thin-plugs").filter((code) => code === "plug-conflicted"), ["plug-conflicted"]);

  const lock = remotes(t, { next: { "pnpm-lock.yaml": "lock 2\n" }, fork: { "pnpm-lock.yaml": "lock fork\n" } });
  const generated = rehearse({ cwd: lock.clone, official: lock.official, ref: REF, rules: RULES, gates: () => [] });
  assert.equal(generated.publishable, true);
  assert.equal(generated.channel, "heavy", "a regeneration is still manual work");
  assert.deepEqual(generated.conflictClasses.generated, ["pnpm-lock.yaml"]);
});

test("only real build outputs are generated files", () => {
  assert.equal(isGenerated("server/pkg/db/generated/chat.sql.go", ledger), true);
  assert.equal(isGenerated("server/ee/projectfolder/folderdb/queries.sql.go", ledger), true, "sqlc writes this one too");
  assert.equal(isGenerated("server/ee/projectfolder/handler.go", ledger), false, "hand-written enterprise code");
  assert.equal(isGenerated("apps/web/.next/trace", ledger), false);
  assert.deepEqual(classifyConflicts(["a/b.png", "host.go", "server/migrations/x.up.sql", "assets/logo.svg", "标志.svg"], { brandAssets: new Set(["assets/logo.svg"]), rules: RULES }),
    { migrations: ["server/migrations/x.up.sql"], brandAssets: ["assets/logo.svg"], thinPlugs: ["host.go"], generated: [], other: ["a/b.png", "标志.svg"] });
});

test("a ref the fork already contains is up to date: no trial merge, nothing to publish unless the upstream branch lags", (t) => {
  const r = remotes(t);
  const report = rehearse({ cwd: r.clone, official: r.official, ref: "v0.1.0", rules: RULES, gates: () => [] });
  assert.deepEqual([report.status, report.channel, report.publish, report.fastForward, report.review], ["up-to-date", "light", null, false, null]);
  assert.equal(renderReport(report), `## Upstream sync rehearsal: v0.1.0\n\n- \`v0.1.0\` at \`${r.sha("v0.1.0").slice(0, 12)}\` is already contained in the fork base; nothing to merge or publish.\n`);
  const gh = recorder();
  const result = publish({ cwd: r.clone, report, official: r.official, rules: RULES, ...gh });
  assert.deepEqual(result.upstreamBranch, { pushed: false, note: "already at this commit" });
  assert.deepEqual(gh.calls, []);
  assert.equal(Object.keys(heads(r)).length, 2, "neither upstream nor a sync branch moved");
});

test("a release merged by hand still moves a lagging upstream branch, and nothing else", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  // Someone merged the release into main before the rehearsal saw it; the mirror is still at the fork point.
  git(r.clone, ...identity, "pull", "--quiet", "--no-rebase", "--no-edit", r.official, "refs/tags/v0.2.0");
  git(r.clone, "push", "--quiet", "origin", "main");
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [] });
  assert.equal(report.status, "up-to-date");
  assert.equal(report.fastForward, true, "fast-forwarding is decided apart from the trial merge");
  const gh = recorder();
  const result = publish({ cwd: r.clone, report, official: r.official, rules: RULES, ...gh });
  assert.deepEqual(result.upstreamBranch, { pushed: true, note: "" });
  assert.deepEqual(result.publish, null);
  assert.deepEqual(gh.calls, [], "no merge, no draft PR");
  assert.deepEqual(heads(r), { main: git(r.clone, "rev-parse", "main").trim(), upstream: r.sha(REF) });
});

test("resolveRef picks the newest release tag, or the tag, branch or SHA asked for; only official refs count", (t) => {
  const r = remotes(t);
  const tags = git(r.clone, "tag", "--list");
  rehearse({ cwd: r.clone, official: r.official, rules: RULES, gates: () => [] });
  assert.deepEqual(resolveRef(r.clone), { ref: "v0.2.0", sha: r.sha("v0.2.0"), label: "v0.2.0" });
  assert.deepEqual(resolveRef(r.clone, "v0.1.0"), { ref: "v0.1.0", sha: r.sha("v0.1.0"), label: "v0.1.0" });
  assert.deepEqual(resolveRef(r.clone, "v0.2.1-rc1").label, "v0.2.1-rc1");
  // A SHA counts only once it was fetched by name; the rehearsal does that for its `--ref`.
  assert.equal(resolveRef(r.clone, r.sha("v0.2.0")), null);
  fetchOfficial(r.clone, r.official, r.sha("v0.2.0"));
  assert.deepEqual(resolveRef(r.clone, r.sha("v0.2.0")), { ref: r.sha("v0.2.0"), sha: r.sha("v0.2.0"), label: r.sha("v0.2.0").slice(0, 12) });
  assert.equal(resolveRef(r.clone, "missing-ref"), null);
  // The fork's own tip is a commit in this clone, but not an upstream release.
  const forkTip = git(r.clone, "rev-parse", "main").trim();
  assert.equal(resolveRef(r.clone, forkTip), null);

  const branch = rehearse({ cwd: r.clone, official: r.official, ref: "feature/preview", rules: RULES, gates: () => [] });
  assert.equal(branch.upstream.label, "feature/preview");
  assert.equal(branch.upstream.sha, r.sha("v0.2.0"));
  assert.equal(git(r.clone, "tag", "--list"), tags, "official refs live under refs/upstream-sync; the fork's own tags and branches are untouched");
  assert.ok(git(r.clone, "for-each-ref", "--format=%(refname)", "refs/upstream-sync/").includes("refs/upstream-sync/tags/v0.2.0"));
});

test("a commit on a branch is reached through the branch; its SHA counts once official history contains it", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  // A commit that no tag or main reaches.
  git(r.official, "checkout", "--quiet", "-b", "scratch", "v0.1.0");
  commit(r.official, "unreachable from main", { "docs/scratch.txt": "scratch\n" });
  const sha = git(r.official, "rev-parse", "HEAD").trim();
  assert.ok(hexLetter(sha), "the fixture SHA must exercise the hex letters");
  assert.equal(isSha(sha), true);
  assert.equal(isSha("z".repeat(40)), false);
  git(r.official, "checkout", "--quiet", "main");
  assert.equal(resolveRef(r.clone, sha), null, "not fetched yet");

  // By SHA alone the fetch transfers nothing the official history contains: refused, with the way in.
  assert.throws(() => rehearse({ cwd: r.clone, official: r.official, ref: sha, rules: RULES, gates: () => [] }),
    (error) => error.message.includes("cannot resolve upstream ref") && error.message.includes("--ref <branch>"));

  const report = rehearse({ cwd: r.clone, official: r.official, ref: "scratch", rules: RULES, gates: () => [] });
  assert.deepEqual([report.upstream.sha, report.upstream.label], [sha, "scratch"]);
  assert.equal(report.channel, "light");
  assert.equal(report.fastForward, true, "it descends from the fork's upstream branch");
  assert.equal(git(r.clone, "rev-parse", "refs/upstream-sync/heads/scratch").trim(), sha);
  // Once the branch is fetched, the SHA is official history; the publish side resolves it by SHA and by branch.
  fetchOfficial(r.clone, r.official, sha);
  assert.deepEqual(resolveRef(r.clone, sha), { ref: sha, sha, label: sha.slice(0, 12) });
  const published = publish({ cwd: r.clone, report, official: r.official, rules: RULES, ...recorder() });
  assert.equal(published.publish.pushed, true, "the report's branch name brings the head the SHA needs");
});

test("runGates skips a gate whose toolchain is absent instead of reporting it green", () => {
  const missing = join(process.cwd(), "no-such-dir", "typescript");
  const clean = runGates([{ ...node("process.exit(0)"), needs: "definitely-missing-command-xyz" }, { ...node("process.exit(0)"), needs: missing }, node("process.exit(0)")]);
  assert.deepEqual(clean.map((gate) => [gate.status, gate.note]), [["skipped", "definitely-missing-command-xyz is not installed"], ["skipped", "typescript is not installed"], ["pass", ""]]);
});

test("the gate chain runs the Go tests the ledger names, and only the git-reading gates run over conflict markers", () => {
  const rules = { ...RULES, goTests: [{ id: "guards", package: "./cmd/multica", test: "TestFlagGuardsBeforeCredentials" }] };
  const gates = defaultGates({ repo: "/repo", root: "/merged", base: "a", head: "b", rules });
  assert.deepEqual(gates.at(-1), {
    id: "guards", title: "go test ./cmd/multica -run TestFlagGuardsBeforeCredentials", command: ["go", "test", "./cmd/multica", "-run", "TestFlagGuardsBeforeCredentials", "-count=1"],
    cwd: join("/merged", "server"), needs: "go", needsCleanTree: true,
  });
  assert.deepEqual(gates.filter((gate) => gate.needsCleanTree).map((gate) => gate.id), ["brand-sync", "branding", "gofmt", "guards"]);
  assert.deepEqual(gates.filter((gate) => !gate.needsCleanTree).map((gate) => gate.id), ["migration-numbers"]);
  assert.deepEqual(defaultGates({ repo: "/repo", root: "/merged", base: "a", head: "b", rules: ledger }).filter((gate) => gate.needsCleanTree).map((gate) => gate.id),
    ["brand-sync", "branding", "gofmt", "wakeup-capture", "issue-comment-list-guards"]);
});

test("trialMerge removes its worktree when git itself fails", (t) => {
  const r = remotes(t);
  assert.throws(() => trialMerge(r.clone, "main", "no-such-commit"), says("not something we can merge"));
  assert.equal(git(r.clone, "worktree", "list").trim().split("\n").length, 1);
});

test("publishing moves upstream, pushes a reproducible sync branch and opens the draft PR with the full report, addressed to the fork", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n", ".github/workflows/ci.yml": "name: CI\n" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [] });
  const gh = recorder(created("https://github.com/fork/multica/pull/7\n"));
  const first = publish({ cwd: r.clone, report, official: r.official, rules: RULES, ...gh });
  assert.deepEqual(first.upstreamBranch, { pushed: true, note: "" });
  assert.equal(first.publish.pushed, true);
  assert.equal(first.publish.branch, "sync/upstream-v0.2.0");
  assert.equal(first.publish.pullRequest, "created https://github.com/fork/multica/pull/7");
  // Every gh call names the fork: its `gh` would otherwise address the official parent repository.
  assert.deepEqual(gh.calls.map((args) => args.slice(0, 4)), [["pr", "list", "--repo", "fork/multica"], ["pr", "create", "--repo", "fork/multica"]]);
  assert.equal(heads(r).upstream, r.sha(REF), "upstream fast-forwarded");
  const pushed = heads(r)["sync/upstream-v0.2.0"];
  assert.equal(pushed, first.publish.commit);
  assert.ok(git(r.clone, "ls-tree", "-r", "--name-only", pushed, "--", ".github/workflows").includes(".github/workflows/ci.yml"), "upstream's workflow changes ride along");
  const message = git(r.clone, "log", "-1", "--format=%B", pushed);
  assert.ok(message.includes(`Upstream-sync-rehearsal: ${r.sha(REF)}`), message);
  // A checkout without an identity commits as the Actions bot.
  assert.equal(git(r.clone, "log", "-1", "--format=%cn <%ce>", pushed).trim(), "github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>");
  assert.equal(git(r.clone, "log", "-1", "--format=%cI", pushed), git(r.clone, "log", "-1", "--format=%cI", REF), "the commit date is upstream's, so reruns are byte-identical");
  // The PR body is the report: review table, migration delta, gates, and what became of the branch.
  const body = first.publish.body;
  for (const expected of ["Opened by the upstream sync rehearsal", "`upstream` branch: fast-forwarded to this release", "### Trial merge", "### Migration delta",
    "### Machine review", "| Upstream migrations stay byte-identical | info | 0 |", "### Existing gates on the merged tree"]) {
    assert.ok(body.includes(expected), expected);
  }
  assert.ok(!body.includes("Draft PR: none"), "the body no longer claims there is no draft PR");
  assert.deepEqual([first.review.ok, first.channel], [true, "light"]);

  // Nothing changed, so nothing new is pushed and the PR body is refreshed in place.
  const second = publish({ cwd: r.clone, report, official: r.official, rules: RULES, ...recorder(() => '[{"number": 7}]\n') });
  assert.equal(second.publish.commit, first.publish.commit);
  assert.equal(second.publish.pullRequest, "updated #7");
  assert.equal(heads(r)["sync/upstream-v0.2.0"], first.publish.commit);
  assert.deepEqual(second.upstreamBranch, { pushed: false, note: "already at this commit" });
});

test("a sync branch someone advanced by hand is left alone, PR included", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [] });
  publish({ cwd: r.clone, report, official: r.official, rules: RULES, ...recorder(created("https://github.com/fork/multica/pull/7\n")) });
  git(r.clone, "fetch", "--quiet", "origin");
  git(r.clone, "checkout", "--quiet", "-b", "manual", "origin/sync/upstream-v0.2.0");
  git(r.clone, "-c", "user.name=Someone", "-c", "user.email=someone@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "manual resolution");
  git(r.clone, "push", "--quiet", "origin", "manual:sync/upstream-v0.2.0");
  const gh = recorder();
  const third = publish({ cwd: r.clone, report, official: r.official, rules: RULES, ...gh });
  assert.equal(third.publish.pushed, false);
  assert.ok(third.publish.note.includes("left untouched"), third.publish.note);
  assert.deepEqual(gh.calls, [], "no gh call: the branch and its PR are theirs now");
  assert.equal(heads(r)["sync/upstream-v0.2.0"], git(r.clone, "rev-parse", "manual").trim());
  assert.ok(renderReport(third).includes("kept (left untouched)"));
});

test("publishing a heavy sync moves upstream and opens no draft PR", (t) => {
  const r = remotes(t, { next: { "README.md": "upstream 2\n" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [] });
  const gh = recorder();
  const result = publish({ cwd: r.clone, report, official: r.official, rules: RULES, ...gh });
  assert.deepEqual([result.channel, result.publishable, result.publish, result.upstreamBranch.pushed], ["heavy", false, null, true]);
  assert.equal(heads(r).upstream, r.sha(REF), "the branch follows the release even though the sync needs a person");
  assert.deepEqual(Object.keys(heads(r)).sort(), ["main", "upstream"], "no sync branch without a publishable merge");
  assert.deepEqual(gh.calls, []);
  assert.ok(renderReport(result).includes("`upstream` branch: fast-forwarded to this release"));
});

test("a release that does not descend from upstream leaves the branch alone, without failing the run", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  git(r.clone, "push", "--quiet", "origin", "v0.2.0:upstream");
  git(r.clone, "fetch", "--quiet", "origin");
  // An older line of history tried by hand: forked from the base, not containing the current upstream tip.
  git(r.official, "checkout", "--quiet", "-b", "archive", "v0.1.0");
  commit(r.official, "older line", { "docs/archive.txt": "archive\n" });
  const archive = git(r.official, "rev-parse", "HEAD").trim();
  git(r.official, "checkout", "--quiet", "main");
  assert.equal(fastForwardable(r.clone, archive), false);
  assert.equal(fastForwardable(r.clone, r.sha("v0.2.0")), false, "already there");
  const report = rehearse({ cwd: r.clone, official: r.official, ref: "archive", rules: RULES, gates: () => [] });
  const gh = recorder(created("https://github.com/fork/multica/pull/9\n"));
  const result = publish({ cwd: r.clone, report, official: r.official, rules: RULES, ...gh });
  assert.deepEqual(result.upstreamBranch, { pushed: false, note: "this release does not descend from upstream; branch left as is" });
  assert.equal(heads(r).upstream, r.sha("v0.2.0"), "upstream stays where it is");
  assert.equal(result.publish.pushed, true, "the draft PR does not depend on the branch");
  assert.equal(result.publish.pullRequest, "created https://github.com/fork/multica/pull/9");
});

test("generated-only conflicts keep the fork copy, and a generated file the fork deleted stays deleted", (t) => {
  const r = remotes(t, { next: { "pnpm-lock.yaml": "lock 2\n", "server/pkg/db/generated/chat.sql.go": "// upstream 2\n" }, fork: { "pnpm-lock.yaml": "lock fork\n" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [] });
  assert.deepEqual(report.conflicts, ["pnpm-lock.yaml"]);
  const result = publish({ cwd: r.clone, report, official: r.official, rules: RULES, ...recorder() });
  assert.equal(result.publish.pushed, true);
  assert.equal(git(r.clone, "show", `${result.publish.commit}:pnpm-lock.yaml`), "lock fork\n");
  assert.ok(git(r.clone, "log", "-1", "--format=%B", result.publish.commit).includes("Conflicts in generated files keep the fork copy"));

  // Upstream regenerates a file the fork no longer ships: a delete/modify conflict resolves to the deletion.
  const base = remotes(t);
  git(base.official, "checkout", "--quiet", "-b", "next", "v0.1.0");
  commit(base.official, "upstream edits a generated file", { "server/pkg/db/generated/chat.sql.go": "// upstream 2\n" });
  git(base.official, "tag", "v0.3.0");
  git(base.official, "checkout", "--quiet", "main");
  // The fork dropped a generated file that upstream's base still ships.
  git(base.clone, ...identity, "rm", "-q", "--", "server/pkg/db/generated/chat.sql.go");
  git(base.clone, ...identity, "commit", "--quiet", "-m", "fork drops the generated file");
  git(base.clone, "push", "--quiet", "origin", "main");
  const withSqlc = { ...RULES, generatedPaths: [...RULES.generatedPaths, "server/pkg/db/generated/"] };
  const report3 = rehearse({ cwd: base.clone, official: base.official, ref: "v0.3.0", rules: withSqlc, gates: () => [] });
  assert.deepEqual(report3.conflicts, ["server/pkg/db/generated/chat.sql.go"], "delete/modify");
  assert.equal(report3.publishable, true);
  const result3 = publish({ cwd: base.clone, report: report3, official: base.official, rules: withSqlc, ...recorder() });
  assert.equal(result3.publish.pushed, true);
  assert.equal(git(base.clone, "ls-tree", result3.publish.commit, "--", "server/pkg/db/generated/chat.sql.go"), "", "the fork's deletion stands");
});

test("a report cannot move upstream to a commit that is not the official release", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [] });
  // The fork's own tip exists in the clone and descends from upstream; it is still not an upstream release.
  const forged = { ...report, upstream: { ...report.upstream, sha: git(r.clone, "rev-parse", "main").trim() } };
  const gh = recorder();
  assert.throws(() => publish({ cwd: r.clone, report: forged, official: r.official, rules: RULES, ...gh }), says("is not in the official repository"));
  assert.deepEqual(gh.calls, []);
  assert.equal(Object.keys(heads(r)).length, 2, "nothing moved");
  assert.throws(() => publish({ cwd: r.clone, report: { status: "rehearsed" }, official: r.official, rules: RULES }), says("not a rehearsal report"));
});

test("publishing checks every remote URL, the run's repository and the ledger's fork before any write", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [] });
  // `remotesOf` sets the fetch URL and every push URL; `attempt` expects a refusal before any gh call or push.
  const remotesOf = (fetch, pushes = []) => {
    spawn("git", ["config", "--unset-all", "remote.origin.pushurl"], { cwd: r.clone, env: process.env });
    git(r.clone, "remote", "set-url", "origin", fetch);
    for (const push of pushes) git(r.clone, "remote", "set-url", "--add", "--push", "origin", push);
  };
  const attempt = (message, environment = {}) => withEnv(environment, () => {
    const gh = recorder();
    assert.throws(() => publish({ cwd: r.clone, report, official: OFFICIAL, fetch: false, rules: RULES, ...gh }), says(message));
    assert.deepEqual(gh.calls, []);
    assert.deepEqual(remoteHeads(r).sort(), ["main", "upstream"], "nothing moved");
  });
  assert.deepEqual(remoteRepository(r.clone), "fork/multica");

  // The official repository over SSH, for fetch and push together.
  remotesOf("ssh://git@github.com/multica-ai/multica.git");
  attempt("refusing to publish: origin is the official repository");
  // A second push URL: `git push` writes to every one of them.
  remotesOf(FORK_URL, [FORK_URL, "git@github.com:multica-ai/multica.git"]);
  attempt("every fetch and push URL of origin must name one GitHub repository");
  // A target that is not GitHub at all.
  remotesOf(FORK_URL, ["https://gitlab.com/fork/multica.git"]);
  attempt("must name one GitHub repository");
  // A GitHub repository other than the ledger's fork, and a run in another repository.
  remotesOf("https://github.com/someone/else.git");
  attempt("refusing to publish: origin and this run must be fork/multica, found origin someone/else");
  remotesOf(FORK_URL);
  attempt("refusing to publish: origin and this run must be fork/multica, found origin fork/multica and run other/repo", { GITHUB_REPOSITORY: "other/repo" });

  assert.deepEqual([githubRepository("ssh://git@github.com/multica-ai/multica.git"), githubRepository("git@github.com:multica-ai/multica.git"),
    githubRepository("https://x-access-token:secret@github.com/AstralSolipsism/multica"), githubRepository("/tmp/origin.git"), githubRepository("https://github.com/a/b/c")],
  ["multica-ai/multica", "multica-ai/multica", "astralsolipsism/multica", null, null]);
  // With everything as it should be, the publish goes through (the fixture's official repository is a local path).
  remotesOf(FORK_URL);
  assert.equal(publish({ cwd: r.clone, report, official: r.official, rules: RULES, ...recorder() }).publish.pushed, true);
});

test("a refused draft PR names the repository setting and the branch that is already pushed", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [] });
  const gh = recorder((args) => {
    if (args[1] === "create") throw new Error("gh pr create failed: gh: GitHub Actions is not permitted to create or approve pull requests in this repository. See https://docs.github.com/...");
    return "[]\n";
  });
  assert.throws(() => publish({ cwd: r.clone, report, official: r.official, rules: RULES, ...gh }), (error) =>
    error.message.includes("Allow GitHub Actions to create and approve pull requests") && error.message.includes("`sync/upstream-v0.2.0` is pushed"));
  assert.ok(heads(r)["sync/upstream-v0.2.0"], "the branch is there for a hand-opened draft PR");
});

test("the CLI hands a report from the rehearse job to the publish job", (t) => {
  const dir = tempDir(t);
  let count = 0;
  // The single-line outputs; the multi-line `summary` is not needed here.
  const outputs = (r, ref) => {
    const file = join(dir, `outputs-${count++}.txt`);
    const result = spawnSync(process.execPath, [script, "--official", r.official, "--ref", ref, "--out", join(dir, `out-${count}`), "--github-output", file],
      { cwd: r.clone, env: process.env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return {
      ...Object.fromEntries(readFileSync(file, "utf8").split("\n").flatMap((line) => {
        const at = line.indexOf("=");
        return at > 0 && !line.startsWith(" ") ? [[line.slice(0, at), line.slice(at + 1)]] : [];
      })),
      report: join(dir, `out-${count}`, "report.json"),
    };
  };

  // Not publishable: the draft PR stays closed, the upstream branch still moves.
  const heavy = remotes(t, { next: { "README.md": "upstream 2\n" } });
  const blocked = outputs(heavy, REF);
  assert.deepEqual([blocked.status, blocked.channel, blocked.publish, blocked.upstream, blocked.label], ["rehearsed", "heavy", "false", "true", REF]);
  assert.equal(heads(heavy).upstream, heavy.sha("v0.1.0"), "the rehearse job itself never pushes");

  // Publishable with generated-only conflicts: heavy, and the draft PR is still opened.
  const generated = remotes(t, { next: { "pnpm-lock.yaml": "lock 2\n" }, fork: { "pnpm-lock.yaml": "lock fork\n" } });
  const open = outputs(generated, REF);
  assert.deepEqual([open.channel, open.publish, open.upstream], ["heavy", "true", "true"]);

  // Not a descendant of the current upstream tip: nothing to move.
  const archive = remotes(t);
  git(archive.clone, "push", "--quiet", "origin", "v0.2.0:upstream");
  git(archive.official, "checkout", "--quiet", "-b", "archive", "v0.1.0");
  commit(archive.official, "older line", { "docs/archive.txt": "archive\n" });
  const old = outputs(archive, "archive");
  assert.deepEqual([old.status, old.publish, old.upstream, old.label], ["rehearsed", "true", "false", "archive"]);
  const current = outputs(archive, "v0.1.0");
  assert.deepEqual([current.status, current.publish, current.upstream, current.channel], ["up-to-date", "false", "false", "light"]);

  // The publish job: the same report file, the fork's ledger and a gh stand-in on PATH.
  const light = remotes(t, { next: { "docs/new.txt": "new\n" } });
  const ledgerFile = join(dir, "ledger.json");
  writeFileSync(ledgerFile, JSON.stringify(RULES));
  // The CLI runs the real gate chain on a synthetic tree, so the channel is not what this test is about.
  const rehearsal = outputs(light, REF);
  assert.deepEqual([rehearsal.publish, rehearsal.upstream], ["true", "true"]);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), '#!/bin/sh\necho "$*" >> "' + join(dir, 'gh.log') + '"\ncase "$2" in list) echo "[]" ;; *) echo "https://github.com/fork/multica/pull/12" ;; esac\n', { mode: 0o755 });
  const published = spawnSync(process.execPath, [script, "--publish", "--ledger", ledgerFile, "--official", light.official, "--report", rehearsal.report],
    { cwd: light.clone, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_REPO: "multica-ai/multica" }, encoding: "utf8" });
  assert.equal(published.status, 0, published.stderr);
  assert.deepEqual(Object.keys(heads(light)).sort(), ["main", "sync/upstream-v0.2.0", "upstream"]);
  assert.equal(heads(light).upstream, light.sha(REF));
  const calls = readFileSync(join(dir, "gh.log"), "utf8").trim().split("\n").map((line) => line.split(" ").slice(0, 4));
  assert.deepEqual(calls, [["pr", "list", "--repo", "fork/multica"], ["pr", "create", "--repo", "fork/multica"]], "the fork wins over GH_REPO pointing at the parent");
  assert.ok(published.stdout.includes("`upstream` branch: fast-forwarded to this release"));
  const bodyFile = readFileSync(join(dir, "gh.log"), "utf8").trim().split("\n").at(-1).split(" --body-file ").at(-1);
  assert.equal(existsSync(bodyFile), false, "the temporary worktree that held the PR body is gone");
});

test("the CLI validates its arguments", (t) => {
  const r = remotes(t);
  const run = (args) => spawnSync(process.execPath, [script, "--official", r.official, ...args], { cwd: r.clone, env: process.env, encoding: "utf8" });
  assert.equal(run(["--base"]).status, 1);
  assert.ok(run(["--base"]).stderr.includes("--base needs a value"));
  assert.ok(run(["--base", "--head"]).stderr.includes("--base needs a value"));
  assert.ok(run(["--publish"]).stderr.includes("--publish needs --report"));
  assert.ok(run(["--ref", "missing-ref"]).stderr.includes("cannot resolve upstream ref"));
  assert.ok(run(["--ref", REF, "--base", "nope"]).stderr.includes("does not resolve"));
  assert.equal(git(r.clone, "worktree", "list").trim().split("\n").length, 1);
});
