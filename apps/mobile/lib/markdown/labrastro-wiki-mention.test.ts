import { describe, expect, it } from "vitest";
import { buildMobileWikiMentionUrl } from "./labrastro-wiki-mention";

const PROJECT_ID = "8f14e45f-ceea-4d0e-a1a2-9b1c0d3e4f5a";

describe("buildMobileWikiMentionUrl", () => {
  it("builds web URLs for baseline wiki pages and sections", () => {
    expect(
      buildMobileWikiMentionUrl("https://app.example/", "acme", `${PROJECT_ID}/arch`),
    ).toBe(`https://app.example/acme/projects/${PROJECT_ID}?tab=wiki&page=arch`);

    expect(
      buildMobileWikiMentionUrl("https://app.example", "acme", `${PROJECT_ID}/arch#接口契约`),
    ).toBe(
      `https://app.example/acme/projects/${PROJECT_ID}?tab=wiki&page=arch&section=%E6%8E%A5%E5%8F%A3%E5%A5%91%E7%BA%A6`,
    );
  });

  it("returns null for malformed ids or missing web URL", () => {
    expect(buildMobileWikiMentionUrl(undefined, "acme", `${PROJECT_ID}/arch`)).toBeNull();
    expect(buildMobileWikiMentionUrl("https://app.example", "acme", "not-a-uuid/arch")).toBeNull();
    expect(buildMobileWikiMentionUrl("https://app.example", "acme", `${PROJECT_ID}/a/b`)).toBeNull();
  });
});
