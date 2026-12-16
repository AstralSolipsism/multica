import { describe, expect, it } from "vitest";
import { cleanProjectTabParams } from "./project-engineering-entry";

describe("project engineering tab navigation", () => {
  it("retains only the selected tab's deep-link parameters and drops retired ones", () => {
    const params = new URLSearchParams("tab=wiki&page=arch&section=intro&thread=t1&history=1&rev=4&stage=2&group=todo&focus=i1&intent=chain&feed=wiki&keep=1");
    expect(cleanProjectTabParams(params, "wiki").toString()).toBe("tab=wiki&page=arch&section=intro&thread=t1&history=1&rev=4&keep=1");
    expect(cleanProjectTabParams(params, "overview").toString()).toBe("tab=wiki&keep=1");
    expect(cleanProjectTabParams(params, "star_map").toString()).toBe("tab=wiki&focus=i1&intent=chain&keep=1");
    expect(cleanProjectTabParams(params, "activity").toString()).toBe("tab=wiki&keep=1");
    expect(cleanProjectTabParams(params, "issues").toString()).toBe("tab=wiki&keep=1");
    params.set("milestone", "5");
    expect(cleanProjectTabParams(params, "overview").get("milestone")).toBe("5");
    expect(cleanProjectTabParams(params, "issues").has("milestone")).toBe(false);
    expect(params.get("page")).toBe("arch");
  });
});
