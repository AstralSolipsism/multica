import { z } from "zod";
import type { Issue, TimelineEntry } from "../types";
import { IssueSchema, TimelineEntriesSchema } from "./schemas";

export type EngineeringPendingIssue = Pick<Issue, "id" | "identifier" | "title" | "status" | "status_category" | "parent_issue_id"> & {
  comment: TimelineEntry | null;
};

export const EngineeringPendingSchema = z.object({
  issues: z.array(IssueSchema.pick({
    id: true, identifier: true, title: true, status: true, status_category: true, parent_issue_id: true,
  }).extend({ comment: TimelineEntriesSchema.unwrap().nullable() })),
});

const id = z.string().uuid();
const actor = z.enum(["member", "agent", "unknown"]).catch("unknown");

const wikiPageBase = z.object({
  id,
  slug: z.string(),
  title: z.string(),
  parent_id: id.nullable().default(null),
  position: z.number().int().nonnegative(),
  archived_at: z.string().nullable().default(null),
  current_revision_number: z.number().int().nonnegative().default(0),
  created_at: z.string().default(""),
  updated_at: z.string().default(""),
});
const wikiPageTransform = (v: z.infer<typeof wikiPageBase>) => ({
  id: v.id, slug: v.slug, title: v.title, parentId: v.parent_id, position: v.position,
  archivedAt: v.archived_at, currentRevisionNumber: v.current_revision_number,
  createdAt: v.created_at, updatedAt: v.updated_at,
});
export const WikiPageSchema = wikiPageBase.transform(wikiPageTransform);
export type WikiPage = z.infer<typeof WikiPageSchema>;

export const WikiTreeCurrentSchema = z.object({
  number: z.number().int().nonnegative(),
  kind: z.string().default("content"),
  created_at: z.string().default(""),
  created_by_type: actor,
  created_by_id: id,
  change_summary: z.string().default(""),
  source_issue_id: id.nullable().default(null),
}).transform((v) => ({
  number: v.number, kind: v.kind, createdAt: v.created_at, createdByType: v.created_by_type,
  createdById: v.created_by_id, changeSummary: v.change_summary, sourceIssueId: v.source_issue_id,
}));
export type WikiTreeCurrent = z.infer<typeof WikiTreeCurrentSchema>;

export const WikiTreeSectionSchema = z.object({
  anchor: z.string(), title: z.string().default(""), level: z.number().int().default(2),
}).transform((v) => ({ anchor: v.anchor, title: v.title, level: v.level }));
export type WikiTreeSection = z.infer<typeof WikiTreeSectionSchema>;

export const WikiTreePageSchema = wikiPageBase.extend({
  depth: z.number().int().positive().default(1),
  current: WikiTreeCurrentSchema.nullable().default(null),
  revision_count: z.number().int().nonnegative().default(0),
  sections: z.array(WikiTreeSectionSchema).default([]),
  tags: z.array(z.string()).default([]),
  aliases: z.array(z.string()).default([]),
  excerpt: z.string().optional(),
}).transform((v) => ({
  ...wikiPageTransform(v),
  depth: v.depth, current: v.current, revisionCount: v.revision_count, sections: v.sections,
  tags: v.tags, aliases: v.aliases, ...(v.excerpt === undefined ? {} : { excerpt: v.excerpt }),
}));
export type WikiTreePage = z.infer<typeof WikiTreePageSchema>;

export const WikiGraphNodeSchema = z.object({
  slug: z.string(),
  title: z.string().default(""),
  parent_slug: z.string().nullable().default(null),
  depth: z.number().int().nonnegative().default(0),
  inbound_count: z.number().int().nonnegative().default(0),
  outbound_count: z.number().int().nonnegative().default(0),
  tags: z.array(z.string()).default([]),
  has_open_threads: z.boolean().default(false),
  related_issue_count: z.number().int().nonnegative().default(0),
  excerpt: z.string().default(""),
}).transform((v) => ({
  slug: v.slug,
  title: v.title,
  parentSlug: v.parent_slug,
  depth: v.depth,
  inboundCount: v.inbound_count,
  outboundCount: v.outbound_count,
  tags: v.tags,
  hasOpenThreads: v.has_open_threads,
  relatedIssueCount: v.related_issue_count,
  excerpt: v.excerpt,
}));
export type WikiGraphNode = z.infer<typeof WikiGraphNodeSchema>;

