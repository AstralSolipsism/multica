import type { ChatTimelineItem } from "@multica/core/chat";
import { buildSteps, isOutputTruncated, type TimelineItem } from "@multica/views/common/task-transcript";

export type ShanhaiEngine = "DC-KNOWLEDGE" | "DRAWING-KB" | "PROJECT-DC";

export interface ShanhaiEngineEvidence {
  id: string;
  tool: string;
  command: string;
  output: string;
  truncated: boolean;
}

export interface ShanhaiEngineChannel {
  engine: ShanhaiEngine;
  status: "EXEC" | "VERIFIED" | "ERROR";
  summary: string;
  entities: string[];
  evidence: ShanhaiEngineEvidence[];
}

interface EngineCall {
  use?: TimelineItem;
  result?: TimelineItem;
  engines: Set<ShanhaiEngine>;
}

const DC_METHODS = [
  "resolve_station_entity",
  "trace_end_to_end_chain",
  "inspect_ghcx_logic_and_vterm",
  "get_schematic_circuit_logic",
  "query_equipment_protection_matrix",
  "query_cabinet_wiring_and_scd",
];

const MARKERS: Record<ShanhaiEngine, string[]> = {
  "DC-KNOWLEDGE": [
    "dc-knowledge",
    "alarm_tracer",
    "ghcx_decoded",
    ...DC_METHODS,
    "resolve-station-entity",
    "trace-end-to-end-chain",
    "inspect-ghcx-logic-and-vterm",
    "get-schematic-circuit-logic",
    "query-equipment-protection-matrix",
    "query-cabinet-wiring-and-scd",
    "alarm-trace",
  ],
  "DRAWING-KB": [
    "drawing_recognition",
    "schematic_logic",
    "primary_topology",
    "board_index.json",
    "circuit-logic",
    "drawing-logic",
  ],
  "PROJECT-DC": [
    "projectdc",
    "restrike_detector",
    "regression_gate",
    "process_reconstruct",
    "sequence_analyzer",
    "breaker-diag",
  ],
};

const ENTITY_PATTERNS = [
  /[A-Za-z0-9_./\-\u4e00-\u9fff]+\.ghcx/gi,
  /(?:=[A-Z0-9][A-Z0-9+.-]*|-(?:X|H)\d[A-Z0-9+.-]*)(?::[A-Z0-9+.-]+)+/gi,
  /=[A-Z0-9]+(?:\+[A-Z0-9]+)+/gi,
  /\b\d{5}-\d{3}\b/g,
  /\b(?:n5021|puer581|mawo283|hechi)\b/gi,
  /\b(?:S2DCC|UDL_BUS)\b/gi,
  /\b701公共(?:正电源|端)?/g,
];

function inputText(item: TimelineItem | undefined): string {
  if (!item) return "";
  if (item.content?.trim()) return item.content;
  if (!item.input) return "";
  try {
    return JSON.stringify(item.input);
  } catch {
    return "";
  }
}

function resultText(item: TimelineItem | undefined): string {
  const value = item?.output ?? item?.content;
  return typeof value === "string" ? value : "";
}

function isSupportedTool(tool: string): boolean {
  const normalized = tool.toLowerCase();
  return (
    /(^|__)(run_command|bash|read_file|read)$/.test(normalized) ||
    DC_METHODS.some((method) => normalized.includes(method))
  );
}

function envelopePayloads(value: string): Array<{
  engine: ShanhaiEngine;
  payload: Record<string, unknown>;
}> {
  const found: Array<{ engine: ShanhaiEngine; payload: Record<string, unknown> }> = [];
  const pattern = /\[SHANHAI-ENGINE:(DC-KNOWLEDGE|DRAWING-KB|PROJECT-DC)\]\s*(\{[^\r\n]*\})/g;
  for (const match of value.matchAll(pattern)) {
    try {
      const payload = JSON.parse(match[2]!) as Record<string, unknown>;
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        found.push({ engine: match[1] as ShanhaiEngine, payload });
      }
    } catch {
      // A partial streaming envelope becomes parseable on a later timeline update.
    }
  }
  return found;
}

function markerEngines(value: string): Set<ShanhaiEngine> {
  const normalized = value.toLowerCase();
  const engines = new Set<ShanhaiEngine>();
  for (const [engine, markers] of Object.entries(MARKERS) as Array<
    [ShanhaiEngine, string[]]
  >) {
    if (markers.some((marker) => normalized.includes(marker))) engines.add(engine);
  }
  // A circuit query reads the decoded logic and its source drawing together.
  if (normalized.includes("get_schematic_circuit_logic") || normalized.includes("circuit-logic")) {
    engines.add("DC-KNOWLEDGE");
    engines.add("DRAWING-KB");
  }
  return engines;
}

