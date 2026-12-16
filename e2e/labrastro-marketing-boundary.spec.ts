import { test, expect } from "@playwright/test";

test.use({ viewport: { width: 1440, height: 900 } });

for (const pathname of [
  "/about", "/homepage", "/changelog", "/contact-sales", "/llms.txt", "/terms", "/usecases",
  "/pricing", "/zh/pricing", "/ja/pricing", "/ko/pricing",
  "/usecases/auto-data-analysis", "/usecases/auto-data-analysis.en", "/%61bout", "/ABOUT",
]) {
  test("retired marketing route " + pathname + " shows not found", async ({ page }) => {
    const response = await page.goto(pathname);
    // The proxy now retires the route before the upstream page can stream.
    // Keep the visible boundary and noindex assertions as well as the status.
    expect(response?.status()).toBe(404);
    expect(response?.headers()["x-robots-tag"]).toBe("noindex");
    await expect(page.getByText("404", { exact: true })).toBeVisible();
    await expect(page.locator('meta[name="robots"][content*="noindex"]').first()).toBeAttached();
  });
}

test("sitemap excludes retired marketing routes", async ({ request }) => {
  const response = await request.get("/sitemap.xml");
  expect(response.ok()).toBe(true);
  const xml = await response.text();
  for (const route of ["about", "homepage", "changelog", "contact-sales", "llms.txt", "pricing", "terms", "usecases"]) {
    expect(xml).not.toContain("/" + route + "</loc>");
  }
});

test("internal download page omits upstream organization promotion", async ({ page }) => {
  await page.goto("/download");
  await expect(page.getByRole("heading", { name: /download|下载/i }).first()).toBeVisible();
  await expect(page.locator('script[type="application/ld+json"]')).toHaveCount(0);
});