export const WikiGraphEdgeSchema = z.object({
  source: z.string(),
  target: z.string(),
  kind: z.literal("wikilink"),
});
export type WikiGraphEdge = z.infer<typeof WikiGraphEdgeSchema>;

export const WikiGraphSchema = z.object({
  nodes: z.array(WikiGraphNodeSchema).default([]),
  edges: z.array(WikiGraphEdgeSchema.extend({ kind: z.string() }))
    .transform((edges) => edges.filter((edge): edge is WikiGraphEdge => edge.kind === "wikilink"))
    .default([]),
});
export type WikiGraph = z.infer<typeof WikiGraphSchema>;

const revisionKind = z.enum(["create", "content", "rename", "move", "archive", "restore", "rollback", "unknown"]).catch("unknown");

export const WikiRevisionSchema = z.object({
  id,
  page_id: id,
  revision_number: z.number().int().positive(),
  revision_kind: revisionKind,
  title: z.string().default(""),
  slug: z.string().default(""),
  parent_id: id.nullable().default(null),
  position: z.number().int().nonnegative().default(0),
  archived_at: z.string().nullable().default(null),
  content_markdown: z.string().default(""),
  change_summary: z.string().default(""),
  base_revision_id: id.nullable().default(null),
  restored_from_revision_id: id.nullable().default(null),
  source_issue_id: id.nullable().default(null),
  created_by_type: actor,
  created_by_id: id,
  created_by_task_id: id.nullable().default(null),
  created_at: z.string().default(""),
}).transform((v) => ({
  id: v.id, pageId: v.page_id, revisionNumber: v.revision_number, revisionKind: v.revision_kind,
  title: v.title, slug: v.slug, parentId: v.parent_id, position: v.position, archivedAt: v.archived_at,
  contentMarkdown: v.content_markdown, changeSummary: v.change_summary, baseRevisionId: v.base_revision_id,
  restoredFromRevisionId: v.restored_from_revision_id, sourceIssueId: v.source_issue_id,
  createdByType: v.created_by_type, createdById: v.created_by_id, createdByTaskId: v.created_by_task_id,
  createdAt: v.created_at,
}));
export type WikiRevision = z.infer<typeof WikiRevisionSchema>;

export const WikiLinkSchema = z.object({
  raw: z.string(),
  display: z.string().default(""),
  target: z.string().default(""),
  section: z.string().default(""),
  kind: z.enum(["page", "milestone", "stage", "unknown"]).catch("unknown").transform((k) => (k === "stage" ? "milestone" : k)),
  state: z.enum(["resolved", "ambiguous", "missing", "unknown"]).catch("unknown"),
  target_slug: z.string().nullable().default(null),
  section_anchor: z.string().nullable().default(null),
  candidates: z.array(z.string()).nullable().default(null),
}).transform((v) => ({
  raw: v.raw, display: v.display || v.raw, target: v.target, section: v.section,
  kind: v.kind, state: v.state, targetSlug: v.target_slug, sectionAnchor: v.section_anchor, candidates: v.candidates ?? [],
}));
export type WikiLink = z.infer<typeof WikiLinkSchema>;

export const WikiBacklinkSchema = z.object({
  slug: z.string(), title: z.string().default(""), section_anchor: z.string().default(""), source_anchor: z.string().default(""), snippet: z.string().default(""),
}).transform((v) => ({ slug: v.slug, title: v.title, sectionAnchor: v.section_anchor, sourceAnchor: v.source_anchor, snippet: v.snippet }));
export type WikiBacklink = z.infer<typeof WikiBacklinkSchema>;

