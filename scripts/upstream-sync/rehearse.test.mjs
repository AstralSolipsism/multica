import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { classifyConflicts, fastForwardable, isGenerated, rehearse, renderReport, resolveRef, runGates, trialMerge } from "./rehearse.mjs";
import { isSha } from "./git.mjs";
import { commit, git, remotes, RULES, tempDir, write } from "./fixture.mjs";

// CI configures no git identity, in the environment or in any gitconfig; the
// rehearsal has to bring its own, so this file takes ours away.
for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete process.env[key];
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";

const script = fileURLToPath(new URL("./rehearse.mjs", import.meta.url));
const REF = "v0.2.0";
const REPOSITORY = "fork/multica";
const says = (text) => (error) => error.message.includes(text);
const node = (code) => ({ id: "probe", title: `node -e ${code}`, command: [process.execPath, "-e", code], cwd: process.cwd() });
const codes = (report, id) => report.review.checks.find((check) => check.id === id).findings.map((entry) => entry.code);
/** Branch name → SHA on the fork's bare `origin`. */
const heads = (r) => Object.fromEntries(git(r.clone, "ls-remote", "--heads", "origin").trim().split("\n")
  .map((line) => { const [sha, ref] = line.split("\t"); return [ref.slice("refs/heads/".length), sha]; }));
