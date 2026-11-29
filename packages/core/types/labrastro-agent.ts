import type { RuntimeUsage } from "./agent";

/** One plan-quota window reported for a runtime. */
export interface RuntimePlanQuotaWindow {
  name: string;
  used_percent: number | null;
  window_minutes: number | null;
  resets_at: number | null;
  group?: string | null;
}

export type PlanQuotaAccountStatus = "ok" | "warning" | "exhausted" | "reserve" | "disabled" | "unknown";

/** One redacted account inside a provider pool. */
export interface RuntimePlanQuotaAccount {
  label: string;
  status: PlanQuotaAccountStatus;
  windows: RuntimePlanQuotaWindow[];
  note: string | null;
}

/** One vendor's redacted account pool inside a gateway runtime. */
export interface RuntimePlanQuotaAccountPool {
  id: string;
  total_accounts: number;
  available_accounts: number;
  disabled_accounts: number;
  status: "ok" | "limited";
  resumes_at: number | null;
  accounts: RuntimePlanQuotaAccount[];
}

export interface RuntimePlanQuota {
  provider: string;
  status: "ok" | "limited";
  windows: RuntimePlanQuotaWindow[];
  observed_at: number;
  source: string;
  account_pools?: RuntimePlanQuotaAccountPool[];
}

export interface RuntimeSystemStats {
  cpu_percent: number | null;
  memory_percent: number | null;
  captured_at: number;
  stale: boolean;
}

export interface RuntimeThinkingAdapt {
  status: string;
  active_source: string;
  last_latency_ms: number;
  decisions_ok: number;
  decisions_fallback: number;
  since: string | null;
  updated_at: string | null;
}

export interface LabrastroRuntimeDeviceFields {
  plan_quota?: RuntimePlanQuota | null;
  system_stats?: RuntimeSystemStats | null;
  thinking_adapt?: RuntimeThinkingAdapt | null;
}

export interface LabrastroStoredAgentDraftFields {
  omp_runtime_config?: Record<string, unknown>;
}

export interface SkillImportDiagnostic {
  code: string;
  path?: string;
  target?: string;
  message: string;
  retryable: boolean;
}

export interface LabrastroSkillFields {
  /** Import/refresh only; null means diagnostic data could not be parsed. */
  diagnostics?: SkillImportDiagnostic[] | null;
}

export type IssueUsageRow = Omit<RuntimeUsage, "runtime_id" | "date"> & {
  issue_id: string;
};