export const WikiRelatedIssueSchema = z.object({
  origins: z.array(z.enum(["revision_source", "discussion", "clause_binding", "unknown"]).catch("unknown")).optional(),
  id,
  identifier: z.string(),
  title: z.string().default(""),
  status: z.string().default(""),
  status_category: z.string().optional(),
}).transform((v) => ({
  id: v.id,
  identifier: v.identifier,
  title: v.title,
  status: v.status,
  statusCategory: v.status_category,
  ...(v.origins && { origins: v.origins }),
}));
export type WikiRelatedIssue = z.infer<typeof WikiRelatedIssueSchema>;

const WikiSectionSliceSchema = z.object({
  page: z.string().default(""), anchor: z.string(), title: z.string().default(""), level: z.number().int().default(2),
  content_markdown: z.string().default(""),
}).transform((v) => ({ page: v.page, anchor: v.anchor, title: v.title, level: v.level, contentMarkdown: v.content_markdown }));
export type WikiSectionSlice = z.infer<typeof WikiSectionSliceSchema>;

const WikiReferencedSectionSchema = z.object({
  page: z.string().default(""), anchor: z.string(), title: z.string().default(""), level: z.number().int().default(2),
  definition: z.string().default(""), why: z.string().default(""),
}).transform((v) => ({ page: v.page, anchor: v.anchor, title: v.title, level: v.level, definition: v.definition, why: v.why }));
export type WikiReferencedSection = z.infer<typeof WikiReferencedSectionSchema>;

// A page artifact (the compiled LikeC4 canvas). The full attachment shape is
// parsed so the shared EntityAttachmentsContext can resolve it by filename;
// defaults keep a partially-shaped older response readable.
export const WikiAttachmentSchema = z.object({
  id: z.string(),
  workspace_id: z.string().default(""),
  issue_id: z.string().nullable().default(null),
  comment_id: z.string().nullable().default(null),
  chat_session_id: z.string().nullable().default(null),
  chat_message_id: z.string().nullable().default(null),
  uploader_type: z.string().default("member"),
  uploader_id: z.string().default(""),
  filename: z.string().default(""),
  url: z.string().default(""),
  download_url: z.string().default(""),
  markdown_url: z.string().default(""),
  content_type: z.string().default(""),
  size_bytes: z.number().default(0),
  created_at: z.string().default(""),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
}).loose();
export type WikiAttachment = z.infer<typeof WikiAttachmentSchema>;

export const WikiPageReadSchema = z.object({
  page: WikiPageSchema,
  revision: WikiRevisionSchema,
  content_markdown: z.string().optional(),
  sections: z.array(WikiSectionSliceSchema).optional(),
  referenced_sections: z.array(WikiReferencedSectionSchema).optional(),
  links: z.array(WikiLinkSchema).default([]),
  backlinks: z.array(WikiBacklinkSchema).default([]),
  related_issues: z.array(WikiRelatedIssueSchema).default([]),
  restricted_cross_project_count: z.number().optional(),
  mentioned_issues: z.array(WikiRelatedIssueSchema).default([]),
  attachments: z.array(WikiAttachmentSchema).default([]),
}).transform((v) => ({
  page: v.page, revision: v.revision,
  contentMarkdown: v.content_markdown ?? null,
  sections: v.sections ?? [], referencedSections: v.referenced_sections ?? [],
  links: v.links, backlinks: v.backlinks, relatedIssues: v.related_issues,
  mentionedIssues: v.mentioned_issues,
  ...(v.restricted_cross_project_count && { restrictedCount: v.restricted_cross_project_count }),
  attachments: v.attachments,
}));
export type WikiPageRead = z.infer<typeof WikiPageReadSchema>;

export const WikiTreeSchema = z.object({
  pages: z.array(WikiTreePageSchema).default([]),
  limits: z.object({ max_depth: z.number().int(), max_pages: z.number().int() }).default({ max_depth: 6, max_pages: 500 }),
  initial_page: WikiPageReadSchema.nullable().optional(),
}).transform((v) => ({
  pages: v.pages,
  limits: { maxDepth: v.limits.max_depth, maxPages: v.limits.max_pages },
  ...(v.initial_page ? { initialPage: v.initial_page } : {}),
}));
export type WikiTree = z.infer<typeof WikiTreeSchema>;

