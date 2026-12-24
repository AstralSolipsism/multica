// Git plumbing shared by the upstream-sync gate and rehearsal. Every read goes
// through the object database, so a bare or blobless clone is enough and no
// working tree is touched.
import { execFileSync, spawnSync } from "node:child_process";

const MAX_BUFFER = 256 * 1024 * 1024;

/** `git` stdout as a string (or Buffer when `encoding` is "buffer"); throws with git's stderr. */
export function git(args, { cwd, input, encoding = "utf8", env } = {}) {
  try {
    return execFileSync("git", args, { cwd, encoding: encoding === "buffer" ? null : encoding, input, env: env && { ...process.env, ...env }, maxBuffer: MAX_BUFFER, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`git ${args.join(" ")} failed: ${error.stderr?.toString().trim() || error.message}`);
  }
}

export const lines = (text) => text.split("\n").filter(Boolean);
const basename = (path) => path.slice(path.lastIndexOf("/") + 1);

/** Commit SHA of `ref`, or null when it does not resolve to a commit. */
export function commitSha(ref, cwd) {
  try {
    return git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd }).trim() || null;
  } catch {
    return null;
  }
}

/** Object SHA of a `<ref>:<path>` request, or null when the object is absent. */
export function objectSha(spec, cwd) {
  try {
    return git(["rev-parse", "--verify", "--quiet", spec], { cwd }).trim() || null;
  } catch {
    return null;
  }
}

export function mergeBase(a, b, cwd) {
  return git(["merge-base", a, b], { cwd }).trim();
}

export function isAncestor(ancestor, descendant, cwd) {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd, stdio: "ignore" });
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git merge-base --is-ancestor ${ancestor} ${descendant} exited ${result.status}`);
  }
  return result.status === 0;
}

/** `{ status, path }` for every path under `paths` that differs between two trees; renames count as delete + add. */
export function changedPaths(from, to, cwd, paths = []) {
  return lines(git(["diff-tree", "-r", "--name-status", "--no-renames", from, to, "--", ...paths], { cwd }))
    .map((line) => {
      const tab = line.indexOf("\t");
      return { status: line.slice(0, tab), path: line.slice(tab + 1) };
    });
}

/**
 * Added and removed line counts between two trees for each of `paths`, in one
 * diff. A path absent from either tree, or binary on either side, has no entry.
 */
export function numstat(from, to, paths, cwd) {
  const stats = new Map();
  for (const line of lines(git(["diff", "--numstat", "--no-renames", from, to, "--", ...paths], { cwd }))) {
    const [added, removed, path] = line.split("\t");
    if (added !== "-") stats.set(path, { added: Number(added), removed: Number(removed) });
  }
  return stats;
}

/** Paths under `paths` that `head` changed since it forked from `base` (the three-dot diff). */
export const branchChangedPaths = (base, head, cwd, paths = []) =>
  lines(git(["diff", "--name-only", `${base}...${head}`, "--", ...paths], { cwd }));

export const commitCount = (from, to, cwd) =>
  Number(git(["rev-list", "--count", `${from}..${to}`], { cwd }).trim());

/** `{ path, oid }` for every blob at `ref` under the given paths; no paths means the whole tree. */
export function treeBlobs(ref, cwd, paths = []) {
  return lines(git(["ls-tree", "-r", ref, "--", ...paths], { cwd })).map((line) => {
    const tab = line.indexOf("\t");
    return { oid: line.slice(0, tab).split(" ")[2], path: line.slice(tab + 1) };
  });
}

/** Raw bytes for many object IDs in one `cat-file --batch` round trip. */
export function blobs(oids, cwd) {
  const out = new Map();
  if (oids.length === 0) return out;
  const stream = git(["cat-file", "--batch"], { cwd, encoding: "buffer", input: `${oids.join("\n")}\n` });
  for (let offset = 0; offset < stream.length;) {
    const eol = stream.indexOf(10, offset);
    const [oid, type, size] = stream.subarray(offset, eol).toString("utf8").split(" ");
    if (type === "missing") {
      out.set(oid, null);
      offset = eol + 1;
      continue;
    }
    const end = eol + 1 + Number(size);
    out.set(oid, stream.subarray(eol + 1, end));
    offset = end + 1;
  }
  return out;
}

/** Contents of `paths` at `ref`, read in two git calls; a path missing from the tree maps to null. */
export function filesAt(ref, paths, cwd) {
  const entries = paths.length === 0 ? [] : treeBlobs(ref, cwd, paths);
  const contents = blobs(entries.map((entry) => entry.oid), cwd);
  return new Map([
    ...paths.map((path) => [path, null]),
    ...entries.map((entry) => [entry.path, contents.get(entry.oid) ?? null]),
  ]);
}

export const fileStem = (path) => basename(path).slice(0, basename(path).indexOf("."));

/**
 * In a partial (blobless) clone, bring the blobs of `paths` at `ref` over in one
 * request. Git would otherwise fetch them one by one as they are read, which
 * costs a round trip per file. Only `ref`'s own tree is examined; a full clone
 * has nothing missing and fetches nothing.
 */
export function prefetch(cwd, ref, paths) {
  if (paths.length === 0) return;
  const missing = lines(git(["rev-list", "--objects", "-n", "1", "--missing=print", ref, "--", ...paths], { cwd }))
    .filter((line) => line.startsWith("?")).map((line) => line.slice(1));
  if (missing.length === 0) return;
  const promisor = git(["config", "--name-only", "--get-regexp", "^remote\..*\.promisor$"], { cwd }).trim().split("\n")[0];
  const remote = promisor.slice("remote.".length, -".promisor".length);
  git(["-c", "fetch.negotiationAlgorithm=noop", "fetch", "--quiet", remote, "--no-tags", "--no-write-fetch-head",
    "--recurse-submodules=no", "--filter=blob:none", "--stdin"], { cwd, input: `${missing.join("\n")}\n` });
}
const allChars = (alphabet) => (text) => text.length > 0 && [...text].every((ch) => alphabet.includes(ch));
export const digits = allChars("0123456789");
export const isSha = (text) => text.length === 40 && allChars("0123456789abcdef")(text.toLowerCase());
