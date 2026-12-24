// Tests for the Web candidate build entry. The Next.js build itself is not
// run here; assembly, freshness, version-proof and assetPrefix checks run
// against fixture standalone trees in a temp dir.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PRODUCTION_ASSET_PREFIX } from "./check-release.mjs";
import {
  assembleWebCandidate,
  buildWebStandalone,
  verifyStandaloneBuild,
  webArchiveName,
} from "./build-candidate-web.mjs";

const TAG = "v0.4.43-labrastro.2";
const VERSION = "0.4.43-labrastro.2";
const SHA = "b".repeat(40);
const REQUIRED_SERVER_FILES = join(".next", "standalone", "apps", "web", ".next", "required-server-files.json");

function metadata() {
  return {
    repository: "AstralSolipsism/multica",
    tag: TAG,
    version: VERSION,
    commit: SHA,
    mode: "candidate",
    tag_exists: true,
    artifact_dir: `dist/candidate/${TAG}`,
  };
}

function fixture(t, { version = VERSION, buildId = "probe-build-id", clientVersion = version, assetPrefix = PRODUCTION_ASSET_PREFIX } = {}) {
  const root = mkdtempSync(join(tmpdir(), "web-candidate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const webRoot = join(root, "apps", "web");
  const nextDir = join(webRoot, ".next");
  const standalone = join(nextDir, "standalone", "apps", "web");
  mkdirSync(standalone, { recursive: true });
  writeFileSync(join(standalone, "server.js"), `// ${version}\n`);
  mkdirSync(join(nextDir, "standalone", "apps", "web", ".next", "server"), {
    recursive: true,
  });
  // Next's own serialized build config, the assetPrefix proof every entry reads.
  writeFileSync(join(webRoot, REQUIRED_SERVER_FILES),
    `${JSON.stringify({ version: 1, config: { assetPrefix, distDir: ".next" } })}\n`);
  writeFileSync(
    join(nextDir, "standalone", "apps", "web", ".next", "server", "chunk.js"),
    `exports.appVersion="${version}";\n`,
  );
  mkdirSync(join(nextDir, "static", "chunks"), { recursive: true });
  writeFileSync(
    join(nextDir, "static", "chunks", "layout.js"),
    `globalThis.appVersion="${clientVersion}";\n`,
  );
  writeFileSync(join(nextDir, "BUILD_ID"), `${buildId}\n`);
  mkdirSync(join(webRoot, "public"), { recursive: true });
  writeFileSync(join(webRoot, "public", "favicon.ico"), "icon");
  return { root, webRoot, artifactDir: join(root, "candidate") };
}

test("archive name follows the contract", () => {
  assert.equal(
    webArchiveName(VERSION),
    "labrastro-web-0.4.43-labrastro.2-linux-amd64-node-standalone.tar.gz",
  );
});

test("verifyStandaloneBuild accepts output carrying the candidate version and asset prefix", t => {
  const { webRoot } = fixture(t);
  const result = verifyStandaloneBuild(webRoot, { version: VERSION, assetPrefix: PRODUCTION_ASSET_PREFIX });
  assert.equal(result.buildId, "probe-build-id");
  assert.equal(result.assetPrefix, PRODUCTION_ASSET_PREFIX);
});

test("verifyStandaloneBuild rejects output whose compiled assetPrefix is not the candidate's", t => {
  const verify = (t, options) => {
    const { webRoot } = fixture(t, options);
    return () => verifyStandaloneBuild(webRoot, { version: VERSION, assetPrefix: PRODUCTION_ASSET_PREFIX });
  };
  // A production candidate that fell back to same-origin assets.
  const differs = "differs from the candidate NEXT_ASSET_PREFIX \"https://static.outlune.com\"";
  assert.throws(verify(t, { assetPrefix: "" }), { message: `[build-candidate-web] built assetPrefix "" ${differs}` });
  assert.throws(verify(t, { assetPrefix: "https://static.example.com" }), { message: `[build-candidate-web] built assetPrefix "https://static.example.com" ${differs}` });
  const { webRoot } = fixture(t);
  rmSync(join(webRoot, REQUIRED_SERVER_FILES));
  assert.throws(() => verifyStandaloneBuild(webRoot, { version: VERSION, assetPrefix: PRODUCTION_ASSET_PREFIX }),
    { message: "[build-candidate-web] missing standalone apps/web/.next/required-server-files.json — did a STANDALONE build run?" });
});

test("verifyStandaloneBuild rejects output built for another version", t => {
  const { webRoot } = fixture(t, { version: "0.0.0-gdeadbeef" });
  assert.throws(
    () => verifyStandaloneBuild(webRoot, { version: VERSION, assetPrefix: PRODUCTION_ASSET_PREFIX }),
    /not found as an exact literal in the client bundle/,
  );
});

test("verifyStandaloneBuild rejects a client bundle whose version merely starts with the candidate version", t => {
  // .20 must never satisfy a check for .2.
  const { webRoot } = fixture(t, { clientVersion: `${VERSION}0` });
  assert.throws(
    () => verifyStandaloneBuild(webRoot, { version: VERSION, assetPrefix: PRODUCTION_ASSET_PREFIX }),
    /exact literal/,
  );
});

test("verifyStandaloneBuild does not accept a server-only version hit", t => {
  // The server chunk may carry the right version while the user-visible
  // client bundle was built with another; only the client bundle proves it.
  const { webRoot } = fixture(t, { clientVersion: "0.0.0-gdeadbeef" });
  assert.throws(
    () => verifyStandaloneBuild(webRoot, { version: VERSION, assetPrefix: PRODUCTION_ASSET_PREFIX }),
    /exact literal/,
  );
});

test("buildWebStandalone refuses a non-linux/amd64 host", t => {
  const { webRoot } = fixture(t);
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const arch = Object.getOwnPropertyDescriptor(process, "arch");
  const calls = [];
  try {
    Object.defineProperty(process, "platform", { value: "darwin" });
    Object.defineProperty(process, "arch", { value: "arm64" });
    assert.throws(
      () =>
        buildWebStandalone(
          { version: VERSION },
          { spawnImpl: (...args) => (calls.push(args), { status: 0 }), webRoot, assetPrefix: PRODUCTION_ASSET_PREFIX },
        ),
      /linux\/amd64/,
    );
    assert.equal(calls.length, 0, "the build must not start on the wrong host");
  } finally {
    Object.defineProperty(process, "platform", platform);
    Object.defineProperty(process, "arch", arch);
  }
});

test("buildWebStandalone injects the production asset prefix and refuses an explicit empty or non-https one", t => {
  const { webRoot } = fixture(t);
  // The linux/x64 host guard runs before the spawn is replaced, so pin it too.
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const arch = Object.getOwnPropertyDescriptor(process, "arch");
  const previous = Object.getOwnPropertyDescriptor(process.env, "NEXT_ASSET_PREFIX");
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    Object.defineProperty(process, "arch", arch);
    if (previous) Object.defineProperty(process.env, "NEXT_ASSET_PREFIX", previous);
    else delete process.env.NEXT_ASSET_PREFIX;
  });
  Object.defineProperty(process, "platform", { value: "linux" });
  Object.defineProperty(process, "arch", { value: "x64" });
  const spawn = () => ({ status: 0 });
  const forwarded = (value, spawned = spawn) => {
    if (value === undefined) delete process.env.NEXT_ASSET_PREFIX;
    else process.env.NEXT_ASSET_PREFIX = value;
    let env;
    buildWebStandalone({ version: VERSION }, {
      spawnImpl: (_command, _args, options) => ((env = options.env), spawned()),
      webRoot,
    });
    return env.NEXT_ASSET_PREFIX;
  };
  assert.equal(forwarded(undefined), PRODUCTION_ASSET_PREFIX);
  assert.equal(forwarded(" https://static.example.com// "), "https://static.example.com");
  for (const value of ["", "  ", "///", "http://static.example.com", "https://static.example.com/cdn", "static.example.com"]) {
    let started = false;
    assert.throws(() => forwarded(value, () => (started = true)),
      { message: `NEXT_ASSET_PREFIX must be an https:// origin such as ${PRODUCTION_ASSET_PREFIX}, or unset (got ${JSON.stringify(value)})` },
      JSON.stringify(value));
    assert.equal(started, false, "the build must not start with a rejected prefix");
  }
});

