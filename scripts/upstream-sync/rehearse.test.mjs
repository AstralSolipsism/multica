import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { classifyConflicts, isGenerated, rehearse, renderReport, resolveRef, runGates, trialMerge } from "./rehearse.mjs";
import { commit, git, remotes, RULES, write } from "./fixture.mjs";

const REF = "v0.2.0";
const says = (text) => (error) => error.message.includes(text);
const node = (code) => ({ id: "probe", title: `node -e ${code}`, command: [process.execPath, "-e", code], cwd: process.cwd() });
const codes = (report, id) => report.review.checks.find((check) => check.id === id).findings.map((entry) => entry.code);

test("a clean upstream release rehearses as the light channel and leaves no worktree behind", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n", "docs/shot.png": "png" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [node("process.exit(0)")] });
  assert.equal(report.status, "rehearsed");
  assert.equal(report.channel, "light");
  assert.equal(report.publishable, true);
  assert.deepEqual(report.conflicts, []);
  assert.equal(report.review.ok, true);
  assert.deepEqual(codes(report, "brand-assets"), ["brand-asset-reviewed"]);
  assert.deepEqual(report.review.delta, { commits: 1, files: 2, migrations: { added: [], modified: [], removed: [] } });
  assert.deepEqual(report.gates.map((gate) => gate.status), ["pass"]);
  assert.equal(report.publish, null);
  // The trial merge is read through git; the merged worktree is gone afterwards.
  assert.equal(git(r.clone, "show", `${report.review.head}:docs/new.txt`), "new\n");
  assert.equal(git(r.clone, "worktree", "list").trim().split("\n").length, 1);
  const summary = renderReport(report);
  for (const expected of ["## Upstream sync rehearsal: v0.2.0", "Channel: **light**", "Conflicts: 0 paths", "| node -e process.exit(0) | pass |", "### Existing gates on the merged tree"]) {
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
  assert.equal(redraw.publishable, true);
  assert.deepEqual(codes(redraw, "brand-assets"), ["brand-asset-changed-upstream"]);
  assert.equal(git(r.clone, "show", `${redraw.review.head}:assets/logo.svg`), "<svg>labrastro</svg>\n");
});

test("conflicts outside generated files block publishing; generated-only conflicts stay publishable but heavy", (t) => {
  const r = remotes(t, { next: { "README.md": "upstream 2\n", "pnpm-lock.yaml": "lock 2\n" }, fork: { "pnpm-lock.yaml": "lock fork\n" } });
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, gates: () => [] });
  assert.equal(report.publishable, false);
  assert.equal(report.channel, "heavy");
  assert.equal(report.gates, null, "existing gates do not run on conflict markers");
  assert.deepEqual(report.conflictClasses, { migrations: [], brandAssets: [], thinPlugs: ["README.md"], generated: ["pnpm-lock.yaml"], other: [] });
  assert.deepEqual(codes(report, "thin-plugs").filter((code) => code === "plug-conflicted").length, 1);
});

