import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config, proxy } from "./proxy";

describe("proxy retired marketing boundary", () => {
  it.each([
    "/about", "/homepage", "/changelog", "/contact-sales", "/llms.txt", "/usecases",
    "/blog", "/careers", "/customers", "/press", "/pricing", "/product",
    "/security", "/solutions", "/usecases/auto-data-analysis",
    "/usecases/auto-data-analysis.en", "/%61bout", "/ABOUT", "/zh", "/ja", "/ko",
    "/zh/about", "/ja/pricing", "/ko/product/desktop",
  ])("returns a noindex 404 before %s can render, with or without a session", (path) => {
    expect(unstable_doesMiddlewareMatch({ config, url: path })).toBe(true);
    const sessions: Record<string, string>[] = [{}, { multica_logged_in: "1", last_workspace_slug: "acme" }];
    for (const cookies of sessions) {
      const response = proxy(makeRequest(`${path}?campaign=test`, cookies));
      expect(response.status).toBe(404);
      expect(response.headers.get("x-robots-tag")).toBe("noindex");
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-middleware-rewrite")).toBe("https://app.multica.test/_not-found");
    }
  });
});

function makeRequest(
  path: string,
  cookies: Record<string, string> = {},
  host = "app.multica.test",
) {
  const cookieHeader = Object.entries(cookies)
    .map(([key, value]) => `${key}=${value}`)
    .join("; ");

  return new NextRequest(`https://${host}${path}`, {
    headers: cookieHeader ? { cookie: cookieHeader } : undefined,
  });
}

describe("proxy retained internal language URLs", () => {
  it("leaves the root on the internal login redirect instead of a marketing locale", () => {
    const res = proxy(makeRequest("/", { "multica-locale": "zh-Hans" }, "www.multica.ai"));

    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
  });
});

describe("upload route bypasses the buffering proxy", () => {
  it("does not register the retired public uploads rewrite", () => {
    expect(config.matcher).not.toContain("/uploads/:path*");
  });
});
