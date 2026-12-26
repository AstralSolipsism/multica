import { z } from "zod";
import type { ApiClient } from "./client";
import { clientFetch, clientFetchRaw, parseRequiredResponse } from "./labrastro-api-helpers";

const headers = (wsId: string) => ({ "X-Workspace-ID": wsId, "X-Workspace-Slug": "" });
const baseline = (project: string) => `/api/projects/${encodeURIComponent(project)}/baseline`;
const canvas = (project: string, page: string) => `${baseline(project)}/pages/${encodeURIComponent(page)}/c4`;

const revision = z.object({
  page_id: z.string().optional(), page_slug: z.string(), revision_id: z.string().optional(),
  revision_number: z.number(), latest_revision_number: z.number(), is_stale_render: z.boolean(),
  source_sha256: z.string(),
});
const element = z.object({
  id: z.string(), title: z.string(), kind: z.string(), parent: z.string().optional(),
  tags: z.array(z.string()), metadata: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  summary: z.object({ txt: z.string().optional() }).optional(),
}).passthrough();
const edge = z.object({
  source: z.string(), target: z.string(), label: z.string(), relations: z.array(z.string()).optional(),
}).passthrough();
const view = z.object({
  id: z.string(), title: z.string(), scope: z.string().optional(),
  nodes: z.array(z.object({
    id: z.string(), title: z.string(), element: z.string(), parent: z.string().optional(), navigate_to: z.string().optional(),
  })),
  edges: z.array(edge),
});
const model = revision.extend({
  elements: z.array(element), views: z.array(view), edges: z.array(edge),
  diagnostics: z.array(z.object({ page_slug: z.string(), line: z.number(), column: z.number(), code: z.string(), message: z.string() })),
});
const changes = <T extends z.ZodType>(item: T) => z.array(z.object({ before: item.optional(), after: item.optional() }));
const diff = z.object({
  from: revision, to: revision, elements: changes(element), edges: changes(edge), views: changes(view),
});

export type C4CanvasModel = z.infer<typeof model>;
export type C4ModelDiff = z.infer<typeof diff>;

export const labrastroC4Api = {
  async getWikiC4(this: ApiClient, wsId: string, project: string, page: string, number?: number) {
    const endpoint = canvas(project, page) + (number ? `?revision=${number}` : "");
    return parseRequiredResponse<C4CanvasModel>(await clientFetch(this, endpoint, { headers: headers(wsId) }), model, endpoint);
  },
  async diffWikiC4(this: ApiClient, wsId: string, project: string, page: string, from: number, to: number) {
    const endpoint = `${canvas(project, page)}/diff?from=${from}&to=${to}`;
    return parseRequiredResponse<C4ModelDiff>(await clientFetch(this, endpoint, { headers: headers(wsId) }), diff, endpoint);
  },
  async validateWikiC4(this: ApiClient, wsId: string, project: string, page: string, markdown: string, signal: AbortSignal) {
    const endpoint = `${baseline(project)}/c4/validate`;
    const raw = await clientFetch(this, endpoint, {
      method: "POST", headers: headers(wsId), signal,
      body: JSON.stringify({ page_slug: page, content_markdown: markdown }),
    });
    return parseRequiredResponse<C4CanvasModel>(raw, model, endpoint);
  },
  async exportWikiC4(this: ApiClient, wsId: string, project: string, page: string, number: number) {
    const response = await clientFetchRaw(this, `${canvas(project, page)}/export?format=c4&revision=${number}`, { headers: headers(wsId) });
    return response.blob();
  },
};