test("verifyStandaloneBuild rejects output predating the build run", t => {
  const { webRoot } = fixture(t);
  const buildIdPath = join(webRoot, ".next", "BUILD_ID");
  const old = new Date(Date.now() - 60_000);
  utimesSync(buildIdPath, old, old);
  assert.throws(
    () =>
      verifyStandaloneBuild(webRoot, {
        version: VERSION,
        builtAfter: Date.now(),
        assetPrefix: PRODUCTION_ASSET_PREFIX,
      }),
    /predates this build run/,
  );
});

test("verifyStandaloneBuild requires the standalone entry and static assets", t => {
  const { webRoot } = fixture(t);
  rmSync(join(webRoot, ".next", "static"), { recursive: true });
  assert.throws(
    () => verifyStandaloneBuild(webRoot, { version: VERSION, assetPrefix: PRODUCTION_ASSET_PREFIX }),
    /missing \.next\/static/,
  );
});

test("assembleWebCandidate packs the runnable tree, evidence and inventory", t => {
  const { root, webRoot, artifactDir } = fixture(t);
  // The assembler reads LICENSE/NOTICE and packages/ee/LICENSE from the
  // repository root; point it at the fixture root by providing them there.
  writeFileSync(join(root, "LICENSE"), "license\n");
  writeFileSync(join(root, "NOTICE"), "notice\n");
  mkdirSync(join(root, "packages", "ee"), { recursive: true });
  writeFileSync(join(root, "packages", "ee", "LICENSE"), "ee license\n");
  const { artifacts, evidence } = assembleWebCandidate({
    metadata: metadata(),
    artifactDir,
    webRoot,
    repoRoot: root,
    assetPrefix: PRODUCTION_ASSET_PREFIX,
    evidence: {
      build_started_at: "2026-09-15T01:00:00Z",
      build_finished_at: "2026-09-15T01:05:00Z",
      node: "v24.0.0",
      pnpm: "10.28.2",
    },
  });

  const archive = join(artifactDir, "assets", webArchiveName(VERSION));
  assert.ok(existsSync(archive));
  const members = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const treeName = webArchiveName(VERSION).replace(/\.tar\.gz$/, "");
  for (const expected of [
    `${treeName}/apps/web/server.js`,
    `${treeName}/apps/web/.next/static/chunks/layout.js`,
    `${treeName}/apps/web/.next/required-server-files.json`,
    `${treeName}/apps/web/public/favicon.ico`,
    `${treeName}/LICENSE`,
    `${treeName}/NOTICE`,
    `${treeName}/packages/ee/LICENSE`,
  ]) {
    assert.ok(members.includes(expected), `missing ${expected}`);
  }
  // EE redistribution requires the license unmodified.
  assert.equal(
    execFileSync("tar", ["-xOzf", archive, `${treeName}/packages/ee/LICENSE`], { encoding: "utf8" }),
    "ee license\n",
  );
  // The static assets must land at the runtime location inside the tree.
  assert.ok(
    members.every((m) => m.startsWith(`${treeName}/`)),
    "archive members stay inside the versioned root directory",
  );

  // Inactive version directory copy, including the evidence file whose
  // download_path points at releases/<tag>/.
  assert.ok(
    existsSync(join(artifactDir, "downloads", "releases", TAG, webArchiveName(VERSION))),
  );
  assert.ok(
    existsSync(join(artifactDir, "downloads", "releases", TAG, "web-build.json")),
  );

  // Evidence, flat and inside the archive.
  assert.equal(evidence.version, VERSION);
  assert.equal(evidence.commit, SHA);
  assert.equal(evidence.build_id, "probe-build-id");
  assert.equal(evidence.asset_prefix, PRODUCTION_ASSET_PREFIX);
  assert.equal(evidence.build_platform, `${process.platform}/${process.arch}`);
  const embedded = JSON.parse(
    execFileSync("tar", ["-xOzf", archive, `${treeName}/web-build.json`], {
      encoding: "utf8",
    }),
  );
  assert.equal(embedded.version, VERSION);
  assert.equal(embedded.asset_prefix, PRODUCTION_ASSET_PREFIX);
  assert.equal(embedded.pnpm, "10.28.2");
  // The archive carries Next's serialized config, where assembly reads the
  // compiled assetPrefix back from.
  assert.equal(JSON.parse(execFileSync("tar", ["-xOzf", archive, `${treeName}/apps/web/.next/required-server-files.json`], { encoding: "utf8" })).config.assetPrefix,
    PRODUCTION_ASSET_PREFIX);

  // Inventory fragment contract.
  const archiveEntry = artifacts.find((a) => a.name === webArchiveName(VERSION));
  assert.equal(archiveEntry.path, `assets/${webArchiveName(VERSION)}`);
  assert.equal(
    archiveEntry.download_path,
    `releases/${TAG}/${webArchiveName(VERSION)}`,
  );
  assert.equal(archiveEntry.component, "web");
  assert.equal(archiveEntry.os, "linux");
  assert.equal(archiveEntry.arch, "amd64");
  assert.match(archiveEntry.sha256, /^[0-9a-f]{64}$/);
  assert.ok(archiveEntry.bytes > 0);
  const evidenceEntry = artifacts.find((a) => a.name === "web-build.json");
  assert.equal(evidenceEntry.component, "web");
  assert.equal(evidenceEntry.os, undefined);

  const inventory = JSON.parse(
    readFileSync(join(artifactDir, "assets", "web-inventory.json"), "utf8"),
  );
  assert.equal(inventory.tag, TAG);
  assert.equal(inventory.artifacts.length, artifacts.length);
});

