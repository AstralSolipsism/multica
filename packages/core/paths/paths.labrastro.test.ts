import { describe, expect, it } from "vitest";
import { paths } from "./paths";

describe("project detail targets", () => {
  it("keeps the original path stable and builds first-class view deep links", () => {
    const ws = paths.workspace("acme");
    expect(ws.projectDetail("project/id")).toBe("/acme/projects/project%2Fid");
    expect(ws.projectDetail("project/id", { tab: "wiki", page: "arch", section: "系统/架构", thread: "t/1", history: true, rev: 4 })).toBe(
      "/acme/projects/project%2Fid?tab=wiki&page=arch&section=" + encodeURIComponent("系统/架构") + "&thread=t%2F1&history=1&rev=4",
    );
    expect(ws.projectDetail("p1", { tab: "star_map", focus: "issue 1", intent: "chain" })).toBe(
      "/acme/projects/p1?tab=star_map&focus=issue+1&intent=chain",
    );
  });
});