export const WikiWriteResultSchema = z.object({
  page: WikiPageSchema,
  revision: WikiRevisionSchema,
  rebased: z.boolean().default(false),
}).transform((v) => ({ page: v.page, revision: v.revision, rebased: v.rebased }));
export type WikiWriteResult = z.infer<typeof WikiWriteResultSchema>;

export const WikiArchiveResultSchema = z.object({
  pages: z.array(z.object({ page: WikiPageSchema, revision: WikiRevisionSchema })).default([]),
}).transform((v) => ({ pages: v.pages }));
export type WikiArchiveResult = z.infer<typeof WikiArchiveResultSchema>;

export const WikiHistorySchema = z.object({
  revisions: z.array(WikiRevisionSchema).default([]),
  has_more: z.boolean().default(false),
  next_before: z.number().int().positive().nullable().default(null),
}).transform((v) => ({ revisions: v.revisions, hasMore: v.has_more, nextBefore: v.next_before }));
export type WikiHistory = z.infer<typeof WikiHistorySchema>;

const WikiDiffChangeSchema = z.object({
  anchor: z.string(), title: z.string().default(""),
  before: z.string().default(""), after: z.string().default(""),
}).transform((v) => ({ anchor: v.anchor, title: v.title, before: v.before, after: v.after }));

export const WikiDiffSchema = z.object({
  structure: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })).default({}),
  sections: z.object({
    base_revision_number: z.number().int().default(0),
    added: z.array(WikiDiffChangeSchema).default([]),
    modified: z.array(WikiDiffChangeSchema).default([]),
    removed: z.array(WikiDiffChangeSchema).default([]),
    unchanged_count: z.number().int().default(0),
    warnings: z.array(z.object({ code: z.string(), anchor: z.string() })).default([]),
  }),
}).transform((v) => ({ structure: v.structure, sections: v.sections }));
export type WikiDiff = z.infer<typeof WikiDiffSchema>;

export const WikiSearchHitSchema = z.object({
  page_id: id, slug: z.string(), title: z.string().default(""),
  section_anchor: z.string().default(""), section_title: z.string().default(""),
  snippet: z.string().default(""), match: z.enum(["title", "section", "body", "unknown"]).catch("unknown"),
}).transform((v) => ({
  pageId: v.page_id, slug: v.slug, title: v.title, sectionAnchor: v.section_anchor,
  sectionTitle: v.section_title, snippet: v.snippet, match: v.match,
}));
export type WikiSearchHit = z.infer<typeof WikiSearchHitSchema>;

export const WikiConflictSchema = z.object({
  code: z.literal("baseline_conflict"),
  current: z.object({
    revision_number: z.number().int().positive(),
    kind: revisionKind,
    created_at: z.string(),
    created_by_type: actor,
    created_by_id: id,
    change_summary: z.string().default(""),
    source_issue_id: id.nullable().default(null),
  }).transform((v) => ({
    revisionNumber: v.revision_number, kind: v.kind, createdAt: v.created_at,
    createdByType: v.created_by_type, createdById: v.created_by_id,
    changeSummary: v.change_summary, sourceIssueId: v.source_issue_id,
  })),
});
export type WikiConflict = z.infer<typeof WikiConflictSchema>;

export const EngineeringStageSchema = z.object({
  stage: z.number().int().positive(), title: z.string(), goal: z.string().default(""),
});
export type EngineeringStage = z.infer<typeof EngineeringStageSchema>;

export const EngineeringConfigSchema = z.object({
  project_id: id, workspace_id: id, enabled: z.boolean().default(false),
  current_stage: z.number().int().positive().default(1), mode_summary: z.string().default(""),
  decider_member_ids: z.array(id).default([]), stages: z.array(EngineeringStageSchema).catch([]),
}).transform((v) => ({ projectId: v.project_id, workspaceId: v.workspace_id, enabled: v.enabled, currentStage: v.current_stage, modeSummary: v.mode_summary, deciderMemberIds: v.decider_member_ids, stages: v.stages }));

