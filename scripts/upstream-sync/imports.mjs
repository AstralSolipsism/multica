// Resolve against the Git snapshot only. Installed dependencies and files in
// the trusted checkout must never supply a missing target in the trial tree.
import { posix } from "node:path";
import { createRequire } from "node:module";
import { blobs, treeBlobs } from "./git.mjs";

export function checkImports(cwd, head, conflicts) {
  const ts = createRequire(import.meta.url)("typescript");
  const entries = treeBlobs(head, cwd);
  const files = new Map(entries.map(({ path, oid }) => ["/" + path, oid]));
  const sources = entries.filter(({ path }) => path.startsWith("packages/") && (path.endsWith(".ts") || path.endsWith(".tsx")));
  const manifests = entries.filter(({ path }) => posix.basename(path) === "package.json");
  const contents = blobs([...sources, ...manifests].map(({ oid }) => oid), cwd);
  const host = {
    fileExists: (path) => files.has(path),
    readFile: (path) => contents.get(files.get(path))?.toString(),
  };
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.ReactJSX, allowJs: true, resolveJsonModule: true };
  const findings = [];
  const unresolved = new Set(conflicts);
  let skipped = 0;
  for (const { path, oid } of sources) {
    if (unresolved.has(path)) {
      skipped++;
      continue;
    }
    const source = ts.createSourceFile("/" + path, contents.get(oid).toString(), ts.ScriptTarget.Latest);
    function visit(node) {
      let spec = node.moduleSpecifier;
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) spec = node.arguments[0];
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) spec = node.argument.literal;
      if (spec && ts.isStringLiteralLike(spec) && spec.text.startsWith(".") && ts.isExternalModuleNameRelative(spec.text)) {
        // Bundler assets (stylesheets, images) can be exact files without TS declarations.
        const target = ts.resolveModuleName(spec.text, source.fileName, options, host).resolvedModule?.resolvedFileName
          ?? posix.resolve(posix.dirname(source.fileName), spec.text);
        if (unresolved.has(target.slice(1))) skipped++;
        else if (!files.has(target)) {
          const { line } = source.getLineAndCharacterOfPosition(spec.getStart(source));
          findings.push(`${path}:${line + 1} -> ${spec.text}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  const status = findings.length ? "fail" : skipped ? "skipped" : "pass";
  if (skipped) findings.push(`${skipped} sources or references unverified due to conflicts`);
  return { status, note: findings.join("\n") };
}
