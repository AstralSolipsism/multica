import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { checkSync, detectSync, mergedUpstream } from "./gate.mjs";
import { ENV, RULES, UPSTREAM_NEXT, commit, git, scenario, tempDir, write } from "./fixture.mjs";

const script = fileURLToPath(new URL("./gate.mjs", import.meta.url));
const CHECKS = ["baseline", "migrations", "incoming-migrations", "thin-plugs", "brand-assets", "gofmt-exceptions", "brand-overlays"];
const review = (s, conflicts = []) => checkSync({ cwd: s.cwd, head: s.head, base: s.base, upstreamRef: s.upstreamRef, ledger: s.ledger, conflicts });
// Error-message matchers; the upstream-sync scripts and tests use no regular expressions.
const says = (text) => (error) => error.message.includes(text);
const codes = (report, id) => report.checks.find((check) => check.id === id).findings.map((entry) => entry.code);
const plugFindings = (report) => report.checks.find((check) => check.id === "thin-plugs").findings.map((entry) => [entry.code, entry.path]);
const statuses = (report) => report.checks.map((check) => [check.id, check.status]);
const GO = "server/migrations/";

const cli = (args, cwd, ledgerFile) => spawnSync(process.execPath, [script, "--ledger", ledgerFile, ...args], { cwd, env: ENV, encoding: "utf8" });

test("a fork already level with upstream reviews clean", (t) => {
  const s = scenario(t);
  // The official repository is asked (it holds no tags): the answer is that there is no newer release.
  const report = checkSync({ cwd: s.cwd, head: "main", base: "main", upstreamRef: "upstream~1", ledger: s.ledger, official: s.cwd });
  assert.equal(report.ok, true);
  assert.deepEqual(statuses(report), CHECKS.map((id) => [id, "info"]));
  assert.deepEqual(report.delta, { commits: 0, files: 0, migrations: { added: [], modified: [], removed: [] } });
});

test("a clean sync lists the migration delta and stays clean", (t) => {
  const report = review(scenario(t));
  assert.equal(report.ok, true);
  assert.deepEqual(statuses(report), CHECKS.map((id) => [id, "info"]));
  assert.deepEqual(report.delta, { commits: 1, files: 3, migrations: { added: ["002_new"], modified: [], removed: [] } });
});

test("migrations: a rewritten, removed or colliding upstream migration fails; the one exception is policed", (t) => {
  const upstreamNext = {
    [`${GO}9500_upstream.up.sql`]: "SELECT 1;\n",
    [`${GO}467_override.up.sql`]: "UPDATE t SET x = 2;\n",
  };
  const report = review(scenario(t, {
    upstreamNext,
    merged: {
      [`${GO}001_init.up.sql`]: "CREATE TABLE a (id bigint);\n",
      [`${GO}001_init.down.sql`]: null,
      // The merge kept the fork's 467 even though upstream changed it.
      [`${GO}467_override.up.sql`]: "-- fork: comments only, never the upstream DML\n",
    },
  }));
  assert.equal(report.ok, false);
  assert.deepEqual(codes(report, "migrations"), [
    "upstream-migration-removed",
    "upstream-migration-rewritten",
    "upstream-migration-in-fork-range",
    "migration-exception-upstream-changed",
  ]);
  assert.deepEqual(report.delta.migrations.added, ["002_new", "9500_upstream"]);
  assert.deepEqual(report.delta.migrations.modified, ["467_override"]);

  // The sync adopted upstream's 467 up SQL: an error on its own, whatever the down file says.
  const adopted = review(scenario(t, { upstreamNext }));
  assert.deepEqual(codes(adopted, "migrations"), ["upstream-migration-in-fork-range", "migration-exception-adopted", "migration-exception-upstream-changed"]);
  assert.ok(codes(adopted, "migrations").includes("migration-exception-adopted") && JSON.stringify(adopted.checks).includes("now carries upstream's 467_override.up.sql; the fork keeps its own"));
  assert.equal(adopted.ok, false);
});