test("assembleWebCandidate refuses metadata whose version disagrees with the tag", t => {
  const { root, webRoot, artifactDir } = fixture(t);
  writeFileSync(join(root, "LICENSE"), "license\n");
  writeFileSync(join(root, "NOTICE"), "notice\n");
  assert.throws(
    () =>
      assembleWebCandidate({
        metadata: { ...metadata(), version: "0.4.43-labrastro.8" },
        artifactDir,
        webRoot,
        repoRoot: root,
        assetPrefix: PRODUCTION_ASSET_PREFIX,
        evidence: {},
      }),
    /does not match tag/,
  );
});

test("assembleWebCandidate refuses a same-origin standalone tree and writes nothing", t => {
  const { root, webRoot, artifactDir } = fixture(t, { assetPrefix: "" });
  writeFileSync(join(root, "LICENSE"), "license\n");
  writeFileSync(join(root, "NOTICE"), "notice\n");
  assert.throws(
    () => assembleWebCandidate({
      metadata: metadata(), artifactDir, webRoot, repoRoot: root, assetPrefix: PRODUCTION_ASSET_PREFIX, evidence: {},
    }),
    { message: '[build-candidate-web] built assetPrefix "" differs from the candidate NEXT_ASSET_PREFIX "https://static.outlune.com"' },
  );
  assert.equal(existsSync(artifactDir), false, "no archive or evidence is staged for a rejected build");
});

