import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SUPPORTED_LOCALES } from "@multica/core/i18n";
import { I18nProvider } from "@multica/core/i18n/react";
import en from "../locales/en";
import zhHans from "../locales/zh-Hans";
import { HeroFrame } from "./heroes";
import { filterLabrastroWhatsNewReleases } from "./labrastro-releases";
import { WHATS_NEW_RELEASES } from "./releases";

const withHeroes = WHATS_NEW_RELEASES.flatMap((release) => release.highlights).filter((highlight) => highlight.hero);

function renderHero(id: string, locale: "en" | "zh-Hans") {
  const hero = withHeroes.find((highlight) => highlight.id === id)!.hero!;
  return render(
    <I18nProvider locale={locale} resources={{ [locale]: locale === "en" ? en : zhHans }}>
      <HeroFrame hero={hero} />
    </I18nProvider>,
  );
}

describe("Labrastro 0.16.0 highlights", () => {
  it.each([
    {
      id: "project-engineering",
      en: ["Overview", "Star Map", "Issues 18", "Baseline Wiki 12", "M2", "Delivery strategy", "Waiting for you", "Submit"],
      zh: ["概览", "星图", "任务 18", "基线 Wiki 12", "推进方针", "等你处理", "提交拍板"],
    },
    {
      id: "baseline-wiki",
      en: ["Baseline Wiki", "Architecture", "Data model", "Read", "Graph", "ZIP", "@ Builder"],
      zh: ["基线 Wiki", "架构", "数据模型", "阅读", "图谱", "ZIP", "@ Builder"],
    },
    {
      id: "agent-3d-modeling",
      en: ["Builder", "Model", "Materials", "Export .glb", "Copy coordinates", "Local modeling env · Request access"],
      zh: ["三维建模", "材质灯光", "导出 .glb", "复制坐标", "本地建模环境 · 可申请接入"],
    },
  ])("renders $id in English and simplified Chinese", ({ id, en: enText, zh }) => {
    for (const [locale, texts] of [["en", enText], ["zh-Hans", zh]] as const) {
      const { container, unmount } = renderHero(id, locale);
      for (const text of texts) expect(container).toHaveTextContent(text);
      unmount();
    }
  });

  it("translates every new card without retired third-party product terms", () => {
    const release = WHATS_NEW_RELEASES.find((item) => item.version === "0.16.0")!;
    const ids = ["project-engineering", "baseline-wiki", "agent-3d-modeling"];
    const prohibited = [["Obsi", "dian"], ["Va", "ult"]].map((parts) => parts.join("").toLowerCase());
    expect(release.highlights.slice(0, 3).map((highlight) => highlight.id)).toEqual(ids);
    expect(release.highlights[2]!.action).toBeUndefined();

    for (const id of ids) {
      const highlight = release.highlights.find((item) => item.id === id)!;
      for (const locale of SUPPORTED_LOCALES) {
        const copy = highlight.copy[locale]!;
        const text = `${copy.title}\n${copy.body}`.toLowerCase();
        for (const term of prohibited) expect(text, `${id}/${locale}`).not.toContain(term);
      }
    }
    expect(release.highlights.find((item) => item.id === "baseline-wiki")!.copy.ko.body).toContain("가져오고 \uB0B4\uBCF4\uB0BC 수 있습니다");
    const korean3dBody = release.highlights.find((item) => item.id === "agent-3d-modeling")!.copy.ko.body;
    expect(korean3dBody).toContain(".glb 모델로 \uB0B4\uBCF4\uB0BC 수 있습니다");
    expect(korean3dBody).toContain("\uC0B4\uD3B4\uBCF4\uACE0");
  });

  it("hides the Cloud plan highlight only when billing is disabled", () => {
    const selfHosted = filterLabrastroWhatsNewReleases(WHATS_NEW_RELEASES, { billingEnabled: false });
    const cloud = filterLabrastroWhatsNewReleases(WHATS_NEW_RELEASES, { billingEnabled: true });
    const hasPlans = (releases: typeof WHATS_NEW_RELEASES) =>
      releases.some((release) => release.highlights.some((highlight) => highlight.id === "workspace-plans"));

    expect(hasPlans(selfHosted)).toBe(false);
    expect(hasPlans(cloud)).toBe(true);
    expect(hasPlans(WHATS_NEW_RELEASES)).toBe(true);
    expect(selfHosted.find((release) => release.version === "0.16.0")!.highlights).toHaveLength(4);
  });
});
