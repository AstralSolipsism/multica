// @vitest-environment node
import { describe, expect, it } from "vitest";
import { RESOURCES, UPSTREAM_RESOURCES } from "./index";

type Json = Record<string, unknown>;

function flattenKeys(obj: unknown, prefix = ""): string[] {
  if (obj === null || typeof obj !== "object") return [prefix];
  const entries = Object.entries(obj as Json);
  if (entries.length === 0) return [];
  return entries.flatMap(([k, v]) =>
    flattenKeys(v, prefix ? `${prefix}.${k}` : k),
  );
}

function normalizePlural(key: string): string {
  return key.replace(/_(one|few|many|other)$/, "_count");
}

function keySet(bundle: Record<string, unknown>): Set<string> {
  return new Set(flattenKeys(bundle).map(normalizePlural));
}

const en = RESOURCES.en;
const enKeySets = new Map(Object.entries(en).map(([ns, bundle]) => [ns, keySet(bundle)]));
const translatedLocales = Object.keys(RESOURCES).filter(
  (locale) => locale !== "en",
);

describe("fork locale overlays", () => {
  for (const locale of translatedLocales) {
    const upstream = UPSTREAM_RESOURCES[locale as keyof typeof UPSTREAM_RESOURCES];

    it(`${locale}: raw upstream keys remain within the EN schema`, () => {
      for (const ns of Object.keys(upstream)) {
        const extra = [...keySet(upstream[ns] ?? {})].filter((key) => !enKeySets.get(ns)?.has(key));
        expect(extra).toEqual([]);
      }
    });
  }
});

describe("quota absolute-time copy", () => {
  for (const locale of Object.keys(RESOURCES)) {
    it(`${locale} has absolute recovery copy and no countdown keys`, () => {
      const keys = keySet(RESOURCES[locale as keyof typeof RESOURCES]?.quota ?? {});
      const obsolete = ["resets", "recovers"].map((prefix) => `${prefix}_in`);
      obsolete.push(["earliest", "recovery"].join("_"));
      expect([...keys].filter((key) => obsolete.includes(key.split(".").at(-1) ?? key))).toEqual([]);
      expect(keys).toContain("recovers_at");
      expect(keys).toContain("account_pools.pool_recovery_at");
    });
  }
});


