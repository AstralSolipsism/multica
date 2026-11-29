// Labrastro half of the desktop packaging pipeline. package.mjs and
// bundle-cli.mjs stay close to upstream and call into this file for:
//
//   - candidate release preflight (scripts/check-release.mjs) and the
//     `--publish never` isolation guard around electron-builder;
//   - spawning build tools through their bin FILE under node (never a shell),
//     so the validated argv reaches the child process byte-identical;
//   - the bundled CLI's version stamp (candidate identity vs git describe).
//
// Development builds (no LABRASTRO_RELEASE_* env) only use the spawn and
// stamp paths; staging and feed preparation live in stage-candidate.mjs and
// the fork draft upload is a separate authorized step.
//
// Circular by design: this file imports normalizeGitVersion from package.mjs,
// package.mjs imports this file back, and check-release.mjs imports
// normalizeGitVersion from package.mjs as well. None of them touches another
// module's bindings at module-evaluation time, so the ESM cycles resolve.

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeGitVersion } from "./package.mjs";
import { checkRelease } from "../../../scripts/check-release.mjs";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(desktopRoot, "..", "..");

/**
 * Candidate release inputs from the environment. Returns null when no
 * LABRASTRO_RELEASE_* variable is set — the everyday development path. When
 * any of them is set, all three must be present: candidate packaging runs on
 * the reviewed identity from scripts/check-release.mjs, never on a partial
 * override. mode comes from LABRASTRO_RELEASE_MODE (candidate | rebuild).
 */
export function candidateReleaseInputs(env = process.env) {
  const repository = env.LABRASTRO_RELEASE_REPOSITORY;
  const tag = env.LABRASTRO_RELEASE_TAG;
  const sha = env.LABRASTRO_RELEASE_SHA;
  if (!repository && !tag && !sha) return null;
  if (!repository || !tag || !sha) {
    throw new Error(
      "[package] candidate mode needs LABRASTRO_RELEASE_REPOSITORY, " +
        "LABRASTRO_RELEASE_TAG and LABRASTRO_RELEASE_SHA together",
    );
  }
  return {
    repository,
    tag,
    sha,
    mode: env.LABRASTRO_RELEASE_MODE ?? "candidate",
  };
}

/**
 * Candidate packaging is strictly local: installers and update metadata are
 * generated, then collected into the artifact directory by
 * scripts/stage-candidate.mjs. electron-builder must not publish anything —
 * the old workflow's `--publish always` targeted GitHub Releases, which is
 * not the Labrastro feed.
 *
 * electron-builder parses `--publish` and its aliases with yargs: the `-p`
 * short flag, the `--p` long-form alias, short-flag CLUSTERS containing `p`
 * (`-lp always` parses as `-l -p always`), and repeated flags, which become
 * an ARRAY (`publish: ['never','never']`) that its PublishManager still
 * treats as "publish enabled". This guard therefore removes every publish
 * form from the caller's args — rejecting any real publish request — and
 * appends exactly one scalar `--publish never`. Anything that could slip
 * past this textual guard is caught by assertCandidatePublishIsolated,
 * which runs the same parser electron-builder itself uses.
 */
export function enforceCandidatePublishPolicy(sharedArgs) {
  const args = [];
  const reject = (value) => {
    throw new Error(
      `[package] candidate builds cannot publish (got publish mode "${value}"); ` +
        "local packaging uses --publish never, feed upload is a separate authorized step",
    );
  };
  for (let i = 0; i < sharedArgs.length; i += 1) {
    const token = sharedArgs[i];
    if (token === "--publish" || token === "-p" || token === "--p") {
      const value = sharedArgs[i + 1];
      if (value !== "never") reject(value ?? "<missing>");
      i += 1; // consumed; exactly one is re-added below
      continue;
    }
    if (
      token.startsWith("--publish=") ||
      token.startsWith("-p=") ||
      token.startsWith("--p=")
    ) {
      const value = token.slice(token.indexOf("=") + 1);
      if (value !== "never") reject(value);
      continue;
    }
    // yargs splits short-flag clusters: any remaining cluster containing
    // "p" smuggles a publish flag past this guard (e.g. `-lp always` →
    // `-l -p always`). Legitimate platform shorthands (-mwl) are consumed
    // by parsePackageArgs before sharedArgs is built, so a "p" here can
    // only mean publish.
    if (/^-[A-Za-z]+$/.test(token) && token.includes("p")) {
      reject(`cluster ${token}`);
      continue;
    }
    args.push(token);
  }
  args.push("--publish", "never");
  return args;
}