test("a ref the fork already contains is up to date: no trial merge, nothing to publish", (t) => {
  const r = remotes(t);
  const report = rehearse({ cwd: r.clone, official: r.official, ref: "v0.1.0", rules: RULES, gates: () => [], publish: true, run: () => "[]\n" });
  assert.deepEqual([report.status, report.channel, report.publish, report.review], ["up-to-date", "light", null, null]);
  assert.equal(renderReport(report), "## Upstream sync rehearsal: v0.1.0\n\n- `v0.1.0` at `PLACEHOLDER` is already contained in the fork base; nothing to merge or publish.\n".replace("PLACEHOLDER", r.sha("v0.1.0").slice(0, 12)));
  assert.equal(git(r.clone, "ls-remote", "--heads", "origin").trim().split("\n").length, 2, "neither upstream nor a sync branch moved");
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
  assert.ok(git(r.clone, "for-each-ref", "--format=%(refname)", "refs/upstream-sync/").includes(`refs/upstream-sync/tags/v0.2.0`));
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

test("publishing fast-forwards upstream, pushes a reproducible sync branch and creates the draft PR once", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  const calls = [];
  let open = "[]\n";
  const run = (args) => {
    calls.push(args);
    if (args[1] === "list") return open;
    return "https://github.com/fork/multica/pull/7\n";
  };
  const options = { cwd: r.clone, official: r.official, ref: REF, rules: RULES, run };
  const first = rehearse({ ...options, publish: true });
  assert.equal(first.publish.pushed, true);
  assert.equal(first.publish.branch, "sync/upstream-v0.2.0");
  assert.equal(first.publish.pullRequest, "created https://github.com/fork/multica/pull/7");
  assert.deepEqual(calls.map((args) => args.slice(0, 2)), [["pr", "list"], ["pr", "create"]]);
  assert.equal(git(r.clone, "ls-remote", "--heads", "origin", "upstream").split("\t")[0], r.sha("v0.2.0"), "upstream fast-forwarded");
  const pushed = git(r.clone, "ls-remote", "--heads", "origin", "sync/upstream-v0.2.0").split("\t")[0];
  assert.equal(pushed, first.publish.commit);
  const message = git(r.clone, "log", "-1", "--format=%B", pushed);
  assert.ok(message.includes(`Upstream-sync-rehearsal: ${r.sha("v0.2.0")}`), message);
  // A checkout without an identity commits as the Actions bot; an identity in the environment wins, as everywhere in git.
  if (!process.env.GIT_COMMITTER_NAME && !process.env.GIT_AUTHOR_NAME) {
    assert.equal(git(r.clone, "log", "-1", "--format=%cn <%ce>", pushed), "github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>");
  }
  assert.equal(git(r.clone, "log", "-1", "--format=%cI", pushed), git(r.clone, "log", "-1", "--format=%cI", "v0.2.0"), "the commit date is upstream's, so reruns are byte-identical");
  assert.equal(first.review, null, "publishing never reviews or executes the merged tree");

  // A rerun with nothing changed pushes the same commit and only refreshes the PR body.
  open = '[{"number": 7}]\n';
  calls.length = 0;
  const second = rehearse({ ...options, publish: true, bodyFile: join(r.clone, "body.md") });
  assert.equal(second.publish.commit, first.publish.commit);
  assert.equal(second.publish.pullRequest, "updated #7");
  assert.deepEqual(calls.map((args) => args.slice(0, 3)), [["pr", "list", "--head"], ["pr", "edit", "7"]]);
  const body = readFileSync(join(r.clone, "body.md"), "utf8");
  assert.ok(body.includes("CI starts with the next push to this branch"), body);
  assert.ok(body.includes("Channel: **light**"), body);

  // A branch someone advanced by hand is never overwritten.
  git(r.clone, "fetch", "--quiet", "origin");
  git(r.clone, "checkout", "--quiet", "-b", "manual", "origin/sync/upstream-v0.2.0");
  git(r.clone, "commit", "--quiet", "--allow-empty", "-m", "manual resolution");
  git(r.clone, "push", "--quiet", "origin", "manual:sync/upstream-v0.2.0");
  const third = rehearse({ ...options, publish: true });
  assert.equal(third.publish.pushed, false);
  assert.ok(third.publish.note.includes("left untouched"), third.publish.note);
  assert.equal(git(r.clone, "ls-remote", "--heads", "origin", "sync/upstream-v0.2.0").split("\t")[0], git(r.clone, "rev-parse", "manual").trim());
});

test("publishing generated-only conflicts keeps the fork copy and says so", (t) => {
  const r = remotes(t, { next: { "pnpm-lock.yaml": "lock 2\n" }, fork: { "pnpm-lock.yaml": "lock fork\n" } });
  const run = () => "[]\n";
  const report = rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, publish: true, run });
  assert.equal(report.publish.pushed, true);
  assert.equal(git(r.clone, "show", `${report.publish.commit}:pnpm-lock.yaml`), "lock fork\n");
  assert.ok(git(r.clone, "log", "-1", "--format=%B", report.publish.commit).includes("Conflicts in generated files keep the fork copy"));
});

test("publishing refuses the official repository and a non-fast-forward upstream", (t) => {
  const r = remotes(t, { next: { "docs/new.txt": "new\n" } });
  const official = "https://github.com/multica-ai/multica.git";
  git(r.clone, "remote", "set-url", "--push", "origin", "git@github.com:multica-ai/multica.git");
  assert.throws(() => rehearse({ cwd: r.clone, official, ref: r.sha("v0.2.0"), fetch: false, rules: RULES, publish: true, run: () => "[]\n" }), says("refusing to publish"));
  git(r.clone, "remote", "set-url", "--push", "origin", r.origin);

  git(r.clone, "checkout", "--quiet", "-b", "diverged", "v0.2.0");
  git(r.clone, "commit", "--quiet", "--allow-empty", "-m", "not official");
  git(r.clone, "push", "--quiet", "origin", "diverged:upstream");
  assert.throws(() => rehearse({ cwd: r.clone, official: r.official, ref: REF, rules: RULES, publish: true, run: () => "[]\n" }), (error) => error.message.startsWith("git push origin") && error.message.includes("failed"));
  assert.equal(git(r.clone, "ls-remote", "--heads", "origin", "sync/upstream-v0.2.0"), "", "nothing else is published when upstream cannot move");
});

test("the base branch must resolve", (t) => {
  const r = remotes(t);
  assert.throws(() => rehearse({ cwd: r.clone, official: r.official, ref: REF, base: "nope", rules: RULES, gates: () => [] }), says("does not resolve"));
  assert.throws(() => rehearse({ cwd: r.clone, official: r.official, ref: "missing-ref", rules: RULES, gates: () => [] }), says("cannot resolve"));
  assert.equal(git(r.clone, "worktree", "list").trim().split("\n").length, 1);
});