// The build-time assertion of Dockerfile.web is a node -e script; run that
// exact script against a fixture tree instead of a Docker build.
function dockerfileWebAssertion(cwd, env) {
  const lines = readFileSync(new URL("../Dockerfile.web", import.meta.url), "utf8").split("\n");
  const start = lines.findIndex(line => line.trim() === `'const fs = require("fs"); \\`);
  assert.notEqual(start, -1, "Dockerfile.web no longer asserts the built assetPrefix");
  const script = [];
  for (let index = start; ; index++) {
    const line = lines[index].trim();
    const continued = line.endsWith("\\");
    script.push(continued ? line.slice(0, -1) : line);
    if (!continued) break;
  }
  const quoted = script.join("\n");
  assert.ok(quoted.startsWith("'") && quoted.endsWith("'"), "the script is one single-quoted shell word");
  return spawnSync(process.execPath, ["-e", quoted.slice(1, -1)], { cwd, encoding: "utf8", env: { ...process.env, ...env } });
}

test("Dockerfile.web build assertion records the baked assetPrefix and fails the image build on a mismatch", t => {
  const { root, webRoot } = fixture(t);
  writeFileSync(join(root, "package.json"), '{"packageManager":"pnpm@10.28.2"}');
  const identity = { VERSION: VERSION, COMMIT: SHA, DATE: "2026-09-15T01:00:00Z" };
  const buildInfo = () => JSON.parse(readFileSync(join(root, "build-info.json"), "utf8"));
  const accepted = dockerfileWebAssertion(root, { ...identity, NEXT_ASSET_PREFIX: " https://static.outlune.com// " });
  assert.equal(accepted.status, 0, accepted.stderr);
  const recorded = { version: VERSION, commit: SHA, date: identity.DATE };
  assert.deepEqual(buildInfo(), { ...recorded, asset_prefix: PRODUCTION_ASSET_PREFIX, node: process.version, pnpm: "pnpm@10.28.2" });
  // Development (make selfhost) builds stay same-origin: "" is the expected value there.
  writeFileSync(join(webRoot, REQUIRED_SERVER_FILES), JSON.stringify({ config: { assetPrefix: "" } }));
  assert.equal(dockerfileWebAssertion(root, { ...identity, NEXT_ASSET_PREFIX: "" }).status, 0);
  assert.equal(buildInfo().asset_prefix, "");
  // A production build that silently fell back to same-origin assets fails.
  const rejected = dockerfileWebAssertion(root, { ...identity, NEXT_ASSET_PREFIX: PRODUCTION_ASSET_PREFIX });
  assert.equal(rejected.status, 1);
  assert.ok(rejected.stderr.includes('Error: built assetPrefix "" differs from NEXT_ASSET_PREFIX "https://static.outlune.com"'), rejected.stderr);
  writeFileSync(join(webRoot, REQUIRED_SERVER_FILES), JSON.stringify({ config: { assetPrefix: "https://static.example.com" } }));
  const foreign = dockerfileWebAssertion(root, { ...identity, NEXT_ASSET_PREFIX: PRODUCTION_ASSET_PREFIX });
  assert.equal(foreign.status, 1);
  assert.ok(foreign.stderr.includes('built assetPrefix "https://static.example.com" differs'), foreign.stderr);
  rmSync(join(webRoot, REQUIRED_SERVER_FILES));
  assert.equal(dockerfileWebAssertion(root, { ...identity, NEXT_ASSET_PREFIX: PRODUCTION_ASSET_PREFIX }).status, 1, "a missing required-server-files.json fails the build");
});
