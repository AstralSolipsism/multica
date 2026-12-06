import {
  mergeResources,
  type LocaleResources,
  type SupportedLocale,
} from "@multica/core/i18n";
import en from "./brand/en.json";
import zhHans from "./brand/zh-Hans.json";
import zhHant from "./brand/zh-Hant.json";
import ko from "./brand/ko.json";
import ja from "./brand/ja.json";
import ru from "./brand/ru.json";
import fr from "./brand/fr.json";
import es from "./brand/es.json";
import ptBR from "./brand/pt-BR.json";

export const BRAND_OVERRIDES: Record<SupportedLocale, LocaleResources> = {
  en,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
  ko,
  ja,
  ru,
  fr,
  es,
  "pt-BR": ptBR,
};

export function applyBrandOverrides(
  resources: Record<SupportedLocale, LocaleResources>,
): Record<SupportedLocale, LocaleResources> {
  return mergeResources(resources, BRAND_OVERRIDES);
}
