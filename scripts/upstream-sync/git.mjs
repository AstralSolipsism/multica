// Git plumbing shared by the upstream-sync gate and rehearsal. Every read goes
// through the object database, so a bare or blobless clone is enough and no
// working tree is touched. Path listings are read NUL-separated (`-z`): git
// quotes any path outside plain ASCII otherwise, and a quoted path matches no
// suffix.
import { execFileSync, spawnSync } from "node:child_process";

const MAX_BUFFER = 256 * 1024 * 1024;

/**
 * Strip the credentials of every URL in `text` (`scheme://user:password@host`
 * becomes `scheme://***@host`), in any protocol and without patterns: the
 * user information is whatever lies between `://` and the first `@` or `/`.
 */
export function redact(text) {
  let out = "";
  let rest = String(text);
  for (let scheme = rest.indexOf("://"); scheme !== -1; scheme = rest.indexOf("://")) {
    out += rest.slice(0, scheme + "://".length);
    rest = rest.slice(scheme + "://".length);
    let stop = 0;
    while (stop < rest.length && !"/@ \n".includes(rest[stop])) stop++;
    const credentials = rest.slice(0, stop);
    if (rest[stop] === "@" && credentials.length > 0) out += "***";
    else out += credentials;
    if (stop < rest.length) {
      out += rest[stop];
      rest = rest.slice(stop + 1);
    }
  }
  return out + rest;
}

/**
 * `git` stdout as a string (or Buffer when `encoding` is "buffer"); throws with git's stderr.
 * `auth` sets the HTTP header GitHub authenticates (`""` makes the request
 * anonymous whatever the checkout stored); it is never part of the error
 * message.
 */
