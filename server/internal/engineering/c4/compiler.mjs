// One anonymous, memory-only LikeC4 workspace per input. Only the language
// service code is shared. Never load project configuration or external sources.
import { fromSource } from "@likec4/language-services";
import { CstUtils } from "langium";
import { createInterface } from "node:readline";

const parents = new Map([
  ["actor", null], ["system", null], ["container", "system"],
  ["store", "system"], ["component", "container"],
]);
const forbidden = new Set(["style", "global", "autoLayout", "rank", "deployment"]);

function inspect(doc, model, services, diagnostics) {
  const root = doc.parseResult.value;
  const blanks = new Map();
  function report(node, code, message) {
    diagnostics.push({ line: node.range.start.line, column: node.range.start.character, code: "project." + code, message });
  }
  for (const token of CstUtils.flattenCst(root.$cstNode)) {
    if (token.grammarSource?.$type === "Keyword" && forbidden.has(token.text)) {
      report(token, "forbidden", token.text + " is disabled in Wiki models");
    }
    // LikeC4 drops blank strings, even inside a list. A partial declaration
    // must not authorize a narrower scope or single-clause shorthand.
    const attr = token.astNode;
    if (attr.$type !== "MetadataAttribute" || !["testBindings", "boundaryRepositories", "boundaryRoots"].includes(attr.key) || !attr.value) continue;
    const values = attr.value.values ?? [attr.value];
    if (values.length && !values.some(v => !(v.text ?? v.markdown ?? "").trim())) continue;
    const body = attr.$container.$container;
    if (body.$type === "ElementBody" || body.$type === "ExtendElementBody") {
      const owner = body.$container;
      const id = services.likec4.FqnIndex.getFqn(owner.element?.el.ref ?? owner);
      if (!blanks.has(id)) blanks.set(id, new Set());
      blanks.get(id).add(attr.key);
    }
  }
  for (const spec of root.specifications) {
    for (const item of spec.elements) {
      if (item.$type === "SpecificationElementKind" && !parents.has(item.kind.name)) {
        report(item.$cstNode, "kind", "Unsupported element kind " + item.kind.name);
      }
    }
  }
  const scopes = new Set(doc.c4Views.filter(v => v._type === "element").map(v => v.viewOf));
  for (const { id, astPath } of doc.c4Elements) {
    const e = model.element(id);
    const node = services.workspace.AstNodeLocator.getAstNode(root, astPath).$cstNode;
    if (parents.has(e.kind) && parents.get(e.kind) !== (e.parent?.kind ?? null)) {
      report(node, "hierarchy", "Invalid parent for " + e.kind + " " + id);
    }
    const hasChildren = e.children().size > 0;
    if (e.tags?.includes("external") && (e.kind !== "system" || e.parent || hasChildren)) {
      report(node, "external", "#external requires a top-level leaf system");
    }
    if (hasChildren && !scopes.has(e.id)) {
      report(node, "drilldown", "Missing view of " + e.id);
    }
  }
  return blanks;
}

async function compile(source) {
  const service = await fromSource(source, { printErrors: false });
  try {
    const diagnostics = service.getErrors().map(d => ({
      line: d.range.start.line, column: d.range.start.character, code: "likec4." + (d.code ?? "error"), message: d.message,
    }));
    if (diagnostics.length) return { diagnostics };
    const [doc] = service.LangiumDocuments.userDocuments;
    const model = await service.computedModel();
    const blanks = inspect(doc, model, service.languageServices.services, diagnostics);
    const elements = [...model.elements()].map(e => ({
      id: e.id, parent: e.parent?.id, title: e.title, kind: e.kind, tags: e.tags,
      metadata: e.metadata,
      summary: e.$element.summary, description: e.$element.description,
      technology: e.technology, links: e.links,
    }));
    for (const e of elements) {
      for (const key of blanks.get(e.id) ?? []) {
        e.metadata = { ...e.metadata, [key]: [].concat(e.metadata?.[key] ?? [], "") };
      }
    }
    const edges = [...model.relationships()].flatMap(r => {
      const { source, target } = r.$relationship;
      const edge = { source: source.model, target: target.model, label: r.title ?? "",
        tags: r.tags, metadata: r.metadata, technology: r.technology };
      return r.isBidirectional ? [edge, { ...edge, source: edge.target, target: edge.source }] : [edge];
    });
    const views = [...model.views()].map(({ $view: v }) => ({
      id: v.id, title: v.title || v.id, scope: v.viewOf,
      nodes: v.nodes.map(n => ({ id: n.id, element: n.modelRef, title: n.title, navigate_to: n.navigateTo, parent: n.parent })),
      edges: v.edges.map(e => ({
        source: e.source, target: e.target, label: e.label ?? "",
        // The computed label alone loses the dependencies rolled up to an ancestor.
        relations: e.relations.length > 1 ? e.relations.map(id => model.relationship(id).title ?? "") : undefined,
      })),
    }));
    return { elements, edges, views, diagnostics };
  } finally {
    await service.dispose();
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  process.stdout.write(JSON.stringify(await compile(JSON.parse(line))) + "\n");
}
