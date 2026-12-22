// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildSteps, groupSteps } from "./build-steps";
import type { TimelineItem } from "./build-timeline";
import {
  labrastroToolCallText,
  resolveLabrastroToolCall,
  resolveLabrastroToolCallEvent,
} from "./labrastro-tool-call";

describe("Labrastro hidden-details call recognition", () => {
  it("ignores structured input under either hidden-details field", () => {
    const input = { ServerName: "private", ToolName: "secret" };
    expect(resolveLabrastroToolCallEvent("call_mcp_tool", { input, details_hidden: true })).toBeNull();
    expect(resolveLabrastroToolCallEvent("call_mcp_tool", { input, detailsHidden: true })).toBeNull();
    expect(resolveLabrastroToolCallEvent("read_file", {
      input: { server: "private", path: "/repo/skills/private/SKILL.md" },
      detailsHidden: true,
    })).toBeNull();
    expect(resolveLabrastroToolCallEvent("mcp__docs__search", { input, detailsHidden: true })?.label)
      .toBe("MCP · docs / search");
    expect(resolveLabrastroToolCallEvent("call_mcp_tool", { input })?.label)
      .toBe("MCP · private / secret");
  });
});

describe("Labrastro Skill/MCP call recognition", () => {
  it.each([
    {
      name: "provider-prefixed MCP name",
      tool: "mcp__company-knowledge-base__search_documents",
      input: { query: "release checklist" },
      want: { kind: "mcp", server: "company-knowledge-base", tool: "search_documents", label: "MCP · company-knowledge-base / search_documents" },
    },
    {
      name: "Codex structured MCP input",
      tool: "web_search_exa",
      input: { server: "plugin-exa-search", arguments: { query: "release checklist" } },
      want: { kind: "mcp", server: "plugin-exa-search", tool: "web_search_exa", label: "MCP · plugin-exa-search / web_search_exa" },
    },
    {
      name: "structured MCP whose name collides with a local read tool",
      tool: "read_file",
      input: { server: "filesystem", arguments: { path: "a" } },
      want: { kind: "mcp", server: "filesystem", tool: "read_file", label: "MCP · filesystem / read_file" },
    },
    {
      name: "argument-less structured MCP input",
      tool: "list_dir",
      input: { server: "filesystem" },
      want: { kind: "mcp", server: "filesystem", tool: "list_dir", label: "MCP · filesystem / list_dir" },
    },
    {
      name: "native mcpToolCall envelope",
      tool: "mcpToolCall",
      input: { server: "docs", tool: "search", arguments: { query: "badges" } },
      want: { kind: "mcp", server: "docs", tool: "search", label: "MCP · docs / search" },
    },
    {
      name: "Antigravity MCP bridge",
      tool: "call_mcp_tool",
      input: { ServerName: "multica_apps", ToolName: "apps_list" },
      want: { kind: "mcp", server: "multica_apps", tool: "apps_list", label: "MCP · multica_apps / apps_list" },
    },
    {
      name: "native Skill tool",
      tool: "Skill",
      input: { skill: "ponytail" },
      want: { kind: "skill", name: "ponytail", label: "Skill · ponytail" },
    },
  ])("resolves $name", ({ tool, input, want }) => {
    expect(resolveLabrastroToolCall(tool, input)).toMatchObject(want);
  });

  it.each([
    ["Read", { file_path: "/repo/.agents/skills/ponytail/SKILL.md" }],
    ["read", { path: "/repo/.omp/skills/ui-ux-pro-max/SKILL.md" }],
    ["read_file", { file_path: "/repo/.agents/skills/review/SKILL.md" }],
    ["view_file", { file_path: "C:\\repo\\skills\\design\\SKILL.md" }],
    ["read_file", { server: "nfs", file_path: "/repo/skills/ponytail/SKILL.md" }],
  ])("resolves an exact skill entry read through %s", (tool, input) => {
    expect(resolveLabrastroToolCall(tool, input)?.kind).toBe("skill");
  });

  it.each([
    ["Skill", {}],
    ["Read", { file_path: "/repo/skills/ponytail/README.md" }],
    ["Read", { file_path: "/repo/skills/ponytail/nested/SKILL.md" }],
    ["Write", { file_path: "/repo/skills/ponytail/SKILL.md", content: "changed" }],
    ["Edit", { file_path: "/repo/skills/ponytail/SKILL.md", old_string: "old" }],
    ["Bash", { command: "cat /repo/skills/ponytail/SKILL.md" }],
    ["mcp__missing-separator", {}],
    ["mcp____search", {}],
    ["mcp__docs__", {}],
    ["call_mcp_tool", { ServerName: "docs" }],
    ["transparent_tool", { query: "no server evidence" }],
    ["Bash", { server: "prod", command: "ssh deploy@prod" }],
    ["read_file", { server: "nfs", file_path: "/etc/hosts" }],
    ["search", { server: "exa", tool: "search", query: "badges" }],
    ["mcpToolCall", { server: "docs" }],
    ["mcpToolCall", { server: "docs", tool: "search", timeout: 5 }],
  ])("leaves an indeterminate or mutating call unchanged: %s", (tool, input) => {
    expect(resolveLabrastroToolCall(tool, input)).toBeNull();
  });

  it("keeps the badge compact when its argument repeats the target", () => {
    const call = resolveLabrastroToolCall("Skill", { skill: "ponytail" })!;
    expect(labrastroToolCallText(call, "ponytail")).toBe("Skill · ponytail");
    expect(labrastroToolCallText(call, "strict mode")).toBe("Skill · ponytail · strict mode");
  });
});