const hexLetter = (sha) => [...sha].some((ch) => "abcdef".includes(ch));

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
  assert.equal(report.publish, null);
  // The trial merge is read through git; the merged worktree is gone afterwards.
  assert.equal(git(r.clone, "show", `${report.review.head}:docs/new.txt`), "new\n");
  assert.equal(git(r.clone, "worktree", "list").trim().split("\n").length, 1);
  const summary = renderReport(report);
  for (const expected of ["## Upstream sync rehearsal: v0.2.0", "Channel: **light**", "Conflicts: 0 paths", "`upstream` branch: fast-forwards to this release",
    "| node -e process.exit(0) | pass |", "### Existing gates on the merged tree"]) {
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

test("conflicts outside generated files block the draft PR; generated-only conflicts stay publishable but heavy", (t) => {
  const r = remotes(t, { next: { "README.md": "upstream 2\n", "pnpm-lock.yaml": "lock 2\n" }, fork: { "pnpm-lock.yaml": "lock fork\n" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [] });
  assert.equal(report.publishable, false);
  assert.equal(report.fastForward, true, "the upstream branch still moves for a heavy sync");
  assert.equal(report.channel, "heavy");
  assert.equal(report.gates, null, "existing gates do not run on conflict markers");
  assert.deepEqual(report.conflictClasses, { migrations: [], brandAssets: [], thinPlugs: ["README.md"], generated: ["pnpm-lock.yaml"], other: [] });
  assert.deepEqual(codes(report, "thin-plugs").filter((code) => code === "plug-conflicted").length, 1);
});

test("a ref the fork already contains is up to date: no trial merge, nothing to publish", (t) => {
  const r = remotes(t);
  const report = rehearse({ cwd: r.clone, official: r.official, ref: "v0.1.0", rules: RULES, gates: () => [], publish: true, repository: REPOSITORY, run: () => "[]\n" });
  assert.deepEqual([report.status, report.channel, report.publish, report.fastForward, report.review], ["up-to-date", "light", null, false, null]);
  assert.equal(renderReport(report), "## Upstream sync rehearsal: v0.1.0\n\n- `v0.1.0` at `PLACEHOLDER` is already contained in the fork base; nothing to merge or publish.\n".replace("PLACEHOLDER", r.sha("v0.1.0").slice(0, 12)));
  assert.equal(Object.keys(heads(r)).length, 2, "neither upstream nor a sync branch moved");
});

test("generated-only conflicts are publishable", (t) => {
  const r = remotes(t, { next: { "pnpm-lock.yaml": "lock 2\n" }, fork: { "pnpm-lock.yaml": "lock fork\n" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [] });
  assert.equal(report.publishable, true);
  assert.equal(report.channel, "heavy", "a regeneration is still manual work");
  assert.deepEqual(report.conflictClasses.generated, ["pnpm-lock.yaml"]);
  assert.equal(isGenerated("server/pkg/db/generated/chat.sql.go"), true);
  assert.deepEqual(classifyConflicts(["a/b.png", "host.go", "server/migrations/x.up.sql", "assets/logo.svg"], { brandAssets: new Set(["assets/logo.svg"]), rules: RULES }),
    { migrations: ["server/migrations/x.up.sql"], brandAssets: ["assets/logo.svg"], thinPlugs: ["host.go"], generated: [], other: ["a/b.png"] });
});

test("resolveRef picks the newest release tag, or the tag, branch or SHA asked for", (t) => {
  const r = remotes(t);
  const tags = git(r.clone, "tag", "--list");
  rehearse({ cwd: r.clone, official: r.official, rules: RULES, gates: () => [] });
  assert.deepEqual(resolveRef(r.clone), { ref: "v0.2.0", sha: r.sha("v0.2.0"), label: "v0.2.0" });
  assert.deepEqual(resolveRef(r.clone, "v0.1.0"), { ref: "v0.1.0", sha: r.sha("v0.1.0"), label: "v0.1.0" });
  assert.deepEqual(resolveRef(r.clone, "v0.2.1-rc1").label, "v0.2.1-rc1");
  assert.equal(resolveRef(r.clone, r.sha("v0.2.0")).label, r.sha("v0.2.0").slice(0, 12));
  assert.equal(resolveRef(r.clone, "missing-ref"), null);

  const branch = rehearse({ cwd: r.clone, official: r.official, ref: "feature/preview", rules: RULES, gates: () => [] });
  assert.equal(branch.upstream.label, "feature/preview");
  assert.equal(branch.upstream.sha, r.sha("v0.2.0"));
  assert.equal(git(r.clone, "tag", "--list"), tags, "official refs live under refs/upstream-sync; the fork's own tags and branches are untouched");
  assert.ok(git(r.clone, "for-each-ref", "--format=%(refname)", "refs/upstream-sync/").includes("refs/upstream-sync/tags/v0.2.0"));
});

test("a commit SHA with hex letters is fetched by itself, even off main and the tags", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  // A commit that no tag or default branch reaches: only a fetch that names it can bring it over.
  git(r.official, "checkout", "--quiet", "-b", "scratch", "v0.1.0");
  commit(r.official, "unreachable from main", { "docs/scratch.txt": "scratch\n" });
  const sha = git(r.official, "rev-parse", "HEAD").trim();
  assert.ok(hexLetter(sha), "the fixture SHA must exercise the hex letters");
  assert.equal(isSha(sha), true);
  assert.equal(isSha("z".repeat(40)), false);
  git(r.official, "checkout", "--quiet", "main");
  assert.equal(resolveRef(r.clone, sha), null, "not fetched yet");

  const report = rehearse({ cwd: r.clone, official: r.official, ref: sha, rules: RULES, gates: () => [] });
  assert.deepEqual([report.upstream.sha, report.upstream.label], [sha, sha.slice(0, 12)]);
  assert.equal(report.channel, "light");
  assert.equal(report.fastForward, true, "it descends from the fork's upstream branch");
  assert.equal(git(r.clone, "rev-parse", `refs/upstream-sync/commits/${sha}`).trim(), sha);
});

test("runGates skips a gate whose toolchain is absent instead of reporting it green", () => {
  const missing = join(process.cwd(), "no-such-dir", "typescript");
  const results = runGates([{ ...node("process.exit(0)"), needs: "definitely-missing-command-xyz" }, { ...node("process.exit(0)"), needs: missing }, node("process.exit(0)")]);
  assert.deepEqual(results.map((gate) => [gate.status, gate.note]), [["skipped", "definitely-missing-command-xyz is not installed"], ["skipped", "typescript is not installed"], ["pass", ""]]);
});

test("trialMerge removes its worktree when git itself fails", (t) => {
  const r = remotes(t);
  assert.throws(() => trialMerge(r.clone, "main", "no-such-commit"), says("not something we can merge"));
  assert.equal(git(r.clone, "worktree", "list").trim().split("\n").length, 1);
});

test("publishing fast-forwards upstream, pushes a reproducible sync branch and addresses the fork's PR to the fork", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  const calls = [];
  let open = "[]\n";
  const run = (args) => {
    calls.push(args);
    return args[1] === "list" ? open : "https://github.com/fork/multica/pull/7\n";
  };
  const options = { cwd: r.clone, official: r.official, ref: REF, rules: RULES, run, repository: REPOSITORY };
  const first = rehearse({ ...options, publish: true });
  assert.equal(first.channel, "light");
  assert.equal(first.upstreamBranch.pushed, true);
  assert.equal(first.publish.pushed, true);
  assert.equal(first.publish.branch, "sync/upstream-v0.2.0");
  assert.equal(first.publish.pullRequest, "created https://github.com/fork/multica/pull/7");
  // Every gh call names the fork: its `gh` would otherwise address the official parent repository.
  assert.deepEqual(calls.map((args) => args.slice(0, 4)), [["pr", "list", "--repo", REPOSITORY], ["pr", "create", "--repo", REPOSITORY]]);
  assert.equal(heads(r).upstream, r.sha(REF), "upstream fast-forwarded");
  const pushed = heads(r)["sync/upstream-v0.2.0"];
  assert.equal(pushed, first.publish.commit);
  const message = git(r.clone, "log", "-1", "--format=%B", pushed);
  assert.ok(message.includes(`Upstream-sync-rehearsal: ${r.sha(REF)}`), message);
  // A checkout without an identity commits as the Actions bot.
  assert.equal(git(r.clone, "log", "-1", "--format=%cn <%ce>", pushed).trim(), "github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>");
  assert.equal(git(r.clone, "log", "-1", "--format=%cI", pushed), git(r.clone, "log", "-1", "--format=%cI", REF), "the commit date is upstream's, so reruns are byte-identical");
  assert.equal(first.review, null, "publishing never reviews or executes the merged tree");

  // The rehearse job's full report is the PR body: a body handed over is never rewritten.
  open = '[{"number": 7}]\n';
  calls.length = 0;
  const bodyFile = join(r.clone, "body.md");
  writeFileSync(bodyFile, "## Upstream sync rehearsal: v0.2.0\n\nFULL REPORT FROM THE REHEARSE JOB\n");
  const second = rehearse({ ...options, publish: true, bodyFile });
  assert.equal(second.publish.commit, first.publish.commit, "nothing changed, nothing new is pushed");
  assert.equal(second.publish.pullRequest, "updated #7");
  assert.deepEqual(calls.map((args) => args.slice(0, 5)), [["pr", "list", "--repo", REPOSITORY, "--head"], ["pr", "edit", "--repo", REPOSITORY, "7"]]);
  assert.equal(readFileSync(bodyFile, "utf8"), "## Upstream sync rehearsal: v0.2.0\n\nFULL REPORT FROM THE REHEARSE JOB\n");

  // A branch someone advanced by hand is never overwritten.
  git(r.clone, "fetch", "--quiet", "origin");
  git(r.clone, "checkout", "--quiet", "-b", "manual", "origin/sync/upstream-v0.2.0");
  git(r.clone, "commit", "--quiet", "--allow-empty", "-m", "manual resolution");
  git(r.clone, "push", "--quiet", "origin", "manual:sync/upstream-v0.2.0");
  const third = rehearse({ ...options, publish: true });
  assert.equal(third.publish.pushed, false);
  assert.ok(third.publish.note.includes("left untouched"), third.publish.note);
  assert.equal(heads(r)["sync/upstream-v0.2.0"], git(r.clone, "rev-parse", "manual").trim());
  assert.equal(third.upstreamBranch.pushed, false, "upstream was already at the release");
});

test("publishing a heavy sync moves upstream and opens no draft PR", (t) => {
  const r = remotes(t, { next: { "README.md": "upstream 2\n" } });
  const run = () => {
    throw new Error("gh must not be called");
  };
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, publish: true, run, repository: REPOSITORY });
  assert.deepEqual([report.channel, report.publishable, report.publish, report.upstreamBranch.pushed], ["heavy", false, null, true]);
  assert.equal(heads(r).upstream, r.sha(REF), "the branch follows the release even though the sync needs a person");
  assert.deepEqual(Object.keys(heads(r)).sort(), ["main", "upstream"], "no sync branch without a publishable merge");
  assert.ok(renderReport(report).includes("`upstream` branch: fast-forwarded to this release"));
});

