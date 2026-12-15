import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type * as I18n from "../i18n";
import { SiteFooter } from "./site-footer";
import { SiteHeader } from "./site-header";

// Vitest hoists mock factories, so these test-only imports cannot be static.
vi.mock("../i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof I18n>();
  const { enSiteCopy } = await import("../i18n/site-en");
  return {
    ...actual,
    useLocale: () => ({ locale: "en", setLocale: vi.fn(), t: enSiteCopy }),
  };
});

vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (state: { user: null }) => unknown) => selector({ user: null }),
}));

vi.mock("../utils/use-dashboard-cta", () => ({ useDashboardCtaHref: () => "/login" }));
vi.mock("../utils/use-github-stars", () => ({
  formatStarCount: (value: number) => String(value),
  useGithubStars: () => null,
}));

describe("marketing navigation", () => {
  it("omits retired pricing from the rendered header and footer", () => {
    const header = renderToStaticMarkup(<SiteHeader />);
    const footer = renderToStaticMarkup(<SiteFooter />);

    expect(header).not.toContain('href="/pricing"');
    expect(footer).not.toContain('href="/pricing"');
    expect(header).toContain('href="/docs"');
    expect(footer).toContain('href="/privacy"');
  });
});