test("migrations: each file of the exception is held to the fork's version, up and down separately", (t) => {
  const upstreamSql = { [`${GO}467_override.up.sql`]: "UPDATE t SET x = 1;\n", [`${GO}467_override.down.sql`]: "SELECT 1;\n" };
  const forkSql = { [`${GO}467_override.up.sql`]: "-- fork: comments only, never the upstream DML\n", [`${GO}467_override.down.sql`]: "-- fork: the down migration is a no-op\nSELECT 1;\n" };
  const codesOf = (merged) => codes(review(scenario(t, { merged })), "migrations");
  assert.deepEqual(codesOf(forkSql), [], "the fork's own version of both files is the steady state");
  assert.deepEqual(codesOf({ ...forkSql, [`${GO}467_override.up.sql`]: upstreamSql[`${GO}467_override.up.sql`] }), ["migration-exception-adopted"]);
  assert.deepEqual(codesOf({ ...forkSql, [`${GO}467_override.down.sql`]: upstreamSql[`${GO}467_override.down.sql`] }), ["migration-exception-adopted"]);
  assert.deepEqual(codesOf({ ...forkSql, [`${GO}467_override.up.sql`]: "UPDATE t SET x = 3;\n" }), ["migration-exception-rewritten"]);
  assert.deepEqual(codesOf({ ...forkSql, [`${GO}467_override.up.sql`]: null }), ["upstream-migration-removed", "migration-exception-removed"]);
  assert.deepEqual(codesOf({ ...forkSql, [`${GO}467_override.down.sql`]: null }), ["upstream-migration-removed", "migration-exception-removed"]);

  // Upstream and the merge both drop a file: whether the controlled file survives is decided by the fork's base, not by what is left to compare.
  const both = (path) => review(scenario(t, { upstreamNext: { [path]: null }, merged: { [path]: null } }));
  for (const path of Object.keys(forkSql)) {
    const dropped = both(path);
    assert.deepEqual(codes(dropped, "migrations"), ["migration-exception-removed"], path);
    assert.equal(dropped.ok, false);
    assert.ok(dropped.checks.find((check) => check.id === "migrations").findings[0].message.includes(`the fork's ${path.slice(GO.length)} is gone after the sync`));
  }
  // Upstream alone drops it and the fork keeps its file: nothing to report.
  assert.deepEqual(codes(review(scenario(t, { upstreamNext: { [`${GO}467_override.down.sql`]: null }, merged: forkSql })), "migrations"), []);

  // A listed file the fork never had a version of is a ledger error, not a free pass.
  const s = scenario(t);
  git(s.cwd, "checkout", "--quiet", "-b", "lean", "main");
  git(s.cwd, "rm", "--quiet", "--", `${GO}467_override.down.sql`);
  git(s.cwd, "commit", "--quiet", "-m", "the fork never overrode the down file");
  git(s.cwd, "checkout", "--quiet", "-b", "lean-sync", "lean");
  spawnSync("git", ["merge", "--no-commit", "--no-ff", "upstream"], { cwd: s.cwd, env: ENV, stdio: "ignore" });
  commit(s.cwd, "lean sync", { ...UPSTREAM_NEXT, [`${GO}467_override.down.sql`]: upstreamSql[`${GO}467_override.down.sql`] });
  const neverHad = checkSync({ cwd: s.cwd, head: "lean-sync", base: "lean", upstreamRef: "upstream", ledger: s.ledger });
  assert.deepEqual(codes(neverHad, "migrations"), ["migration-exception-without-fork-version"]);
});

