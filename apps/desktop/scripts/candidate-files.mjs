// Shared file primitives for the candidate release scripts. The desktop
// stager (apps/desktop/scripts) and the root candidate scripts (scripts/)
// used to define byte-identical copies; keep the single definition here.
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function writeFileAtomic(path, content) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}
