import { z } from "zod";

export const TaskMessageThinkingMetadataSchema = z.object({
  level: z.string(),
  mode: z.enum(["adapt", "fixed"]),
  step: z.number().int().nonnegative().optional().catch(undefined),
  source: z.string().optional().catch(undefined),
  confidence: z.number().min(0).max(1).optional().catch(undefined),
  probabilities: z.record(z.string(), z.number().min(0).max(1)).optional().catch(undefined),
  latency_ms: z.number().nonnegative().optional().catch(undefined),
  fallback: z.enum(["timeout", "error", "invalid", "breaker", "disabled", "no_candidates"]).optional().catch(undefined),
}).loose();

export const TaskMessageMetadataSchema = z.object({
  thinking: TaskMessageThinkingMetadataSchema.optional().catch(undefined),
}).loose().optional().catch(undefined);