/** Move the fork's `upstream` branch to v0.2.0, as an earlier rehearsal would have. */
const advanceUpstream = (r) => {
  git(r.clone, "push", "--quiet", "origin", `v0.2.0:upstream`);
  git(r.clone, "fetch", "--quiet", "origin");
};

test("a release that does not descend from upstream leaves the branch alone, without failing the run", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  advanceUpstream(r);
  // An older line of history tried by hand: forked from the base, not containing the current upstream tip.
  git(r.official, "checkout", "--quiet", "-b", "archive", "v0.1.0");
  commit(r.official, "older line", { "docs/archive.txt": "archive\n" });
  const archive = git(r.official, "rev-parse", "HEAD").trim();
  git(r.official, "checkout", "--quiet", "main");
  assert.equal(fastForwardable(r.clone, archive), false);
  assert.equal(fastForwardable(r.clone, r.sha("v0.2.0")), false, "already there");
  const report = rehearse({ cwd: r.clone, official: r.official, ref: archive, rules: RULES, publish: true, run: () => "[]\n", repository: REPOSITORY });
  assert.equal(report.upstreamBranch.pushed, false);
  assert.ok(report.upstreamBranch.note.includes("does not descend from upstream"), report.upstreamBranch.note);
  assert.equal(heads(r).upstream, r.sha("v0.2.0"), "upstream stays where it is");
  assert.equal(report.publish.pushed, true, "the draft PR does not depend on the branch");
  assert.ok(renderReport(report).includes(report.upstreamBranch.note));
});