test("incoming migrations: foreign keys, grants and a wakeup capture redefinition are risks; comments are not", (t) => {
  const report = review(scenario(t, {
    upstreamNext: {
      [`${GO}003_fk.up.sql`]: "ALTER TABLE b ADD CONSTRAINT b_a FOREIGN KEY (a) REFERENCES a (id);\n",
      [`${GO}003_fk.down.sql`]: "ALTER TABLE b DROP CONSTRAINT b_a;\n",
      [`${GO}004_grant.up.sql`]: "-- GRANT wishes are comments\nREVOKE ALL ON t FROM PUBLIC;\nGRANT SELECT ON t TO app;\n",
      [`${GO}005_wakeup.up.sql`]: "CREATE OR REPLACE FUNCTION public.capture_issue_wakeup(\n  p_issue uuid\n) RETURNS void AS $$ BEGIN END $$;\n",
      [`${GO}006_plain.up.sql`]: "-- references and GRANT only in comments\nSELECT 1;\n",
      // Whitespace between the name and the parenthesis, tabs and newlines: the Go inventory's rule, token by token.
      [`${GO}007_space.up.sql`]: "create\tfunction\n  capture_issue_wakeup  (p uuid)\nRETURNS void AS $$ BEGIN END $$;\n",
      [`${GO}008_other.up.sql`]: "DROP FUNCTION capture_issue_wakeup (p uuid);\nCREATE FUNCTION capture_issue_wakeup_v2(p uuid) RETURNS void AS $$ BEGIN END $$;\n-- CREATE FUNCTION capture_issue_wakeup(p uuid)\n",
    },
  }));
  assert.deepEqual(codes(report, "incoming-migrations"), ["migration-foreignKey", "migration-permissions", "wakeup-capture-redefined-upstream", "wakeup-capture-redefined-upstream"]);
  assert.deepEqual(report.checks.find((check) => check.id === "incoming-migrations").findings.map((entry) => entry.path.split("/").pop()),
    ["003_fk.up.sql", "004_grant.up.sql", "005_wakeup.up.sql", "007_space.up.sql"]);
  assert.equal(report.ok, true, "risks do not fail the review; they move the sync to the heavy channel");
});

test("thin plugs: lost anchors, restored symbols and residual over budget fail; conflicts defer the measurement", (t) => {
  const anchor = review(scenario(t, { merged: { "host.go": "package host\n\nfunc Upstream() {}\n\nfunc retiredPlug() {}\n" } }));
  assert.deepEqual(plugFindings(anchor), [["plug-anchor-missing", "host.go"], ["plug-retired-symbol-restored", "host.go"], ["plug-host-changed-upstream", "README.md"]]);
  assert.equal(anchor.ok, false);

  const budget = review(scenario(t, { merged: { "host.go": "package host\n\nfunc Upstream() {}\n\nfunc forkPlug() {}\nfunc extra() {}\n" } }));
  assert.deepEqual(plugFindings(budget), [["plug-budget-exceeded", "host.go"], ["plug-host-changed-upstream", "README.md"]]);
  assert.ok(codes(budget, "thin-plugs").includes("plug-budget-exceeded") && JSON.stringify(budget.checks).includes("+3/-0 exceeds the budget +2/-0"));

  const removed = review(scenario(t, { merged: { "host.go": "package host\n\nfunc forkPlug() {}\n" } }));
  assert.deepEqual(plugFindings(removed), [["plug-budget-exceeded", "host.go"], ["plug-host-changed-upstream", "README.md"]]);

  const conflicted = review(scenario(t, { merged: { "host.go": "package host\n<<<<<<< ours\nfunc forkPlug() {}\n=======\n>>>>>>> theirs\n" } }), ["host.go"]);
  assert.deepEqual(plugFindings(conflicted), [["plug-conflicted", "host.go"], ["plug-host-changed-upstream", "README.md"]]);

  const identical = review(scenario(t, { merged: { "README.md": "upstream 2\n" } }));
  assert.deepEqual(plugFindings(identical), [["plug-anchor-missing", "README.md"], ["plug-host-identical", "README.md"]]);
  assert.equal(identical.ok, false, "a plug that vanished is an error, not only a hint");
});

test("thin plugs: upstream editing a permission boundary is a risk and an upstream change is reported", (t) => {
  const report = review(scenario(t, {
    upstreamNext: { "host.go": "package host\n\nfunc Upstream() {}\nfunc UpstreamNew() {}\n" },
    merged: { "host.go": "package host\n\nfunc Upstream() {}\nfunc UpstreamNew() {}\n\nfunc forkPlug() {}\n" },
  }));
  const findings = report.checks.find((check) => check.id === "thin-plugs").findings.filter((entry) => entry.path === "host.go");
  assert.deepEqual(findings.map((entry) => [entry.code, entry.severity]), [["boundary-changed-upstream", "risk"], ["plug-host-changed-upstream", "info"]]);
  assert.equal(report.ok, true);
});

