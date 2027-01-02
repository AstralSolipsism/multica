import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, installLabrastroApiMethods, parseRequiredResponse } from "./labrastro-api-helpers";

export const WorkspaceWikiCheckLatestSchema = z.object({
  task_id: z.string(),
  input_id: z.string(),
  status: z.string(),
  attempt: z.number().default(1),
  created_at: z.string(),
  sources: z.array(z.string().min(1)).default([]),
  conclusion: z.string().default(""),
});

export const WorkspaceWikiCheckItemSchema = z.object({
  project_id: z.string(),
  project_title: z.string(),
  project_icon: z.string().nullish(),
  wiki_agent_id: z.string(),
  binding_epoch: z.number(),
  checkin_enabled: z.boolean().default(false),
  checkin_interval_seconds: z.number().default(14400),
  last_checked_at: z.string().nullish(),
  check_task_id: z.string().nullish(),
  failures: z.number().default(0),
  needs_attention: z.boolean().default(false),
  can_manage: z.boolean().default(false),
  latest_check: WorkspaceWikiCheckLatestSchema.nullish(),
});

export const WorkspaceWikiCheckListSchema = z.object({
  items: z.array(WorkspaceWikiCheckItemSchema).default([]),
});

export type WorkspaceWikiCheckLatest = z.infer<typeof WorkspaceWikiCheckLatestSchema>;
export type WorkspaceWikiCheckItem = z.infer<typeof WorkspaceWikiCheckItemSchema>;
export type WorkspaceWikiCheckList = z.infer<typeof WorkspaceWikiCheckListSchema>;

const methods = {
  async listWorkspaceWikiChecks(this: ApiClient, wsId: string, signal?: AbortSignal) {
    const path = "/api/engineering/wiki-checks";
    const raw = await clientFetch(this, path, {
      headers: { "X-Workspace-ID": wsId, "X-Workspace-Slug": "" },
      signal,
    });
    return parseRequiredResponse<WorkspaceWikiCheckList>(raw, WorkspaceWikiCheckListSchema, path);
  },
};

export type LabrastroWikiChecksApi = typeof methods;
export function installLabrastroWikiChecksApi(target: { prototype: ApiClient }) {
  installLabrastroApiMethods(target, methods);
}