export const EngineeringUpdatedSchema = z.object({
  engineering: EngineeringConfigSchema,
  issue_milestones: z.record(id, z.number().int().positive()).default({}),
}).transform((v) => ({
  engineering: v.engineering,
  issueMilestones: v.issue_milestones,
}));

export const EngineeringIssueMilestonesUpdatedSchema = z.object({
  issue_ids: z.array(id).default([]),
  milestone: z.number().int().positive().nullable().default(null),
  updated: z.number().int().nonnegative().default(0),
}).transform((v) => ({
  issueIds: v.issue_ids,
  milestone: v.milestone,
  updated: v.updated,
}));

export type EngineeringConfig = z.infer<typeof EngineeringConfigSchema>;

const WikiVaultProblemSchema = z.object({
  path: z.string().default(""),
  message: z.string(),
});

const vaultCount = z.number().int().nonnegative().default(0);
export const WikiVaultImportSchema = z.object({
  ok: z.boolean(),
  summary: z.object({
    create_count: vaultCount, update_count: vaultCount, restore_count: vaultCount,
    attachment_upload_count: vaultCount, attachment_reuse_count: vaultCount,
  }).transform((v) => ({
    createCount: v.create_count, updateCount: v.update_count, restoreCount: v.restore_count,
    attachmentUploadCount: v.attachment_upload_count, attachmentReuseCount: v.attachment_reuse_count,
  })),
  changes: z.array(z.object({
    action: z.string(), vault_path: z.string(),
  }).transform((v) => ({ action: v.action, vaultPath: v.vault_path }))).default([]),
  warnings: z.array(WikiVaultProblemSchema).default([]),
  errors: z.array(WikiVaultProblemSchema).default([]),
});

export type WikiVaultImport = z.infer<typeof WikiVaultImportSchema>;

const clauseScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("new_issues") }),
  z.object({ kind: z.literal("milestone"), milestone: z.string() }),
  z.object({ kind: z.literal("bound_issues"), issue_ids: z.array(z.string()).default([]), required_issue_ids: z.array(z.string()).nonempty().optional() }),
]);
const activationRule = z.enum(["manual_decider", "on_bound_issues_done"]);
export type ClauseApproval = {
  applies_to_scope: z.infer<typeof clauseScope>;
  activation_rule: z.infer<typeof activationRule>;
};

export const ApprovalReceiptSchema = z.object({
  id: z.string().optional(),
  clause_id: z.string().optional(),
  applies_to_scope: clauseScope.nullish().catch(null),
  activation_rule: activationRule.nullish().catch(null),
  activation_progress: z.object({
    changes: z.number(), done: z.number(), can_activate: z.boolean().optional(),
    required: z.number().optional(), missing: z.number().optional(), waiting: z.number().optional(),
    bound_issue_done: z.record(z.string(), z.boolean()).optional(), recovery_action: z.string().optional(),
  }).optional().catch(undefined),
  issue_identifiers: z.array(z.string()).optional().catch(undefined),
  restricted_count: z.number().optional().catch(undefined),
});

const WikiClauseVersionSchema = ApprovalReceiptSchema.extend({
  revision_number: z.number(),
  version_state: z.enum(["draft", "approved_pending", "effective", "superseded", "retired", "unknown"]).catch("unknown"),
});

export const WikiClauseSchema = z.object({
  can_decide: z.boolean().optional().catch(false),
  id: z.string(),
  clause_key: z.string(),
  title: z.string().default(""),
  effective: WikiClauseVersionSchema.nullable().default(null),
  approved_pending: WikiClauseVersionSchema.nullable().default(null),
  versions: z.array(WikiClauseVersionSchema).catch([]),
});
export type WikiClause = z.infer<typeof WikiClauseSchema>;