test("brand assets: unregistered upstream images fail; reviewed ones, manifest assets and removals are classified", (t) => {
  const report = review(scenario(t, {
    upstreamNext: {
      "apps/web/public/icons/new.svg": "<svg>star</svg>\n",
      "docs/shot.png": "png",
      "screens/welcome.png": "png",
      "assets/logo.svg": "<svg>upstream redraw</svg>\n",
      "docs/old.png": null,
      // Git quotes a path like this unless asked for raw bytes; a dynamic metadata image draws the mark in code.
      "apps/web/public/icons/标志.svg": "<svg>mark</svg>\n",
      "apps/web/app/opengraph-image.tsx": "export default function Image() {}\n",
      "apps/web/app/opengraph-image.alt.txt": "Multica\n",
    },
  }));
  assert.deepEqual(codes(report, "brand-assets"), [
    "brand-asset-unregistered", "brand-asset-unregistered", "brand-asset-unregistered", "brand-asset-changed-upstream", "brand-asset-removed-upstream",
    "brand-asset-reviewed", "brand-asset-reviewed",
  ]);
  const findings = report.checks.find((check) => check.id === "brand-assets").findings;
  assert.deepEqual(findings.map((entry) => [entry.path, entry.severity]), [
    ["apps/web/app/opengraph-image.tsx", "error"], ["apps/web/public/icons/new.svg", "error"], ["apps/web/public/icons/标志.svg", "error"],
    ["assets/logo.svg", "risk"], ["docs/old.png", "hint"], ["docs/shot.png", "info"], ["screens/welcome.png", "info"],
  ]);
  assert.equal(report.ok, false);

  const removed = review(scenario(t, { upstreamNext: { "assets/logo.svg": null }, merged: { "assets/logo.svg": null } }));
  assert.deepEqual(codes(removed, "brand-assets"), ["brand-asset-removed-upstream"]);
  assert.equal(removed.checks.find((check) => check.id === "brand-assets").findings[0].severity, "error");

  const missing = review(scenario(t, { merged: { "scripts/brand/labrastro-assets.json": null } }));
  assert.deepEqual(codes(missing, "brand-assets"), ["brand-manifest-missing"]);
  assert.equal(missing.ok, false);
});

test("gofmt exceptions: drift fails; a file upstream dropped or the fork edited is a cleanup hint", (t) => {
  const drift = review(scenario(t, { upstreamNext: { "server/example_test.go": "package x\nfunc broken( {\n" } }));
  assert.deepEqual(codes(drift, "gofmt-exceptions"), ["gofmt-exception-drifted"]);
  assert.equal(drift.ok, false);

  const stale = review(scenario(t, { upstreamNext: { "server/example_test.go": null } }));
  assert.deepEqual(codes(stale, "gofmt-exceptions"), ["gofmt-exception-stale"]);
  assert.equal(stale.ok, true);

  const inert = review(scenario(t, { merged: { "server/example_test.go": "package x\n\nfunc broken() {}\n" } }));
  assert.deepEqual(codes(inert, "gofmt-exceptions"), ["gofmt-exception-inert"]);
  assert.equal(inert.ok, true);
});

test("brand overlays: an override whose upstream key disappeared is a hint; fork-only namespaces are ignored", (t) => {
  const report = review(scenario(t, {
    upstreamNext: { "packages/views/locales/en/common.json": `${JSON.stringify({ brand: { name: "Multica" } })}\n` },
    merged: { "packages/views/locales/brand/en.json": `${JSON.stringify({ common: { brand: { name: "Labrastro" }, stale: { key: "z" } }, "fork-ui": { only: "fork" } })}\n` },
  }));
  assert.deepEqual(report.checks.find((check) => check.id === "brand-overlays").findings.map((entry) => [entry.code, entry.message]),
    [["brand-overlay-key-removed-upstream", "common.stale.key no longer exists upstream; drop the override"]]);
  assert.equal(report.ok, true);
});

