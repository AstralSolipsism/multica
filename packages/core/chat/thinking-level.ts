import type {
  TaskMessagePayload,
  TaskMessageThinkingMetadata,
} from "../types/events";

/**
 * The run's fixed thinking level, read off the raw message stream (never the
 * merged timeline). Every tagged message of a run carries the same tag, so
 * the first one found is the run's; undefined when nothing is tagged (a run
 * on the runtime default).
 */
export function runThinkingLevel(
  messages: readonly TaskMessagePayload[],
): TaskMessageThinkingMetadata | undefined {
  for (const message of messages) {
    const thinking = message.metadata?.thinking;
    if (thinking) return thinking;
  }
  return undefined;
}