test("publishing generated-only conflicts keeps the fork copy and says so", (t) => {
  const r = remotes(t, { next: { "pnpm-lock.yaml": "lock 2\n" }, fork: { "pnpm-lock.yaml": "lock fork\n" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, publish: true, run: () => "[]\n", repository: REPOSITORY });
  assert.equal(report.publish.pushed, true);
  assert.equal(git(r.clone, "show", `${report.publish.commit}:pnpm-lock.yaml`), "lock fork\n");
  assert.ok(git(r.clone, "log", "-1", "--format=%B", report.publish.commit).includes("Conflicts in generated files keep the fork copy"));
});

test("publishing refuses the official repository and a fork it cannot name", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  const official = "https://github.com/multica-ai/multica.git";
  git(r.clone, "remote", "set-url", "--push", "origin", "git@github.com:multica-ai/multica.git");
  assert.throws(() => rehearse({ cwd: r.clone, official, ref: r.sha(REF), fetch: false, rules: RULES, publish: true, run: () => "[]\n", repository: REPOSITORY }), says("refusing to publish"));
  git(r.clone, "remote", "set-url", "--push", "origin", r.origin);
  assert.equal(Object.keys(heads(r)).length, 2, "refused before anything moved");

  // origin is a local path and neither the option nor GITHUB_REPOSITORY names a repository.
  delete process.env.GITHUB_REPOSITORY;
  assert.throws(() => rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, publish: true, run: () => "[]\n" }), says("cannot tell which repository"));
  assert.equal(Object.keys(heads(r)).length, 2, "nothing is pushed before the destination is known");
  process.env.GITHUB_REPOSITORY = REPOSITORY;
  const named = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, publish: true, run: () => "[]\n" });
  assert.equal(named.publish.pushed, true);
  delete process.env.GITHUB_REPOSITORY;
});

test("the CLI exports what the workflow's jobs decide on", (t) => {
  const dir = tempDir(t);
  let count = 0;
  // The single-line outputs; the multi-line `summary` is not needed here.
  const outputs = (r, ref) => {
    const file = join(dir, `outputs-${count++}.txt`);
    const result = spawnSync(process.execPath, [script, "--official", r.official, "--ref", ref, "--github-output", file], { cwd: r.clone, env: process.env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(readFileSync(file, "utf8").split("\n").flatMap((line) => {
      const at = line.indexOf("=");
      return at > 0 && !line.startsWith(" ") ? [[line.slice(0, at), line.slice(at + 1)]] : [];
    }));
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
  advanceUpstream(archive);
  git(archive.official, "checkout", "--quiet", "-b", "archive", "v0.1.0");
  commit(archive.official, "older line", { "docs/archive.txt": "archive\n" });
  const old = outputs(archive, git(archive.official, "rev-parse", "HEAD").trim());
  assert.deepEqual([old.status, old.publish, old.upstream, old.label], ["rehearsed", "true", "false", old.sha.slice(0, 12)]);

  const current = outputs(archive, "v0.1.0");
  assert.deepEqual([current.status, current.publish, current.upstream, current.channel], ["up-to-date", "false", "false", "light"]);
});

test("the base branch must resolve", (t) => {
  const r = remotes(t);
  assert.throws(() => rehearse({ cwd: r.clone, official: r.official, ref: REF, base: "nope", rules: RULES, gates: () => [] }), says("does not resolve"));
  assert.throws(() => rehearse({ cwd: r.clone, official: r.official, ref: "missing-ref", rules: RULES, gates: () => [] }), says("cannot resolve"));
  assert.equal(git(r.clone, "worktree", "list").trim().split("\n").length, 1);
});
