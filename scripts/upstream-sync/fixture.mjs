// Synthetic fork/upstream histories for the upstream-sync tests. `upstream`
// holds the official history, `main` the fork as forked from `upstream~1`, and
// `sync` the tree a sync would produce: `main` plus the upstream changes plus
// whatever the test says the merge resulted in.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "upstream-sync test", GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "upstream-sync test", GIT_COMMITTER_EMAIL: "test@example.invalid",
};
delete ENV.GITHUB_ACTIONS;

export const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
export const sha256 = (content) => createHash("sha256").update(content).digest("hex");

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "upstream-sync-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Apply `{ path: content }`; null deletes the path. */
export function write(dir, changes) {
  for (const [path, content] of Object.entries(changes)) {
    if (content === null) {
      rmSync(join(dir, path), { force: true });
      continue;
    }
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

export function commit(dir, message, changes) {
  write(dir, changes);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "--allow-empty", "-m", message);
}

const UNFORMATTED = "package x\nfunc broken(\n";
const json = (value) => `${JSON.stringify(value, null, 1)}\n`;
const gofmtExceptions = (dir) => {
  write(dir, { "server/example_test.go": UNFORMATTED });
  return `# Unmodified upstream originals.\n\n${git(dir, "hash-object", "--no-filters", "server/example_test.go").trim()} server/example_test.go\n`;
};

export const UPSTREAM_BASE = {
  "README.md": "upstream\n",
  "server/migrations/001_init.up.sql": "CREATE TABLE a (id int);\n",
  "server/migrations/001_init.down.sql": "DROP TABLE a;\n",
  "server/migrations/467_override.up.sql": "UPDATE t SET x = 1;\n",
  "server/migrations/467_override.down.sql": "SELECT 1;\n",
  "host.go": "package host\n\nfunc Upstream() {}\n",
  "assets/logo.svg": "<svg>upstream</svg>\n",
  "docs/old.png": "png",
  "server/pkg/db/generated/chat.sql.go": "// upstream 1\n",
  "packages/views/locales/en/common.json": json({ brand: { name: "Multica" }, stale: { key: "x" } }),
};

export const UPSTREAM_NEXT = {
  "README.md": "upstream 2\n",
  "server/migrations/002_new.up.sql": "CREATE INDEX t_x ON t (x);\n",
  "server/migrations/002_new.down.sql": "DROP INDEX t_x;\n",
};

/** The fork's reviewed plugs, exception and brand overlay. */
export const forkChanges = (dir) => ({
  ".gitattributes": "assets/logo.svg merge=labrastro-brand\n",
  "README.md": "upstream\nfork notes\n",
  "host.go": "package host\n\nfunc Upstream() {}\n\nfunc forkPlug() {}\n",
  "server/migrations/467_override.up.sql": "-- fork: comments only, never the upstream DML\n",
  "server/migrations/467_override.down.sql": "-- fork: the down migration is a no-op\nSELECT 1;\n",
  "assets/logo.svg": "<svg>labrastro</svg>\n",
  "scripts/brand/labrastro-assets.json": json({ assets: { "assets/logo.svg": sha256("<svg>labrastro</svg>\n") } }),
  "scripts/gofmt-upstream-exceptions.txt": gofmtExceptions(dir),
  "packages/views/locales/brand/en.json": json({ common: { brand: { name: "Labrastro" }, stale: { key: "z" } } }),
});

/** A ledger scaled down to the fixture files. */
export const RULES = {
  fork: "fork/multica",
  syncBranchPrefix: "sync/",
  draftBranchPrefix: "sync/upstream-",
  gatePaths: ["scripts/upstream-sync/", "scripts/brand/"],
  thinPlugs: [
    { path: "host.go", purpose: "host with a permission boundary", anchors: ["forkPlug()"], absent: ["retiredPlug("], maxAdded: 2, maxRemoved: 0, risk: "permissions" },
    { path: "README.md", purpose: "plain upstream file", anchors: ["fork notes"], maxAdded: 1, maxRemoved: 0 },
  ],
  migrationExceptions: ["467_override"],
  forkMigrationRange: 9001,
  wakeupCapture: { function: "capture_issue_wakeup" },
  goTests: [{ id: "wakeup-capture", package: "./internal/migrations", test: "TestWakeup" }],
  brand: {
    manifest: "scripts/brand/labrastro-assets.json",
    assetSuffixes: [".svg", ".png"],
    metadataFiles: ["opengraph-image"],
    metadataCode: [".ts", ".tsx"],
    nonBrandAssets: { "docs/shot.png": "documentation screenshot", "screens/": "reviewed directory" },
    overlays: [{ overlay: "packages/views/locales/brand", source: "packages/views/locales" }],
  },
  gofmtExceptions: "scripts/gofmt-upstream-exceptions.txt",
  generatedPaths: ["pnpm-lock.yaml"],
  riskSignals: { foreignKey: ["FOREIGN KEY", " REFERENCES "], permissions: ["GRANT "] },
};

/**
 * Build the three branches. `upstreamNext` and `merged` extend the defaults:
 * what upstream changes next, and what the sync tree holds beyond upstream's
 * own changes (a resolution, a lost plug, an extra line).
 */
export function scenario(t, { upstreamNext = {}, merged = {} } = {}) {
  const dir = tempDir(t);
  git(dir, "init", "--quiet", "-b", "upstream");
  write(dir, UPSTREAM_BASE);
  write(dir, { "server/example_test.go": UNFORMATTED });
  commit(dir, "upstream base", {});
  git(dir, "branch", "main");
  commit(dir, "upstream next", { ...UPSTREAM_NEXT, ...upstreamNext });
  git(dir, "checkout", "--quiet", "main");
  commit(dir, "fork", forkChanges(dir));
  // `sync` is a real merge commit (main + upstream) whose tree is whatever the
  // test resolves; by default upstream's changes plus the fork's README line.
  git(dir, "checkout", "--quiet", "-b", "sync", "main");
  const merge = spawnSync("git", ["merge", "--no-commit", "--no-ff", "upstream"], { cwd: dir, env: ENV, stdio: "ignore" });
  assert.ok(merge.status === 0 || merge.status === 1, `git merge exited ${merge.status}`);
  commit(dir, "sync", { ...UPSTREAM_NEXT, ...upstreamNext, "README.md": "upstream 2\nfork notes\n", ...merged });
  return { cwd: dir, head: "sync", base: "main", upstreamRef: "upstream", ledger: RULES };
}

/** The fork as the tests name it on GitHub; `url.insteadOf` routes it to the local bare repository. */
export const FORK_URL = "https://github.com/fork/multica.git";

/**
 * The rehearsal's three repositories: an `official` working repository with
 * the release tags, a bare `origin` holding the fork (`main` and `upstream`,
 * both at the fork point) and a `clone` of it whose `origin` carries the
 * fork's GitHub URL, as a real checkout does.
 */
export function remotes(t, { next = {}, fork = {} } = {}) {
  const dir = tempDir(t);
  const official = join(dir, "official");
  const origin = `${join(dir, "origin.git")}`;
  const clone = join(dir, "clone");
  const push = (cwd, ...refs) => git(cwd, "push", "--quiet", "origin", ...refs);

  git(dir, "init", "--quiet", "-b", "main", official);
  // Like GitHub, hand out a commit that is reachable but on no default branch or tag.
  git(official, "config", "uploadpack.allowReachableSHA1InWant", "true");
  write(official, UPSTREAM_BASE);
  commit(official, "base", { "server/example_test.go": UNFORMATTED });
  git(official, "tag", "v0.1.0");
  git(official, "tag", "docs-latest");
  commit(official, "next", next);
  git(official, "tag", "v0.2.0");
  git(official, "tag", "v0.2.1-rc1");
  git(official, "branch", "feature/preview");
  git(dir, "init", "--quiet", "--bare", origin);

  git(dir, "clone", "--quiet", official, clone);
  git(clone, "checkout", "--quiet", "-B", "main", "v0.1.0");
  commit(clone, "fork", { ...forkChanges(clone), ...fork });
  git(clone, "branch", "upstream", "v0.1.0");
  git(clone, "remote", "remove", "origin");
  git(clone, "remote", "add", "origin", FORK_URL);
  git(clone, "config", `url.${origin}.insteadOf`, FORK_URL);
  push(clone, "main", "upstream");
  git(clone, "fetch", "--quiet", "origin");
  git(clone, "branch", "--set-upstream-to=origin/main", "main");
  return { clone, official, origin, sha: (ref) => git(clone, "rev-parse", ref).trim() };
}
