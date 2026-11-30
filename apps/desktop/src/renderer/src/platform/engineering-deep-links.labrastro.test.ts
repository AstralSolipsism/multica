import { describe, expect, it } from "vitest";
import { isEngineeringWikiPath } from "./engineering-deep-links";

describe("engineering Wiki deep links", () => {
  it("accepts legacy and first-class project Wiki paths", () => {
    expect(isEngineeringWikiPath("/acme/projects/p1/engineering?page=arch")).toBe(true);
    expect(isEngineeringWikiPath("/acme/projects/p1?tab=wiki&page=arch&section=intro")).toBe(true);
    expect(isEngineeringWikiPath("/acme/projects/p1?tab=wiki&thread=t1#reply")).toBe(true);
  });

  it("rejects non-Wiki project views and empty targets", () => {
    expect(isEngineeringWikiPath("/acme/projects/p1?tab=star_map&focus=i1")).toBe(false);
    expect(isEngineeringWikiPath("/acme/projects/p1?tab=wiki")).toBe(false);
    expect(isEngineeringWikiPath("/acme/projects/p1?tab=wiki&page=")).toBe(false);
  });
});