test("a manual sync PR names its upstream tip in its merge commit, whatever the upstream branch says", (t) => {
  const s = scenario(t);
  // Follow-up commits on top of the merge, and an `upstream` branch still at the old baseline.
  commit(s.cwd, "lockfile", { "pnpm-lock.yaml": "regenerated\n" });
  const tip = git(s.cwd, "rev-parse", "upstream").trim();
  assert.equal(mergedUpstream("main", "sync", "upstream~1", s.cwd), tip);
  assert.equal(mergedUpstream("main", "main", "upstream~1", s.cwd), null);
  const stale = checkSync({ cwd: s.cwd, head: "sync", base: "main", upstreamRef: "upstream~1", ledger: s.ledger });
  assert.equal(stale.upstreamRef, tip, "the merged tip wins over the stale ref");
  assert.deepEqual(stale.delta.migrations.added, ["002_new"]);
  assert.equal(detectSync({ cwd: s.cwd, base: "main", head: "sync", upstreamRef: "upstream~1" }).reason, `sync merges ${tip.slice(0, 12)}`);
  // Fork history merged in, either direction, is not a sync: that parent shares fork commits with the base.
  git(s.cwd, "checkout", "--quiet", "-b", "feature", "main");
  commit(s.cwd, "work", { "work.txt": "x\n" });
  git(s.cwd, "merge", "--quiet", "--no-edit", "main");
  assert.equal(mergedUpstream("main", "feature", "upstream", s.cwd), null);
  git(s.cwd, "checkout", "--quiet", "-b", "integration", "main");
  git(s.cwd, "merge", "--quiet", "--no-edit", "feature");
  assert.equal(mergedUpstream("main", "integration", "upstream", s.cwd), null, "a pull-request merge commit");
  assert.equal(detectSync({ cwd: s.cwd, base: "main", head: "integration", upstreamRef: "upstream" }).sync, false);
});

test("an upstream branch ahead of the head reviews the steady state; only a sync branch or a merged tip is held to it", (t) => {
  const s = scenario(t);
  const tip = git(s.cwd, "rev-parse", "upstream").trim();
  const review = (extra) => checkSync({ cwd: s.cwd, head: "main", base: "main", upstreamRef: "upstream", ledger: s.ledger, ...extra });
  // The upstream branch moved first (the rehearsal fast-forwarded it) and main has not taken the release yet.
  const steady = review();
  assert.equal(steady.ok, true, "a full run on main stays green");
  assert.equal(steady.upstreamRef, git(s.cwd, "rev-parse", "upstream~1").trim(), "reviewed against the merge base");
  assert.deepEqual(steady.delta, { commits: 0, files: 0, migrations: { added: [], modified: [], removed: [] } });

  // The same for an ordinary pull request that touches the gate's own files.
  git(s.cwd, "checkout", "--quiet", "-b", "gate", "main");
  commit(s.cwd, "gate change", { "scripts/upstream-sync/ledger.json": "{}\n" });
  const gate = checkSync({ cwd: s.cwd, head: "gate", base: "main", upstreamRef: "upstream", branch: "feature/gate", ledger: s.ledger });
  assert.equal(gate.ok, true);
  const ledgerFile = join(tempDir(t), "ledger.json");
  writeFileSync(ledgerFile, JSON.stringify(RULES));
  const cliRun = spawnSync(process.execPath, [script, "--ledger", ledgerFile, "check", "--base", "main", "--head", "gate",
    "--upstream-ref", "upstream", "--branch", "feature/gate"], { cwd: s.cwd, env: ENV, encoding: "utf8" });
  assert.equal(cliRun.status, 0, cliRun.stdout + cliRun.stderr);

  // A sync branch is expected to contain the tip, with or without a name that says so.
  assert.equal(review({ branch: "sync/upstream-v9" }).ok, false);
  assert.deepEqual(codes(review({ branch: "sync/upstream-v9" }), "migrations"), ["upstream-migration-removed", "upstream-migration-removed"]);
  assert.equal(review({ containsUpstream: true }).ok, false, "the rehearsal's snapshot is held to the tip it merged");
  const synced = checkSync({ cwd: s.cwd, head: "sync", base: "main", upstreamRef: "upstream", branch: "sync/upstream-v9", ledger: s.ledger });
  assert.equal(synced.upstreamRef, tip);
  assert.equal(synced.ok, true);
  assert.deepEqual(synced.delta.migrations.added, ["002_new"]);
});

