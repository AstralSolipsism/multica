import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ENV, RULES, commit, git, scenario } from "./fixture.mjs";

// The CI job's two steps, run exactly as .github/workflows/ci.yml runs them:
// the detection script, then the review when it says so. The scripts are
// copied into the fixture repository with the fixture's ledger, so the step
// command is the workflow's own relative path.
const here = dirname(fileURLToPath(import.meta.url));
const DETECT = "bash scripts/upstream-sync/ci-detect.sh >>";

function job(t) {
  const s = scenario(t);
  // The job's refs: the base branch and the `upstream` branch as fetched from origin.
  git(s.cwd, "update-ref", "refs/remotes/origin/main", "main");
  git(s.cwd, "update-ref", "refs/remotes/origin/upstream", "upstream");
  // Installed before each run: a commit or a checkout in the test can take the copies along.
  const script = join(s.cwd, "scripts/upstream-sync/ci-detect.sh");
  const install = () => {
    const target = join(s.cwd, "scripts/upstream-sync");
    mkdirSync(target, { recursive: true });
    for (const name of ["ci-detect.sh", "gate.mjs", "git.mjs"]) cpSync(join(here, name), join(target, name));
    cpSync(join(here, "..", "check-migration-numbers.mjs"), join(s.cwd, "scripts", "check-migration-numbers.mjs"));
    writeFileSync(join(target, "ledger.json"), JSON.stringify(RULES));
  };
  return {
    ...s,
    /** Both steps; `output` stands for the step's `>> "$GITHUB_OUTPUT"`. */
    run({ base, head, branch, event = "pull_request" }) {
      if (!existsSync(script)) install();
      const output = join(s.cwd, "output.txt");
      writeFileSync(output, "");
      const detect = spawnSync("bash", ["-c", `${DETECT} output.txt`], { cwd: s.cwd, env: { ...ENV, BASE: base, HEAD: head, BRANCH: branch, EVENT_NAME: event }, encoding: "utf8" });
      const answer = read(output).split("\n").find((line) => line.startsWith("run="))?.slice("run=".length);
      if (detect.status !== 0 || answer !== "true") return { detect, answer, review: null };
      const review = spawnSync("bash", ["-c", 'node scripts/upstream-sync/gate.mjs check --base "$BASE" --head "$HEAD" --branch "$BRANCH"'],
        { cwd: s.cwd, env: { ...ENV, BASE: base, HEAD: head, BRANCH: branch }, encoding: "utf8" });
      return { detect, answer, review };
    },
  };
}
const read = (file) => spawnSync("cat", [file], { encoding: "utf8" }).stdout;

test("an ordinary change is detected as none and skips the review; a full run reviews it", (t) => {
  const s = job(t);
  git(s.cwd, "checkout", "--quiet", "-b", "feature/x", "main");
  commit(s.cwd, "ordinary", { "feature.txt": "x\n" });
  const ordinary = s.run({ base: "origin/main", head: "feature/x", branch: "feature/x" });
  assert.equal(ordinary.detect.status, 0, ordinary.detect.stderr);
  assert.equal(ordinary.detect.stdout, "");
  assert.equal(ordinary.answer, "false");
  assert.equal(ordinary.review, null);

  const full = s.run({ base: "origin/main", head: "main", branch: "main", event: "schedule" });
  assert.equal(full.answer, "true");
  assert.equal(full.review.status, 0, full.review.stdout);
});

test("a managed host alone triggers the review on an ordinary branch", (t) => {
  const s = job(t);
  git(s.cwd, "checkout", "--quiet", "-b", "feature/x", "main");
  commit(s.cwd, "break a managed host", { "host.go": "package host\n\nfunc Upstream() {}\n\nfunc other() {}\n// growth\n" });
  const managed = s.run({ base: "origin/main", head: "feature/x", branch: "feature/x" });
  assert.ok(managed.detect.stderr.includes("changes managed hosts: host.go"));
  assert.equal(managed.answer, "true");
  assert.equal(managed.review.status, 1);
  assert.ok(managed.review.stdout.includes("anchor not found"));
  assert.ok(managed.review.stdout.includes("exceeds the budget"));
});

test("a sync branch, a change to the gate's files and a merged upstream tip all force the review, and the review's verdict is the step's", (t) => {
  const s = job(t);
  // A clean sync branch: reviewed, and passes.
  const clean = s.run({ base: "origin/main", head: "sync", branch: "sync/upstream-v9" });
  assert.equal(clean.answer, "true");
  assert.equal(clean.review.status, 0, clean.review.stdout);

  // A manual sync PR: an ordinary branch name, but its merge commit names the upstream tip.
  git(s.cwd, "checkout", "--quiet", "-b", "manual-sync", "main");
  const merge = spawnSync("git", ["merge", "--no-commit", "--no-ff", "upstream"], { cwd: s.cwd, env: ENV, stdio: "ignore" });
  assert.ok(merge.status === 0 || merge.status === 1);
  commit(s.cwd, "manual sync", { "README.md": "upstream 2\nfork notes\n" });
  const manual = s.run({ base: "origin/main", head: "manual-sync", branch: "manual-sync" });
  assert.equal(manual.answer, "true", "the merge brings upstream ancestry the base lacks");
  assert.equal(manual.review.status, 0, manual.review.stdout);

  // The workflow's branch with an upstream migration rewritten behind it: the review step fails.
  git(s.cwd, "checkout", "--quiet", "sync");
  commit(s.cwd, "rewritten", { "server/migrations/001_init.up.sql": "CREATE TABLE a (id bigint);\n" });
  const broken = s.run({ base: "origin/main", head: "sync", branch: "sync/upstream-v9" });
  assert.equal(broken.answer, "true");
  assert.equal(broken.review.status, 1);
  assert.ok(broken.review.stdout.includes("error server/migrations/001_init.up.sql: differs from upstream"), broken.review.stdout);

  // Any change to the gate's own files.
  git(s.cwd, "checkout", "--quiet", "-b", "gate", "main");
  commit(s.cwd, "gate change", { "scripts/brand/policy.json": "{}\n" });
  const gate = s.run({ base: "origin/main", head: "gate", branch: "gate" });
  assert.equal(gate.answer, "true");
  assert.equal(gate.review.status, 0, gate.review.stdout);
});

test("a base that does not resolve fails the detection step and writes no answer, on any branch", (t) => {
  const s = job(t);
  for (const branch of ["feature/x", "sync/upstream-v9"]) {
    const broken = s.run({ base: "origin/", head: "main", branch });
    assert.notEqual(broken.detect.status, 0, branch);
    assert.equal(broken.answer, undefined, "no `run=` line reaches $GITHUB_OUTPUT");
    assert.ok(broken.detect.stderr.includes("::error title=Upstream sync detection failed"), broken.detect.stderr);
    assert.ok(broken.detect.stderr.includes("does not resolve"), broken.detect.stderr);
    assert.equal(broken.review, null);
  }
  const missing = s.run({ base: "origin/main", head: "no-such-commit", branch: "feature/x" });
  assert.notEqual(missing.detect.status, 0);
  assert.equal(missing.answer, undefined);
});
