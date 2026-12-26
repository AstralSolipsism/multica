"use client";

import { parseWikiFrontmatter } from "@multica/core/projects/wiki-frontmatter";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { useQuery } from "@tanstack/react-query";
import { clauseOptions, splitCommentSections } from "@multica/core/projects/queries";
import { parseWikiMarkdown } from "@multica/core/projects/wiki-markdown";
import { useT } from "../../i18n";

// Use the Wiki's canonical Unicode anchors and accept only explicit keys
// on root ATX headings. This excludes examples inside HTML and code blocks.
export function draftClauseKeys(markdown: string) {
  const { body } = parseWikiFrontmatter(markdown);
  const anchors = new Set(splitCommentSections(body, 0).map((section) => section.anchor));
  const keys = new Set<string>();
  for (const node of parseWikiMarkdown(body).children) {
    if (node.type !== "heading" || node.depth > 3 || !node.position) continue;
    const heading = body.slice(node.position.start.offset, node.position.end.offset).trimStart();
    if (!heading.startsWith("#")) continue;
    const title = heading.slice(node.depth).trimStart();
    const end = title.indexOf("]");
    if (!title.startsWith("[") || end < 2) continue;
    const key = title.slice(1, end);
    if (key.includes("-") && anchors.has(key)) keys.add(key);
  }
  return keys;
}

export function ClauseSelection({ keys, selected, onSelect, kind, onKind }: {
  keys: ReadonlySet<string>;
  selected: string[];
  onSelect: (keys: string[]) => void;
  kind: string;
  onKind: (kind: string) => void;
}) {
  const { t } = useT("engineering");
  return (
    <div className="flex flex-wrap items-center gap-2 text-caption">
      <select className="rounded-md border bg-background px-2 py-1" value={kind} onChange={(e) => onKind(e.target.value)} aria-label={t(($) => $.wiki.clauseAuto)}>
        <option value="">{t(($) => $.wiki.clauseAuto)}</option>
        <option value="editorial">{t(($) => $.wiki.clauseEditorial)}</option>
        <option value="fact_sync">{t(($) => $.wiki.clauseFact)}</option>
        <option value="contract_change">{t(($) => $.wiki.clauseChange)}</option>
      </select>
      {keys.size ? <span className="text-muted-foreground">{t(($) => $.wiki.clauseReview)}</span> : null}
      {Array.from(keys, (key) => (
        <label key={key} className="inline-flex items-center gap-1">
          <Checkbox checked={selected.includes(key)} onCheckedChange={(checked) => onSelect(checked ? [...selected, key] : selected.filter((k) => k !== key))} />
          {key}
        </label>
      ))}
    </div>
  );
}

const tones = { ok: "oklch(.62 .15 150)", warn: "oklch(.72 .15 75)", info: "oklch(.6 .15 250)" };

function Badge({ tone, label, revision }: { tone: keyof typeof tones; label: string; revision: number }) {
  const { t } = useT("engineering");
  const color = tones[tone];
  return <span className="rounded-md px-2 py-0.5 text-micro" style={{
    background: `color-mix(in oklab, ${color} 14%, transparent)`,
    color: `color-mix(in oklab, ${color} 62%, var(--foreground))`,
  }}>{label} {t(($) => $.wiki.versionPill, { number: revision })}</span>;
}

export function ClauseVersions({ wsId, projectId, page }: { wsId: string; projectId: string; page: string }) {
  const { t } = useT("engineering");
  const { data } = useQuery(clauseOptions(wsId, projectId, page));
  if (!data?.length) return null;
  return (
    <details className="my-2 rounded-md border px-3 py-2 text-caption">
      <summary className="cursor-pointer">{t(($) => $.wiki.clauseVersions)} · {data.length}</summary>
      {data.map((row) => {
        const draft = row.versions.find((v) => v.version_state === "draft");
        return (
          <div key={row.id} className="mt-2 flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 truncate">{row.clause_key.includes("#") ? row.title : row.clause_key}</span>
            {row.effective && <Badge tone="ok" label={t(($) => $.wiki.clauseEffective)} revision={row.effective.revision_number} />}
            {row.approved_pending && <Badge tone="warn" label={t(($) => $.wiki.clausePending)} revision={row.approved_pending.revision_number} />}
            {draft && <Badge tone="info" label={t(($) => $.wiki.clauseDraft)} revision={draft.revision_number} />}
          </div>
        );
      })}
    </details>
  );
}