// The parser harness electron-builder's own CLI uses. electron-builder and
// yargs are declared dependencies of this package — no transitive traversal.
let builderParser = null;
function loadBuilderParser() {
  if (builderParser) return builderParser;
  const rootRequire = createRequire(join(desktopRoot, "package.json"));
  const builderRequire = createRequire(
    rootRequire.resolve("electron-builder/package.json"),
  );
  const { configureBuildCommand, normalizeOptions } = builderRequire(
    "./out/builder.js",
  );
  const yargs = rootRequire("yargs/yargs");
  builderParser = { configureBuildCommand, normalizeOptions, yargs };
  return builderParser;
}

/**
 * Resolve a workspace package's bin entry to a direct `node <file>` command.
 * Running the tool through its bin FILE (never through a shell) keeps the
 * validated argv byte-identical at the process boundary: with `shell: true`
 * a single argument containing spaces — e.g. an
 * `-c.extraMetadata.description=a b` override — is re-split by the shell
 * into NEW arguments electron-builder never saw during validation, which
 * could smuggle `--p always` into the real invocation. It also sidesteps
 * the Windows `.cmd` shim issue (Node does not honour PATHEXT when spawning
 * a bare command without a shell, but node.exe itself is a real binary).
 */
export function resolveBinCommand(packageName, binName, root = desktopRoot) {
  const rootRequire = createRequire(join(root, "package.json"));
  const packageJsonPath = rootRequire.resolve(`${packageName}/package.json`);
  const pkg = rootRequire(packageJsonPath);
  const bin = pkg.bin?.[binName];
  if (typeof bin !== "string") {
    throw new Error(`[package] ${packageName} has no bin entry "${binName}"`);
  }
  return [process.execPath, resolve(dirname(packageJsonPath), bin)];
}

/**
 * Spawn a build tool with the exact argv, never through a shell. Extracted
 * so tests can capture the spawned argv and prove nothing is re-tokenized.
 */