function isFailedResult(output: string, result?: TimelineItem): boolean {
  if (result?.type === "error" || /^\s*Tool error:/i.test(output)) return true;
  if (envelopePayloads(output).some(({ payload }) =>
    payload.ok === false ||
    (typeof payload.summary === "string" && payload.summary.startsWith("ERROR:")),
  )) return true;

  const headerEnd = output.indexOf("\n");
  if (headerEnd < 0) return false;
  const candidate = output.slice(headerEnd + 1).split("```html", 1)[0]!.trim();
  if (!candidate) return false;
  try {
    const parsed: unknown = JSON.parse(candidate);
    return !!parsed && typeof parsed === "object" && !Array.isArray(parsed) && "ok" in parsed && parsed.ok === false;
  } catch {
    return false;
  }
}

function appendEnvelopeEntities(
  payload: Record<string, unknown>,
  key: "targets" | "sheets" | "terminals",
  entities: Set<string>,
) {
  const values = payload[key];
  if (!Array.isArray(values)) return;
  for (const value of values) {
    if (typeof value === "string" || typeof value === "number") {
      const entity = String(value).trim();
      if (entity) entities.add(entity);
    }
  }
}

/** Parse only observed engine calls and receipts; no invocation means no rail. */
export function parseShanhaiEngineTelemetry(
  items: readonly ChatTimelineItem[],
): ShanhaiEngineChannel[] {
  const calls: EngineCall[] = [];

  for (const step of buildSteps(items as TimelineItem[])) {
    if (step.kind === "error") {
      const callId = step.item.callId;
      const tool = step.item.tool;
      for (let index = calls.length - 1; index >= 0; index -= 1) {
        const call = calls[index]!;
        if (call.engines.size === 0 || call.result) continue;
        if (callId) {
          if (call.use?.callId !== callId) continue;
        } else if (call.use?.callId || (tool && call.use?.tool !== tool)) {
          continue;
        }
        call.result = step.item;
        break;
      }
      continue;
    }
    if (step.kind !== "call") continue;
    const output = resultText(step.result);
    const envelopes = envelopePayloads(output);
    if (step.call && !isSupportedTool(step.tool)) continue;
    if (!step.call && envelopes.length === 0) continue;

    const observed = `${step.tool}\n${inputText(step.call)}`;
    const engines = markerEngines(observed);
    for (const { engine } of envelopes) engines.add(engine);
    // A supported call may only name the shared script; its real stdout then
    // identifies the engine and repository evidence without inventing a badge.
    if (engines.size > 0) {
      for (const engine of markerEngines(output)) engines.add(engine);
    }
    calls.push({ use: step.call, result: step.result, engines });
  }

  const channels = new Map<ShanhaiEngine, {
    calls: EngineCall[];
    entities: Set<string>;
    summaries: string[];
  }>();

  for (const call of calls) {
    const command = inputText(call.use);
    const output = resultText(call.result);
    const raw = `${command}\n${output.split("```html", 1)[0]}`;
    const envelopes = envelopePayloads(raw);
    for (const engine of call.engines) {
      let channel = channels.get(engine);
      if (!channel) {
        channel = { calls: [], entities: new Set(), summaries: [] };
        channels.set(engine, channel);
      }
      channel.calls.push(call);
      for (const { engine: envelopeEngine, payload } of envelopes) {
        if (envelopeEngine !== engine) continue;
        appendEnvelopeEntities(payload, "targets", channel.entities);
        appendEnvelopeEntities(payload, "sheets", channel.entities);
        appendEnvelopeEntities(payload, "terminals", channel.entities);
        if (typeof payload.summary === "string" && payload.summary.trim()) {
          channel.summaries.push(payload.summary.trim());
        }
      }
      for (const pattern of ENTITY_PATTERNS) {
        for (const match of raw.matchAll(pattern)) channel.entities.add(match[0]);
      }
    }
  }

  return [...channels.entries()].map(([engine, channel]) => ({
    engine,
    status: channel.calls.some((call) => !call.result)
      ? "EXEC"
      : channel.calls.some((call) => call.result && isFailedResult(resultText(call.result), call.result))
        ? "ERROR"
        : "VERIFIED",
    summary: channel.summaries.at(-1) ?? "",
    entities: [...channel.entities],
    evidence: channel.calls.map((call, index) => ({
      id: `${call.use?.seq ?? call.result?.seq ?? index}:${index}`,
      tool: call.use?.tool ?? call.result?.tool ?? "engine",
      command: inputText(call.use),
      output: resultText(call.result),
      truncated: call.result ? isOutputTruncated(call.result) : false,
    })),
  }));
}
