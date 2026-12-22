export type LabrastroToolCall =
  | { kind: "skill"; name: string; label: string; identity: string }
  | { kind: "mcp"; server: string; tool: string; label: string; identity: string };

type ToolInput = Record<string, unknown> | undefined;

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function skill(name: string): LabrastroToolCall {
  return {
    kind: "skill",
    name,
    label: `Skill · ${name}`,
    identity: JSON.stringify(["skill", name]),
  };
}

function mcp(server: string, tool: string): LabrastroToolCall {
  return {
    kind: "mcp",
    server,
    tool,
    label: `MCP · ${server} / ${tool}`,
    identity: JSON.stringify(["mcp", server, tool]),
  };
}

const READ_FILE_TOOLS: Record<string, true> = {
  read: true,
  read_file: true,
  view_file: true,
};

// Codex records an MCP call as `server` plus the target's `arguments` (the
// mcpToolCall envelope also names the target `tool`); a `server` travelling
// with any other top-level key is a plain business argument of a regular tool.
function isMcpInput(input: ToolInput, envelope: boolean): boolean {
  return Object.keys(input ?? {}).every((key) =>
    key === "server" || key === "arguments" || (envelope && key === "tool"),
  );
}

function skillFromReadPath(input: ToolInput): LabrastroToolCall | null {
  const path = text(input?.file_path) ?? text(input?.path);
  if (!path) return null;
  const segments = path.replaceAll("\\", "/").split("/");
  if (segments.length < 3) return null;
  const file = segments[segments.length - 1];
  const name = text(segments[segments.length - 2]);
  const parent = segments[segments.length - 3];
  return file === "SKILL.md" && parent === "skills" && name ? skill(name) : null;
}

export function resolveLabrastroToolCallEvent(
  tool: string | undefined,
  item: {
    input?: ToolInput;
    details_hidden?: boolean;
    detailsHidden?: boolean;
  } | undefined,
  detailsHidden = false,
): LabrastroToolCall | null {
  const hidden = detailsHidden || item?.details_hidden === true || item?.detailsHidden === true;
  return resolveLabrastroToolCall(tool, hidden ? undefined : item?.input);
}

/** Resolve only provider-native shapes that identify a Skill or MCP target exactly. */
export function resolveLabrastroToolCall(
  tool: string | undefined,
  input: ToolInput,
): LabrastroToolCall | null {
  const rawTool = text(tool);
  if (!rawTool) return null;

  if (rawTool.startsWith("mcp__")) {
    const remainder = rawTool.slice("mcp__".length);
    const separator = remainder.indexOf("__");
    if (separator < 0) return null;
    const server = text(remainder.slice(0, separator));
    const target = text(remainder.slice(separator + 2));
    return server && target ? mcp(server, target) : null;
  }

  // Codex keeps the MCP server in input even when its tool name collides with
  // a local tool such as read_file; that explicit evidence takes precedence.
  const server = text(input?.server);
  const envelope = rawTool === "mcpToolCall";
  if (server && isMcpInput(input, envelope)) {
    const target = envelope ? text(input?.tool) : rawTool;
    return target ? mcp(server, target) : null;
  }

  if (rawTool === "Skill") {
    const name = text(input?.skill);
    return name ? skill(name) : null;
  }

  if (rawTool === "call_mcp_tool") {
    const server = text(input?.ServerName);
    const target = text(input?.ToolName);
    return server && target ? mcp(server, target) : null;
  }

  if (READ_FILE_TOOLS[rawTool.toLowerCase()]) return skillFromReadPath(input);
  return null;
}

/** Avoid repeating the target name already carried by the compact badge. */
export function labrastroToolCallDetail(call: LabrastroToolCall, summary: string): string {
  if (
    summary === call.label ||
    (call.kind === "skill" && summary === call.name) ||
    (call.kind === "mcp" && (summary === call.server || summary === call.tool))
  ) return "";
  return summary;
}

export function labrastroToolCallText(call: LabrastroToolCall, summary: string): string {
  const detail = labrastroToolCallDetail(call, summary);
  return detail ? `${call.label} · ${detail}` : call.label;
}