export function git(args, { cwd, input, encoding = "utf8", env, auth } = {}) {
  const command = auth === undefined ? args : ["-c", `http.https://github.com/.extraheader=${auth}`, ...args];
  try {
    return execFileSync("git", command, { cwd, encoding: encoding === "buffer" ? null : encoding, input, env: env && { ...process.env, ...env }, maxBuffer: MAX_BUFFER, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(redact(`git ${args.join(" ")} failed: ${error.stderr?.toString().trim() || error.message}`));
  }
}

export const lines = (text) => text.split("\n").filter(Boolean);
const nul = (text) => text.split("\0").filter(Boolean);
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

/** Value of a git config key, or null when it is unset. */
export function config(key, cwd) {
  const result = spawnSync("git", ["config", "--get", key], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** Every value of a multi-valued git config key; empty when it is unset. */
export function configAll(key, cwd) {
  const result = spawnSync("git", ["config", "--get-all", key], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0 || result.status === 1 ? lines(result.stdout) : [];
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
  const parts = nul(git(["diff-tree", "-r", "--name-status", "--no-renames", "-z", from, to, "--", ...paths], { cwd }));
  const changed = [];
  for (let i = 0; i + 1 < parts.length; i += 2) changed.push({ status: parts[i], path: parts[i + 1] });
  return changed;
}

/**
 * Added and removed line counts between two trees for each of `paths`, in one
 * diff. A path absent from either tree, or binary on either side, has no entry.
 */
export function numstat(from, to, paths, cwd) {
  const stats = new Map();
  for (const entry of nul(git(["diff", "--numstat", "--no-renames", "-z", from, to, "--", ...paths], { cwd }))) {
    const [added, removed, path] = entry.split("\t");
    if (added !== "-") stats.set(path, { added: Number(added), removed: Number(removed) });
  }
  return stats;
}

/** Paths under `paths` that `head` changed since it forked from `base` (the three-dot diff). */
export const branchChangedPaths = (base, head, cwd, paths = []) =>
  nul(git(["diff", "--name-only", "-z", `${base}...${head}`, "--", ...paths], { cwd }));

/** Paths whose merge is still unresolved in the working tree at `cwd`. */
export const unresolvedPaths = (cwd) =>
  nul(git(["diff", "--name-only", "-z", "--diff-filter=U"], { cwd }));

export const commitCount = (from, to, cwd) =>
  Number(git(["rev-list", "--count", `${from}..${to}`], { cwd }).trim());

/** `{ path, oid }` for every blob at `ref` under the given paths; no paths means the whole tree. */
export function treeBlobs(ref, cwd, paths = []) {
  return nul(git(["ls-tree", "-r", "-z", ref, "--", ...paths], { cwd })).map((entry) => {
    const tab = entry.indexOf("\t");
    return { oid: entry.slice(0, tab).split(" ")[2], path: entry.slice(tab + 1) };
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
export const extension = (path) => basename(path).slice(basename(path).lastIndexOf(".")).toLowerCase();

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
  const promisor = lines(git(["remote"], { cwd })).find((remote) => config(`remote.${remote}.promisor`, cwd) === "true");
  if (!promisor) throw new Error(`${missing.length} object(s) are missing and no remote is a promisor; the clone is incomplete`);
  git(["-c", "fetch.negotiationAlgorithm=noop", "fetch", "--quiet", promisor, "--no-tags", "--no-write-fetch-head",
    "--recurse-submodules=no", "--filter=blob:none", "--stdin"], { cwd, input: `${missing.join("\n")}\n` });
}

const allChars = (alphabet) => (text) => text.length > 0 && [...text].every((ch) => alphabet.includes(ch));
export const digits = allChars("0123456789");
export const isSha = (text) => text.length === 40 && allChars("0123456789abcdef")(text.toLowerCase());
/** A release tag name: `vX.Y.Z` with no suffix. */
export const isRelease = (name) => name.startsWith("v") && !name.includes("-") && name.slice(1).split(".").every(digits);

/** Whether release tag `a` is older (negative), equal (0) or newer (positive) than `b`. */
export function releaseRank(a, b) {
  const left = a.slice(1).split(".").map(Number);
  const right = b.slice(1).split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

/**
 * `{ name, sha }` of every release tag the repository at `url` lists
 * (annotated tags peeled to the commit), newest first; an empty list when it
 * cannot be reached. Asked anonymously: the header a checkout stored for
 * GitHub is not sent along.
 */
export function releaseTags(url, cwd) {
  let listed;
  try {
    listed = git(["ls-remote", "--tags", url], { cwd, auth: "" });
  } catch {
    return [];
  }
  const tags = new Map();
  for (const line of lines(listed)) {
    const [sha, ref] = line.split("\t");
    const peeled = ref.endsWith("^{}");
    const name = ref.slice("refs/tags/".length, peeled ? -"^{}".length : undefined);
    if (isRelease(name) && (!tags.has(name) || peeled)) tags.set(name, sha);
  }
  return [...tags].map(([name, sha]) => ({ name, sha })).sort((a, b) => releaseRank(b.name, a.name));
}

/**
 * `owner/repository` of a GitHub remote URL in any protocol (`https`,
 * `ssh://git@`, `git@:`), lower case; null for any other host or a local path.
 * Credentials before the host are ignored.
 */
export function githubRepository(url) {
  let rest = url.trim().toLowerCase();
  if (rest.startsWith("git@github.com:")) rest = rest.slice("git@github.com:".length);
  else {
    const scheme = rest.indexOf("://");
    if (scheme === -1) return null;
    rest = rest.slice(scheme + 3);
    const credentials = rest.lastIndexOf("@");
    if (credentials !== -1) rest = rest.slice(credentials + 1);
    if (!rest.startsWith("github.com/")) return null;
    rest = rest.slice("github.com/".length);
  }
  if (rest.endsWith("/")) rest = rest.slice(0, -1);
  if (rest.endsWith(".git")) rest = rest.slice(0, -".git".length);
  const parts = rest.split("/");
  return parts.length === 2 && parts.every(Boolean) ? rest : null;
}

/**
 * Every fetch URL and push URL of `remote` as git itself will use them:
 * `url.<base>.insteadOf` and `pushInsteadOf` rewrites applied, and, where push
 * URLs are configured, those in place of the fetch URL. What the config says
 * is not where a push lands; this is.
 */
export function remoteUrls(cwd, remote = "origin") {
  const read = (flags) => {
    const result = spawnSync("git", ["remote", "get-url", ...flags, "--all", remote], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (result.status !== 0) throw new Error(`cannot read the URLs of remote ${remote}: ${redact(result.stderr.trim())}`);
    return lines(result.stdout);
  };
  const fetch = read([]);
  const push = read(["--push"]);
  return { fetch, push: push.length > 0 ? push : fetch };
}

/** A URL as it may appear in a message: its GitHub repository, or the kind of target it is; never the URL itself. */
const describeUrl = (url) => githubRepository(url)
  ?? (url.includes("://") || url.startsWith("git@") ? "a URL outside github.com" : "a local path");

/**
 * The one GitHub repository (`owner/repository`) that every fetch and push
 * URL of `origin` names once git has applied its rewrites; an error naming
 * what it found instead. `git push` writes to every push URL, so a second one
 * is never ignored, and a configured `fork/multica` that `insteadOf` routes
 * elsewhere is judged by where it goes.
 */
export function remoteRepository(cwd, remote = "origin") {
  const { fetch, push } = remoteUrls(cwd, remote);
  const owners = new Set([...fetch, ...push].map(githubRepository));
  if (owners.size !== 1 || owners.has(null)) {
    const describe = (urls) => urls.map(describeUrl).join(" and ");
    throw new Error(`every fetch and push URL of ${remote} must name one GitHub repository; found fetch ${describe(fetch)}, push ${describe(push)}`);
  }
  return [...owners][0];
}
