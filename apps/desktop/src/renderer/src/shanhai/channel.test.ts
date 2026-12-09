import { describe, expect, it } from "vitest";
import type { Agent, Workspace } from "@multica/core/types";
import {
  resolveShanhaiAgent,
  resolveShanhaiWorkspace,
} from "./channel";

const workspace = (slug: string) =>
  ({ id: `ws-${slug}`, slug }) as Workspace;
const agent = (id: string, name: string, archived_at: string | null = null) =>
  ({ id, name, archived_at }) as Agent;

describe("Shanhai channel lock", () => {
  it("selects only ppt-master and never falls back to another workspace", () => {
    expect(
      resolveShanhaiWorkspace([workspace("other"), workspace("ppt-master")])?.id,
    ).toBe("ws-ppt-master");
    expect(resolveShanhaiWorkspace([workspace("other")])).toBeNull();
  });

  it("trims the target name and rejects archived or substitute channels", () => {
    expect(
      resolveShanhaiAgent([
        agent("other", "助手"),
        agent("archived", "产品经理", "2026-01-01T00:00:00Z"),
        agent("target", "  产品经理  "),
      ])?.id,
    ).toBe("target");
    expect(resolveShanhaiAgent([agent("other", "助手")])).toBeNull();
  });
});