test("a release the fork already contains outranks an `upstream` branch left behind, and says so", (t) => {
  const s = scenario(t);
  const tip = git(s.cwd, "rev-parse", "upstream").trim();
  git(s.cwd, "tag", "v0.2.0", "upstream");
  git(s.cwd, "tag", "v0.2.1-rc1", "upstream");
  // The release was merged into main by hand; the `upstream` branch still sits at the fork point.
  git(s.cwd, "checkout", "--quiet", "main");
  git(s.cwd, "merge", "--quiet", "--no-edit", "sync");
  const stale = checkSync({ cwd: s.cwd, head: "main", base: "main", upstreamRef: "upstream~1", ledger: s.ledger, official: s.cwd });
  assert.equal(stale.upstreamRef, tip, "reviewed against the release main carries, not against the stale branch");
  assert.deepEqual(stale.delta.commits, 0);
  assert.equal(stale.ok, true, "the residuals of the release, not of a branch a release behind");
  assert.deepEqual(stale.checks.find((check) => check.id === "baseline").findings, [{
    severity: "hint", code: "upstream-branch-behind", path: "refs/heads/upstream",
    message: `origin/upstream is at ${git(s.cwd, "rev-parse", "upstream~1").trim().slice(0, 12)} while the fork already contains v0.2.0 (${tip.slice(0, 12)}); fast-forward it: git push origin ${tip}:refs/heads/upstream`,
  }]);
  // The branch moved too: nothing to say. A release the fork lacks, or a pre-release, does not count.
  const moved = checkSync({ cwd: s.cwd, head: "main", base: "main", upstreamRef: "upstream", ledger: s.ledger, official: s.cwd });
  assert.equal(moved.upstreamRef, tip);
  assert.deepEqual(moved.checks[0].findings, []);
  // The official repository cannot be asked (the default ledger names none): an error that says so,
  // never "no newer release", which would measure main against a branch that may be behind.
  assert.throws(() => checkSync({ cwd: s.cwd, head: "main", base: "main", upstreamRef: "upstream~1", ledger: s.ledger }),
    (error) => says("the official repository's tags, which cannot be listed: git ls-remote --tags /nonexistent-upstream/official.git failed")(error) && !says("plug-budget")(error));
  // From the command line that is "could not run", with no finding against the head; detect never asks.
  const ledgerFile = join(tempDir(t), "ledger.json");
  writeFileSync(ledgerFile, JSON.stringify(RULES));
  const blind = cli(["check", "--base", "main", "--head", "main", "--upstream-ref", "upstream~1"], s.cwd, ledgerFile);
  assert.equal(blind.status, 2, blind.stdout + blind.stderr);
  assert.ok(blind.stderr.includes("cannot be listed"), blind.stderr);
  assert.equal(blind.stdout, "", "nothing is attributed to a baseline that could not be established");
  const detect = cli(["detect", "--base", "main", "--head", "main", "--upstream-ref", "upstream~1"], s.cwd, ledgerFile);
  assert.deepEqual([detect.status, detect.stdout.trim(), detect.stderr.includes("cannot be listed")], [0, "false", false], "an ordinary change is still decided without the official repository");
});