export function spawnBuildTool(command, args, { cwd, env, spawnImpl = spawnSync } = {}) {
  const result = spawnImpl(command[0], [...command.slice(1), ...args], {
    stdio: "inherit",
    cwd,
    env,
    shell: false,
  });
  if (result.error) {
    console.error(`[package] failed to spawn ${command[0]}:`, result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
  return result;
}

/** Run a workspace package's own bin (same name as the package) with `args`. */
export function runBuildTool(packageName, args, { cwd, env }) {
  return spawnBuildTool(resolveBinCommand(packageName, packageName), args, {
    cwd,
    env,
  });
}

/**
 * Closure check on the FINAL builder argument list: run it through
 * electron-builder's own yargs command definition and option normalization
 * and require publish to resolve to the scalar "never" (which is exactly
 * what PublishManager treats as isPublish=false). This catches every alias,
 * cluster or repeat form the textual guard could miss.
 */
export function assertCandidatePublishIsolated(args) {
  const { configureBuildCommand, normalizeOptions, yargs } = loadBuilderParser();
  const parsed = configureBuildCommand(yargs(args))
    .exitProcess(false)
    .showHelpOnFail(false)
    .fail((message, error) => {
      throw error ?? new Error(message);
    })
    .parse();
  const options = normalizeOptions(parsed);
  if (options.publish !== "never") {
    throw new Error(
      `[package] candidate args resolve to publish mode ${JSON.stringify(options.publish)}; ` +
        "candidate packaging must resolve to a scalar --publish never",
    );
  }
}

/**
 * Candidate preflight for package.mjs's main(). It runs before ANY cleanup
 * or build: a rejected identity must leave dist/ and the worktree untouched.
 * check-release.mjs validates the repository, exact HEAD, clean source,
 * fork-main ancestry, the immutable tag and the global revision order, and
 * returns the canonical version.
 *
 * Returns null on the development path (no LABRASTRO_RELEASE_* input). In
 * candidate mode it pins `parsed.sharedArgs` to a scalar `--publish never`
 * and returns the VERSION/COMMIT/DATE stamp bundle-cli.mjs cross-checks
 * against the release inputs.
 */
export function prepareCandidateRelease(parsed) {
  const candidate = candidateReleaseInputs();
  if (!candidate) return null;
  const metadata = checkRelease({ ...candidate, requireTag: true }, repoRoot);
  parsed.sharedArgs = enforceCandidatePublishPolicy(parsed.sharedArgs);
  console.log(
    `[package] candidate ${metadata.tag} → version ${metadata.version} ` +
      `(commit ${metadata.commit}, mode ${metadata.mode})`,
  );
  return {
    VERSION: metadata.version,
    COMMIT: metadata.commit,
    DATE: metadata.date,
  };
}

/**
 * Resolve the version stamp baked into the bundled CLI.
 *
 * Candidate mode (any LABRASTRO_RELEASE_* input present) requires the
 * preflight outputs VERSION / COMMIT / DATE and validates them against the
 * release inputs: VERSION must be the normalized tag (no `v` prefix) and
 * COMMIT the full reviewed SHA. A partial or disagreeing environment fails
 * closed instead of stamping a snapshot version into a candidate installer.
 *
 * Development mode keeps the historical fallbacks: git describe output,
 * short HEAD for display, full HEAD for daemon build identity, current
 * wall-clock time, and "dev"/"unknown" when git is absent.
 */
export function resolveCliStamp(env, { describe = "", head = "", fullHead = "", now } = {}) {
  const releaseTag = env.LABRASTRO_RELEASE_TAG;
  const releaseSha = env.LABRASTRO_RELEASE_SHA;
  const candidate = Boolean(
    releaseTag || releaseSha || env.LABRASTRO_RELEASE_REPOSITORY,
  );
  if (!candidate) {
    return {
      version: describe || "dev",
      commit: head || "unknown",
      buildCommit: fullHead || "unknown",
      date: now ?? new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      source: "git-describe",
    };
  }
  if (!releaseTag || !releaseSha || !env.LABRASTRO_RELEASE_REPOSITORY) {
    throw new Error(
      "[bundle-cli] candidate mode needs LABRASTRO_RELEASE_REPOSITORY, " +
        "LABRASTRO_RELEASE_TAG and LABRASTRO_RELEASE_SHA together",
    );
  }
  const { VERSION, COMMIT, DATE } = env;
  if (!VERSION || !COMMIT || !DATE) {
    throw new Error(
      "[bundle-cli] candidate mode needs VERSION, COMMIT and DATE from the " +
        "release preflight (scripts/check-release.mjs --format env)",
    );
  }
  const expectedVersion = normalizeGitVersion(releaseTag);
  if (VERSION !== expectedVersion) {
    throw new Error(
      `[bundle-cli] VERSION=${VERSION} does not match release tag ${releaseTag} ` +
        `(expected ${expectedVersion}); run the preflight instead of hand-setting env`,
    );
  }
  if (COMMIT !== releaseSha) {
    throw new Error(
      "[bundle-cli] COMMIT does not match LABRASTRO_RELEASE_SHA; " +
        "run the preflight instead of hand-setting env",
    );
  }
  return { version: VERSION, commit: COMMIT, buildCommit: COMMIT, date: DATE, source: "candidate" };
}
