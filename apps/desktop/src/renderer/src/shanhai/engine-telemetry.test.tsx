import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ChatTimelineItem } from "@multica/core/chat";
import { I18nProvider } from "@multica/core/i18n/react";
import { RESOURCES } from "@multica/views/locales";
import { parseShanhaiEngineTelemetry } from "./engine-telemetry";
import { ShanhaiEngineTelemetry } from "./engine-telemetry-view";

type Entry = ChatTimelineItem & { callId?: string; output_truncated?: boolean };

function renderTelemetry(items: readonly ChatTimelineItem[]) {
  return render(
    <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": RESOURCES["zh-Hans"] }}>
      <ShanhaiEngineTelemetry items={items} />
    </I18nProvider>,
  );
}

function use(
  seq: number,
  tool: string,
  input: Record<string, unknown>,
  callId?: string,
): Entry {
  return { seq, type: "tool_use", tool, input, callId };
}

function result(
  seq: number,
  tool: string,
  output: string,
  callId?: string,
): Entry {
  return { seq, type: "tool_result", tool, output, callId };
}

const alarmCommand = {
  command: "python3 scripts/shanhai_query.py alarm-trace --dc-root /kb/DC-knowledge --drawing-root /kb/Drawing_Recognition",
};
const alarmEnvelope = '[SHANHAI-ENGINE:DC-KNOWLEDGE] {"action":"alarm-trace","targets":["S2DCC","UDL_BUS"],"sheets":["EVENTS2_6.ghcx","EVENTIN_3.ghcx"],"terminals":["-H2.12:X1:10","=20BL00+CI1 -X212:13","=22B04-R5.J:X:4"],"summary":"EXACT_MATCH"}';
const alarmEvidence = `${alarmEnvelope}\n{"ok":true,"board_pin":"-H2.12:X1:10","local_terminal":"-X212:13","remote_terminal":"=22B04-R5.J:X:4","common":"701公共正电源"}\n\`\`\`html title="real"\n<div style="font-family:Arial;background-size:24px" data-time="2026-11-16T03:03:45Z">[SHANHAI-ENGINE:DC-KNOWLEDGE]</div>\n\`\`\``;

