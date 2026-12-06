// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  SUPPORTED_LOCALES,
  type LocaleResources,
  type SupportedLocale,
} from "@multica/core/i18n";
import { RESOURCES } from "./index";

const upstreamAddAccount: Record<SupportedLocale, string> = {
  en: "Add account or organization",
  es: "Añadir cuenta u organización",
  fr: "Ajouter un compte ou une organisation",
  ja: "アカウントまたは組織を追加",
  ko: "계정 또는 조직 추가",
  ru: "Добавить аккаунт или организацию",
  "zh-Hans": "添加账号或组织",
  "zh-Hant": "新增帳號或組織",
  "pt-BR": "Adicionar conta ou organização",
};

const forkAddAccount: Record<SupportedLocale, string> = {
  en: "Add account",
  es: "Add account",
  fr: "Ajouter un compte",
  ja: "アカウントを追加",
  ko: "계정 추가",
  ru: "Добавить аккаунт",
  "zh-Hans": "添加账号",
  "zh-Hant": "添加账号",
  "pt-BR": "Adicionar conta",
};

const materializedKeys = [
  ["runtimes.quota_sources.action", "quota.runtimes.quota_sources.action"],
  ["agents.omp.panel.inherit", "agent-config.agents.omp.panel.inherit"],
  ["chat.message_list.process_history", "fork-ui.chat.message_list.process_history"],
  ["editor.attachment.preview_after_reply", "fork-ui.editor.attachment.preview_after_reply"],
  ["issues.display.card_cost", "fork-ui.issues.display.card_cost"],
] as const;

function get(resources: LocaleResources, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => {
    if (!value || typeof value !== "object") return undefined;
    return (value as Record<string, unknown>)[key];
  }, resources);
}

describe("fork resource materialization", () => {
  for (const locale of SUPPORTED_LOCALES) {
    it(`${locale}: keeps upstream copy on collisions and materializes every fork-owned key family`, () => {
      const resources = RESOURCES[locale];
      expect(get(resources, "settings.github.add_account")).toBe(
        upstreamAddAccount[locale],
      );
      expect(get(resources, "fork-ui.settings.github.add_account")).toBe(
        forkAddAccount[locale],
      );
      for (const [materialized, source] of materializedKeys) {
        expect(get(resources, materialized)).toBeTypeOf("string");
        expect(get(resources, materialized)).toBe(get(resources, source));
      }
    });
  }

  it.each([
    ["es", "Etapa", "Lo fijan las etapas de la tarea principal"],
    ["zh-Hant", "階段", "由父任務的階段決定"],
  ] as const)("%s: preserves translated DAG stage dependency labels", (locale, label, hint) => {
    expect(get(RESOURCES[locale], "dag.stage_tag")).toBe(label);
    expect(get(RESOURCES[locale], "dag.stage_tag_hint")).toBe(hint);
  });
});