describe("Labrastro Skill/MCP grouping identity", () => {
  const calls = (tool: string, inputs: Record<string, unknown>[]): TimelineItem[] =>
    inputs.map((input, index) => ({ seq: index + 1, type: "tool_use", tool, input }));

  it("does not fold different Antigravity MCP targets sharing one bridge tool", () => {
    const rows = groupSteps(buildSteps(calls("call_mcp_tool", [
      { ServerName: "docs", ToolName: "search" },
      { ServerName: "docs", ToolName: "search" },
      { ServerName: "docs", ToolName: "fetch" },
    ])));
    expect(rows.map((row) => row.kind)).toEqual(["call", "call", "call"]);
  });

  it("still folds repeated calls for the same MCP target", () => {
    const input = { ServerName: "docs", ToolName: "search" };
    const rows = groupSteps(buildSteps(calls("call_mcp_tool", [input, input, input])));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("group");
  });

  it("does not fold different native Skills or skill-entry reads", () => {
    const nativeRows = groupSteps(buildSteps(calls("Skill", [
      { skill: "ponytail" }, { skill: "ponytail" }, { skill: "pr" },
    ])));
    const readRows = groupSteps(buildSteps(calls("Read", [
      { file_path: "/repo/skills/ponytail/SKILL.md" },
      { file_path: "/repo/skills/ponytail/SKILL.md" },
      { file_path: "/repo/skills/pr/SKILL.md" },
    ])));
    expect(nativeRows.map((row) => row.kind)).toEqual(["call", "call", "call"]);
    expect(readRows.map((row) => row.kind)).toEqual(["call", "call", "call"]);
  });

  it("does not fold same-named structured MCP calls across servers", () => {
    const rows = groupSteps(buildSteps(calls("read_file", [
      { server: "filesystem", arguments: { path: "a" } },
      { server: "filesystem", arguments: { path: "b" } },
      { server: "git", arguments: { path: "c" } },
    ])));
    expect(rows.map((row) => row.kind)).toEqual(["call", "call", "call"]);
  });

  it("falls back to raw tool grouping when structured inputs are hidden", () => {
    const items = calls("call_mcp_tool", [
      { ServerName: "private_a", ToolName: "secret_a" },
      { ServerName: "private_b", ToolName: "secret_b" },
      { ServerName: "private_c", ToolName: "secret_c" },
    ]).map((item) => ({ ...item, detailsHidden: true }));
    const rows = groupSteps(buildSteps(items));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "group", tool: "call_mcp_tool" });
  });
});