describe("Shanhai engine telemetry parser", () => {
  it("stays empty for ordinary tools and textual mentions without an engine call", () => {
    const items: Entry[] = [
      use(1, "Read", { file_path: "/notes/todo.md" }),
      result(2, "Read", "Ask about DC-knowledge later"),
      { seq: 3, type: "text", content: "ProjectDC and Drawing_Recognition are not invoked here" },
    ];
    expect(parseShanhaiEngineTelemetry(items)).toEqual([]);
    const { container } = renderTelemetry(items);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows only observed engines as EXEC while the command is running", () => {
    const channels = parseShanhaiEngineTelemetry([use(1, "run_command", alarmCommand)]);
    expect(channels).toHaveLength(2);
    expect(channels.map((channel) => [channel.engine, channel.status])).toEqual([
      ["DC-KNOWLEDGE", "EXEC"],
      ["DRAWING-KB", "EXEC"],
    ]);
    renderTelemetry([use(1, "run_command", alarmCommand)]);
    expect(screen.getByText("控保逻辑溯源 // DC-KNOWLEDGE")).toBeInTheDocument();
    expect(screen.getByText("一二次图纸拓扑 // DRAWING-KB")).toBeInTheDocument();
    expect(screen.queryByText("断路器白盒机理 // PROJECT-DC")).not.toBeInTheDocument();
    expect(screen.getAllByText("EXEC")).toHaveLength(2);
    expect(screen.queryByText("VERIFIED")).not.toBeInTheDocument();
  });

  it("pairs receipts, extracts real entities, and exposes the original engine evidence", () => {
    const items = [
      use(1, "Bash", alarmCommand),
      result(2, "Bash", alarmEvidence),
    ];
    const channels = parseShanhaiEngineTelemetry(items);
    expect(channels.every((channel) => channel.status === "VERIFIED")).toBe(true);
    expect(channels[0]).toMatchObject({
      summary: "EXACT_MATCH",
      entities: expect.arrayContaining([
        "S2DCC",
        "UDL_BUS",
        "EVENTS2_6.ghcx",
        "-H2.12:X1:10",
        "=22B04-R5.J:X:4",
        "701公共正电源",
      ]),
    });

    expect(channels[0]?.entities).not.toEqual(expect.arrayContaining([
      "-ENGINE:DC-KNOWLEDGE",
      "-family:Arial",
      "-size:24px",
      "-11-16T03:03:45Z",
    ]));

    renderTelemetry(items);
    const channel = screen.getByText("控保逻辑溯源 // DC-KNOWLEDGE").closest("details")!;
    expect(channel.open).toBe(false);
    fireEvent.click(within(channel).getByText(/原始证据/));
    expect(channel.open).toBe(true);
    expect(within(channel).getByText(/"board_pin":/)).toBeInTheDocument();
    expect(within(channel).getByText(/"remote_terminal":/)).toBeInTheDocument();
  });

  it("uses call identity for concurrent commands instead of marking the wrong engine verified", () => {
    const items = [
      use(1, "run_command", alarmCommand, "alarm"),
      use(2, "run_command", { command: "python3 shanhai_query.py breaker-diag --project-root /kb/ProjectDC --record n5021" }, "breaker"),
      result(3, "run_command", alarmEvidence, "alarm"),
    ];
    const channels = parseShanhaiEngineTelemetry(items);
    expect(channels.find((channel) => channel.engine === "DC-KNOWLEDGE")?.status).toBe("VERIFIED");
    expect(channels.find((channel) => channel.engine === "PROJECT-DC")).toMatchObject({
      status: "EXEC",
      entities: ["n5021"],
    });
  });

  it("uses legacy FIFO only for legacy calls and never closes an identified call from an anonymous result", () => {
    const legacy = parseShanhaiEngineTelemetry([
      use(1, "Bash", alarmCommand),
      use(2, "Bash", { command: "python3 shanhai_query.py breaker-diag --project-root /kb/ProjectDC" }),
      result(3, "Bash", alarmEvidence),
    ]);
    expect(legacy.find((channel) => channel.engine === "DC-KNOWLEDGE")?.status).toBe("VERIFIED");
    expect(legacy.find((channel) => channel.engine === "PROJECT-DC")?.status).toBe("EXEC");

    const identified = parseShanhaiEngineTelemetry([
      use(1, "Bash", alarmCommand, "identified"),
      result(2, "Bash", alarmEvidence),
    ]);
    expect(identified.find((channel) => channel.engine === "DC-KNOWLEDGE")?.status).toBe("EXEC");
  });

  it("accepts the six compatible MCP names and preserves a result-only historical envelope", () => {
    const mcp = parseShanhaiEngineTelemetry([
      use(1, "mcp__dc__get_schematic_circuit_logic", { query: "73084-042" }),
      result(2, "mcp__dc__get_schematic_circuit_logic", '{"sheet_id":"73084-042"}'),
    ]);
    expect(mcp.map((channel) => channel.engine).sort()).toEqual(["DC-KNOWLEDGE", "DRAWING-KB"]);
    expect(mcp.every((channel) => channel.status === "VERIFIED")).toBe(true);

    const historical = parseShanhaiEngineTelemetry([
      result(9, "run_command", '[SHANHAI-ENGINE:PROJECT-DC] {"action":"breaker-diag","targets":["n5021"],"sheets":[],"terminals":[],"summary":"B相重击穿"}\n{"off_ms":117.2}'),
    ]);
    expect(historical).toHaveLength(1);
    expect(historical[0]).toMatchObject({ engine: "PROJECT-DC", status: "VERIFIED", summary: "B相重击穿" });
    expect(historical[0]?.evidence[0]?.output).toContain('"off_ms":117.2');
  });

  it("infers hyphenated script actions before any receipt arrives", () => {
    const drawing = parseShanhaiEngineTelemetry([
      use(1, "run_command", { command: "python3 shanhai_query.py drawing-logic" }),
    ]);
    expect(drawing).toMatchObject([{ engine: "DRAWING-KB", status: "EXEC" }]);

    const station = parseShanhaiEngineTelemetry([
      use(2, "run_command", { command: "python3 shanhai_query.py resolve-station-entity" }),
    ]);
    expect(station).toMatchObject([{ engine: "DC-KNOWLEDGE", status: "EXEC" }]);
  });

  it.each(["tool failed", "permission denied", "exit 1"])("marks Tool error: %s as ERROR and keeps the original error output", (reason) => {
    const items = [
      use(1, "run_command", alarmCommand),
      result(2, "run_command", `Tool error: ${reason}\nRuntimeError: engine evidence unavailable`),
    ];
    const channels = parseShanhaiEngineTelemetry(items);
    expect(channels.every((channel) => channel.status === "ERROR")).toBe(true);
    expect(channels[0]?.evidence[0]?.output).toContain("RuntimeError: engine evidence unavailable");

    renderTelemetry(items);
    expect(screen.getAllByText("ERROR")).toHaveLength(2);
    const channel = screen.getByText("控保逻辑溯源 // DC-KNOWLEDGE").closest("details")!;
    fireEvent.click(within(channel).getByText(/错误原文/));
    expect(within(channel).getByText(/RuntimeError: engine evidence unavailable/)).toBeInTheDocument();
  });

  it("attributes anonymous session errors only to the latest compatible unfinished legacy call", () => {
    const command = { command: "python3 shanhai_query.py breaker-diag" };
    const channels = parseShanhaiEngineTelemetry([
      use(1, "Bash", command),
      { seq: 2, type: "error", content: "session disconnected" } as Entry,
    ]);
    expect(channels).toHaveLength(1);
    expect(channels[0]).toMatchObject({ engine: "PROJECT-DC", status: "ERROR" });
    expect(channels[0]?.evidence[0]?.output).toBe("session disconnected");

    const identified = parseShanhaiEngineTelemetry([
      use(1, "Bash", command, "identified"),
      { seq: 2, type: "error", content: "session disconnected" } as Entry,
    ]);
    expect(identified[0]?.status).toBe("EXEC");

    const mismatchedTool = parseShanhaiEngineTelemetry([
      use(1, "Bash", command),
      { seq: 2, type: "error", tool: "run_command", content: "session disconnected" } as Entry,
    ]);
    expect(mismatchedTool[0]?.status).toBe("EXEC");
  });

  it("attributes errors only to their unfinished call and preserves verified receipts", () => {
    const attributed = parseShanhaiEngineTelemetry([
      use(1, "run_command", alarmCommand, "alarm"),
      result(2, "run_command", alarmEvidence, "alarm"),
      use(3, "run_command", { command: "python3 shanhai_query.py breaker-diag" }, "breaker"),
      { seq: 4, type: "error", tool: "run_command", callId: "breaker", content: "breaker failed" } as Entry,
    ]);
    expect(attributed.find((channel) => channel.engine === "DC-KNOWLEDGE")?.status).toBe("VERIFIED");
    expect(attributed.find((channel) => channel.engine === "PROJECT-DC")).toMatchObject({
      status: "ERROR",
      evidence: [{ output: "breaker failed" }],
    });

    const disconnected = parseShanhaiEngineTelemetry([
      use(1, "run_command", alarmCommand, "alarm"),
      result(2, "run_command", alarmEvidence, "alarm"),
      { seq: 3, type: "error", content: "session disconnected" } as Entry,
    ]);
    expect(disconnected.every((channel) => channel.status === "VERIFIED")).toBe(true);
    expect(disconnected[0]?.evidence[0]?.output).toBe(alarmEvidence);
  });

  it("does not flag a quoted Tool error in successful evidence, but parses structured failures", () => {
    const successful = [
      use(1, "run_command", alarmCommand),
      result(2, "run_command", `${alarmEnvelope}\n{"ok":true,"note":"Tool error: permission denied is only a quoted example"}`),
    ];
    expect(parseShanhaiEngineTelemetry(successful).every((channel) => channel.status === "VERIFIED")).toBe(true);

    const failed = [
      use(1, "run_command", alarmCommand),
      result(2, "run_command", `${alarmEnvelope}\n{"ok":false,"error":{"message":"permission denied"}}`),
    ];
    expect(parseShanhaiEngineTelemetry(failed).every((channel) => channel.status === "ERROR")).toBe(true);
  });

  it("shows the transcript truncation notice instead of implying complete evidence", () => {
    const truncated = { ...result(2, "Bash", alarmEvidence, undefined), output_truncated: true };
    const items = [use(1, "Bash", alarmCommand), truncated];
    const channels = parseShanhaiEngineTelemetry(items);
    expect(channels[0]?.evidence[0]?.truncated).toBe(true);

    renderTelemetry(items);
    const channel = screen.getByText("控保逻辑溯源 // DC-KNOWLEDGE").closest("details")!;
    fireEvent.click(within(channel).getByText(/原始证据/));
    expect(within(channel).getByRole("note")).toHaveTextContent("输出内容过长，只保留了开头部分。");
  });
});