test("detect: sync branches, merged upstream ancestry and gate changes need the review; ordinary changes do not", (t) => {
  const s = scenario(t);
  const detect = (options) => detectSync({ cwd: s.cwd, base: "main", head: "main", upstreamRef: "upstream", ledger: RULES, ...options });
  assert.equal(detect({}).sync, false);
  assert.equal(detect({ event: "schedule" }).sync, true);
  assert.equal(detect({ branch: "sync/upstream-v9" }).sync, true, "a branch the workflow opened");
  assert.equal(detect({ branch: "sync/OL-1860-v0.17.2" }).sync, true, "a manual sync branch");
  assert.equal(detect({ branch: "feature/sync" }).sync, false);
  assert.equal(detect({ head: "sync" }).sync, true, "sync merges the new upstream commit");
  assert.equal(detect({ head: "main", upstreamRef: "upstream~1" }).sync, false, "that ancestry is already in main");

  git(s.cwd, "checkout", "--quiet", "-b", "feature", "main");
  commit(s.cwd, "ordinary", { "feature.txt": "x\n" });
  assert.equal(detect({ head: "feature" }).sync, false);
  commit(s.cwd, "remove host", { "host.go": null });
  assert.equal(detect({ head: "feature" }).reason, "changes managed hosts: host.go");
  assert.equal(detect({ head: "feature", ledger: { ...RULES, thinPlugs: [] } }).sync, false);
  git(s.cwd, "checkout", "--quiet", "-b", "gate", "main");
  commit(s.cwd, "gate change", { "scripts/upstream-sync/ledger.json": "{}\n" });
  assert.equal(detect({ head: "gate" }).reason, "changes the sync gate: scripts/upstream-sync/ledger.json");

  assert.throws(() => detectSync({ cwd: s.cwd, base: "main", head: "main", upstreamRef: "missing-ref" }), says("does not resolve"));
  // A base that does not resolve is a broken run on any branch, a sync branch included: never "ordinary change", never a silent skip.
  assert.throws(() => detect({ base: "origin/", branch: "sync/upstream-v9" }), says("base or head does not resolve: base=origin/"));
  assert.throws(() => detect({ head: "nope" }), says("does not resolve"));
});

test("the CLI answers detect in one line and writes the review as JSON", (t) => {
  const s = scenario(t);
  const ledgerFile = join(s.cwd, "ledger.json");
  writeFileSync(ledgerFile, JSON.stringify(RULES));
  const run = (...args) => cli(args, s.cwd, ledgerFile);
  const detect = run("detect", "--base", "main", "--head", "sync", "--upstream-ref", "upstream");
  assert.equal(detect.status, 0, detect.stderr);
  assert.equal(detect.stdout, "true\n");
  assert.equal(run("detect", "--base", "main", "--head", "main", "--upstream-ref", "upstream").stdout, "false\n");
  // A push that creates a branch reports a zero parent SHA; there is nothing to compare then.
  assert.equal(run("detect", "--base", "0".repeat(40), "--head", "main", "--upstream-ref", "upstream").stdout, "false\n");

  const out = join(tempDir(t), "report.json");
  const clean = run("check", "--base", "main", "--head", "sync", "--upstream-ref", "upstream", "--json", out);
  assert.equal(clean.status, 0, clean.stderr);
  assert.ok(clean.stdout.includes("1 upstream commit(s), 3 changed path(s), migrations +1/~0/-0"));
  const report = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(report.ok, true);
  assert.equal(report.delta.migrations.added[0], "002_new");

  write(s.cwd, { [`${GO}001_init.up.sql`]: "CREATE TABLE a (id bigint);\n" });
  git(s.cwd, "add", "-A");
  git(s.cwd, "commit", "--quiet", "-m", "rewritten");
  const failed = run("check", "--base", "main", "--head", "sync", "--upstream-ref", "upstream");
  assert.equal(failed.status, 1);
  assert.ok(failed.stdout.includes("error server/migrations/001_init.up.sql: differs from upstream"), failed.stdout);

  assert.equal(run("check", "--base", "missing", "--head", "sync", "--upstream-ref", "upstream").status, 2);
  assert.equal(run("bogus").status, 2);
  // A broken base fails detection loudly and prints no answer; a flag without a value is a usage error.
  const broken = run("detect", "--base", "origin/", "--head", "sync", "--branch", "sync/upstream-v9");
  assert.deepEqual([broken.status, broken.stdout], [2, ""]);
  assert.ok(broken.stderr.includes("does not resolve"));
  assert.deepEqual([run("check", "--base").status, run("check", "--base", "--head", "sync").status], [2, 2]);
  assert.ok(run("check", "--base", "--head", "sync").stderr.includes("--base needs a value"));
});
