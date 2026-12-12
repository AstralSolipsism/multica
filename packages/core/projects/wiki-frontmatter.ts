import { parse } from "yaml";

export interface WikiFrontmatterProperty {
  key: string;
  values: string[];
}

export interface WikiFrontmatter {
  /** String offset immediately after the closing delimiter and its newline. */
  bodyOffset: number;
  body: string;
  tags: string[];
  aliases: string[];
  properties: WikiFrontmatterProperty[];
}

const FRONTMATTER_START = /^(?:\uFEFF)?---[ \t]*\r?\n/;
const FRONTMATTER_CLOSE = /^---[ \t]*(?:\r?\n|$)/;
const encoder = new TextEncoder();

function strings(value: unknown, split = false): string[] {
  const sequence = Array.isArray(value);
  const input = sequence ? value : [value];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== "string") continue;
    for (const part of split && !sequence ? item.split(/[\s,]+/) : [item]) {
      const trimmed = part.trim();
      const normalized = split ? trimmed.replace(/^#+|#+$/g, "").trim() : trimmed;
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function scalarValues(value: unknown): string[] | null {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return [String(value)];
  }
  if (Array.isArray(value) && value.every((item) =>
    typeof item === "string" || typeof item === "number" || typeof item === "boolean"
  )) {
    return value.map(String);
  }
  return null;
}

function absent(markdown: string): WikiFrontmatter {
  return { bodyOffset: 0, body: markdown, tags: [], aliases: [], properties: [] };
}

/** Parse only a closed YAML mapping at the very start of a Markdown document. */
export function parseWikiFrontmatter(markdown: string): WikiFrontmatter {
  const start = FRONTMATTER_START.exec(markdown);
  if (!start) return absent(markdown);

  const yamlStart = start[0].length;
  let cursor = yamlStart;
  let bytes = encoder.encode(markdown.slice(0, cursor)).length;
  while (cursor < markdown.length && bytes <= 65_536) {
    const newline = markdown.indexOf("\n", cursor);
    const end = newline < 0 ? markdown.length : newline + 1;
    const line = markdown.slice(cursor, end);
    if (FRONTMATTER_CLOSE.test(line)) {
      const source = markdown.slice(yamlStart, cursor);
      let value: unknown = {};
      try {
        value = source.trim() ? parse(source) : {};
      } catch {
        return absent(markdown);
      }
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return absent(markdown);
      }

      const entries = Object.entries(value as Record<string, unknown>);
      const rawTags = entries.find(([key]) => key === "tags")?.[1];
      const rawAliases = entries.find(([key]) => key === "aliases")?.[1];
      const tags = strings(rawTags, true);
      const aliases = strings(rawAliases);
      const properties: WikiFrontmatterProperty[] = [];
      for (const [key, entry] of entries) {
        if (key.startsWith("labrastro_")) continue;
        const values = key === "tags" ? tags : key === "aliases" ? aliases : scalarValues(entry);
        if (values?.length) properties.push({ key, values });
      }
      return { bodyOffset: end, body: markdown.slice(end), tags, aliases, properties };
    }
    bytes += encoder.encode(line).length;
    cursor = end;
  }
  return absent(markdown);
}
