import { render, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { SUPPORTED_LOCALES } from "@multica/core/i18n";
import { I18nProvider } from "@multica/core/i18n/react";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { workspaceKeys } from "@multica/core/workspace/queries";
import en from "../locales/en";
import zhHans from "../locales/zh-Hans";
import { signInForTest, signOutForTest } from "../test/session";
import { HeroFrame } from "./heroes";
import { workspaceReleases } from "./labrastro-releases";
import { WHATS_NEW_RELEASES } from "./releases";
import { useWhatsNew } from "./use-whats-new";

const withHeroes = WHATS_NEW_RELEASES.flatMap((release) => release.highlights).filter((highlight) => highlight.hero);

function renderHero(id: string, locale: "en" | "zh-Hans") {
  const hero = withHeroes.find((highlight) => highlight.id === id)!.hero!;
  return render(
    <I18nProvider locale={locale} resources={{ [locale]: locale === "en" ? en : zhHans }}>
      <HeroFrame hero={hero} />
    </I18nProvider>,
  );
}

describe("Labrastro highlights", () => {
  it("follows the active workspace when listing visible and unread workbench cards", ({ onTestFinished }) => {
    const auth = signInForTest();
    onTestFinished(signOutForTest);
    auth.getState().setUser({ ...auth.getState().user!, whats_new_seen_version: "0.18.0" });
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(workspaceKeys.list(), [
      { slug: "classic", feature_flags: { new_project: false, multica_v1: false } },
      { slug: "projects", feature_flags: { new_project: true } },
      { slug: "v1", feature_flags: { multica_v1: true } },
    ]);
    let slug = "classic";
    const { result, rerender } = renderHook(() => useWhatsNew(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <WorkspaceSlugProvider slug={slug}>{children}</WorkspaceSlugProvider>
        </QueryClientProvider>
      ),
    });
    const cards = ["engineering-governance", "project-page", "project-check-ins"];
    for (slug of ["classic", "projects", "v1", "classic"]) {
      rerender();
      for (const releases of [result.current.visible, result.current.unread]) {
        const release = releases.find((r) => r.version === "0.19.0")!;
        expect(release.highlights.map((h) => h.id)).toEqual(slug === "classic" ? [cards[0]] : cards);
      }
    }
  });

  it("omits a release when all its highlights need the workbench", () => {
    const release = WHATS_NEW_RELEASES.find((r) => r.version === "0.19.0")!;
    const highlights = [release.highlights.find((card) => card.id === "project-page")!];
    expect(workspaceReleases([{ ...release, highlights }], false)).toEqual([]);
  });

  it("keeps the self-hosted releases free of cloud prerequisites", () => {
    for (const version of ["0.19.0", "0.18.0"]) {
      const release = WHATS_NEW_RELEASES.find((entry) => entry.version === version)!;
      for (const card of release.highlights) {
        for (const locale of SUPPORTED_LOCALES) {
          expect(card.copy[locale]!.body).not.toContain("Multica Cloud");
        }
      }
    }
  });

  it.each([
    {
      id: "engineering-governance",
      en: ["Baseline Wiki", "Architecture", "LikeC4", "PR #42", "CI"],
      zh: ["基线 Wiki", "架构", "LikeC4", "PR #42", "CI"],
    },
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
    expect(release.highlights.map((highlight) => highlight.id)).toEqual(["project-engineering", "baseline-wiki", "agent-3d-modeling", "cli-remote-login"]);
    expect(release.highlights[2]!.action).toBeUndefined();

    for (const id of ids) {
      const highlight = release.highlights.find((item) => item.id === id)!;
      for (const locale of SUPPORTED_LOCALES) {
        const copy = highlight.copy[locale]!;
        expect(`${copy.title}\n${copy.body}`, `${id}/${locale}`).not.toMatch(/obsidian|vault/i);
      }
    }
  });
});
