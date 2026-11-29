// @vitest-environment node
import { expect, it } from "vitest";
import {
  quotaSourceKeys,
  quotaSourceListOptions,
  workspaceQuotaSourceListOptions,
} from "./labrastro-quota-queries";

it("keeps account management and workspace cards in their required query trees", () => {
  expect(quotaSourceKeys.all()).toEqual(["me", "quota-sources"]);
  expect(quotaSourceListOptions().queryKey).toEqual(quotaSourceKeys.all());
  expect(quotaSourceKeys.workspace("ws-1")).toEqual(["runtimes", "ws-1", "quota-sources"]);
  expect(workspaceQuotaSourceListOptions("ws-1").queryKey).toEqual(
    quotaSourceKeys.workspace("ws-1"),
  );
});
