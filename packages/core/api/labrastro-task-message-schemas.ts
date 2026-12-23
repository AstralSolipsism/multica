import { z } from "zod";

// Tags written by the retired adaptive mode (mode "adapt") fail this schema;
// TaskMessageMetadataSchema catches that and drops the tag, so old adaptive
// transcripts carry no badge.
export const TaskMessageThinkingMetadataSchema = z.object({
  level: z.string(),
  mode: z.literal("fixed"),
}).loose();

export const TaskMessageMetadataSchema = z.object({
  thinking: TaskMessageThinkingMetadataSchema.optional().catch(undefined),
}).loose().optional().catch(undefined);
