import type { z } from "zod";
import type { IssueTipSchema } from "../api/labrastro-ysk-schemas";
import type * as Eng from "./labrastro-engineering-events";

export type * from "./labrastro-engineering-events";

export type LabrastroWSEventType =
  | "runtime:telemetry_updated"
  | "project_engineering:updated"
  | "project_baseline:changed"
  | "project_baseline_comment:changed"
  | "issue_tip:created"
  | "issue_tip:updated"
  | "issue_tip_state:changed"
  | "inspiration:updated";

export interface InspirationUpdatedPayload {
  via: "web" | "chat";
  detail: string;
  workspace_id: string;
}

/** Raw server JSON: realtime parses before merging viewer-specific state. */
export interface IssueTipChangedPayload {
  tip: z.input<typeof IssueTipSchema>;
}

export interface IssueTipStateChangedPayload {
  workspace_id: string;
  issue_id: string;
  tip_id: string;
  user_id: string;
  state: "known" | "dismissed";
  feedback: "helpful" | "not_relevant" | "not_understood" | null;
  updated_at: string | null;
}

export interface LabrastroWorkspaceScopedPayload {
  workspace_id?: string;
}

export interface TaskMessageThinkingMetadata {
  level: string;
  mode: "adapt" | "fixed";
  step?: number;
  source?: string;
  confidence?: number;
  probabilities?: Record<string, number>;
  latency_ms?: number;
  fallback?: "timeout" | "error" | "invalid" | "breaker" | "disabled" | "no_candidates";
  [key: string]: unknown;
}

export interface TaskMessageMetadata {
  thinking?: TaskMessageThinkingMetadata;
  [key: string]: unknown;
}

export interface LabrastroTaskMessagePayloadFields {
  metadata?: TaskMessageMetadata;
}

export interface LabrastroWSEventPayloadMap {
  "project_engineering:updated": Eng.ProjectEngineeringUpdatedPayload;
  "project_baseline:changed": Eng.ProjectBaselineChangedPayload;
  "project_baseline_comment:changed": Eng.ProjectBaselineCommentChangedPayload;
  "runtime:telemetry_updated": unknown;
  "issue_tip:created": IssueTipChangedPayload;
  "issue_tip:updated": IssueTipChangedPayload;
  "issue_tip_state:changed": IssueTipStateChangedPayload;
  "inspiration:updated": InspirationUpdatedPayload;
}
