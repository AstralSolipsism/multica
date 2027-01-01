import { z } from "zod";

export const InspirationCallerSchema = z.object({
  user_id: z.string(),
  name: z.string(),
  role: z.enum(["admin", "member"]),
}).loose();

export const InspirationCategorySchema = z.object({
  id: z.string(),
  path: z.string(),
  parent: z.string().nullable(),
  hue: z.number(),
  item_count: z.number().int().nonnegative().optional(),
}).loose();

export const InspirationConceptSummarySchema = z.object({
  concept_id: z.string(),
  title: z.string(),
  category: z.string(),
  status: z.enum(["active", "proposed", "archived", "rejected"]),
}).loose();

export const InspirationStatusSchema = z.object({
  caller: InspirationCallerSchema,
  categories: z.array(InspirationCategorySchema),
  concepts: z.array(InspirationConceptSummarySchema),
  gallery_total: z.number().int().nonnegative(),
  my_pending_total: z.number().int().nonnegative(),
  ingest_running_total: z.number().int().nonnegative(),
  review_pending_total: z.number().int().nonnegative().optional(),
  health: z.object({
    status: z.enum(["ok", "degraded"]),
    model_circuits: z.array(z.string()),
    source_circuits: z.array(z.string()),
    original_error_count: z.number().int().nonnegative(),
    derived_missing_count: z.number().int().nonnegative(),
    derived_unsynced_count: z.number().int().nonnegative(),
    gpu_deferred: z.object({
      count: z.number().int(),
      since: z.number(),
    }).nullable(),
  }).optional(),
}).loose();

export const InspirationSubmittedBySchema = z.object({
  user_id: z.string(),
  name: z.string(),
  via: z.enum(["web", "chat", "api"]),
  note: z.string().nullish(),
}).loose();

export const InspirationSliceSchema = z.object({
  start_seconds: z.number().nonnegative(),
  end_seconds: z.number().positive(),
  preferred_media: z.enum(["audio", "video"]),
}).loose();

export const InspirationPostSchema = z.object({
  highlight_paragraph: z.number().int().nonnegative(),
  page_count: z.number().int().positive(),
  aspect_ratio: z.enum(["16:9", "3:4", "1:1", "4:5"]),
  cover_text: z.string().nullish(),
  tagline: z.string().nullish(),
}).loose();

export const InspirationPurposeSchema = z.enum(["reference", "technique"]);

export const InspirationCardSchema = z.object({
  item_key: z.string(),
  title: z.string(),
  platform: z.string(),
  platform_item_id: z.string(),
  duration_seconds: z.number().nonnegative(),
  content_type: z.enum(["video", "post"]),
  submitted_by: InspirationSubmittedBySchema.nullable(),
  has_cover: z.boolean(),
  highlight: z.string(),
  category: z.string().nullable(),
  categories: z.array(z.string()),
  purposes: z.array(InspirationPurposeSchema).default([]),
  concepts: z.array(z.object({ concept_id: z.string(), title: z.string() }).loose()),
  slice: InspirationSliceSchema.nullable(),
  post: InspirationPostSchema.nullable(),
  anchor: z.string().optional(),
}).loose();

export const InspirationItemListSchema = z.object({
  total: z.number().int().nonnegative(),
  items: z.array(InspirationCardSchema),
  all_total: z.number().int().nonnegative().optional(),
  category_counts: z.record(z.string(), z.number().int().nonnegative()).optional(),
  purpose_counts: z.record(InspirationPurposeSchema, z.number().int().nonnegative()).optional(),
}).loose();

export const InspirationTimelineLineSchema = z.object({
  start_seconds: z.number().nonnegative(),
  attribute: z.string().nullable(),
  text: z.string(),
}).loose();

export const InspirationMediaMetaSchema = z.object({
  available: z.boolean(),
  content_type: z.string(),
  object_key: z.string(),
  s3_synced: z.boolean(),
}).loose();

const commentError = z.object({ code: z.string(), message: z.string() }).loose();
const comment = z.object({
  id: z.string(),
  author: z.object({ name: z.string(), is_video_author: z.boolean() }).loose(),
  text: z.string(),
  likes: z.number().int().nonnegative(),
  images: z.array(z.object({ thumb: z.string(), display: z.string() }).loose()).default([]),
}).loose();

const comments = z.object({
  status: z.enum(["not_fetched", "disabled", "ready", "empty", "failed"]).catch("failed"),
  attempted_at: z.string().nullable(),
  fetched_at: z.string().nullable(),
  error: commentError.nullable(),
  refresh_job_id: z.string().min(1).nullable(),
  ai_points: z.array(z.string()),
  total: z.number().int().nonnegative(),
  floors: z.array(comment.extend({
    replies: z.array(comment.extend({
      reply_to_id: z.string().nullish(),
      reply_to_name: z.string().nullish(),
    })).default([]),
  })),
}).loose();

export const InspirationCommentRefreshSchema = z.object({
  item_key: z.string(),
  job_id: z.string().min(1),
  status: z.literal("queued"),
}).loose();

export const InspirationCommentJobSchema = InspirationCommentRefreshSchema.extend({
  status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]).catch("failed"),
  error: commentError.nullable(),
  warnings: z.array(z.string()).default([]),
});

export const InspirationItemDetailSchema = InspirationCardSchema.extend({
  purposes_pinned: z.boolean().optional(),
  url: z.string(),
  author: z.union([z.string(), z.object({ name: z.string() }).loose()]),
  published_at: z.string().nullable(),
  imported_at: z.string().nullish(),
  comments: comments.optional().catch(undefined),
  description: z.string(),
  summary: z.string(),
  timeline: z.array(InspirationTimelineLineSchema).optional(),
  paragraphs: z.array(z.string()).optional(),
  highlight_paragraph: z.number().int().nonnegative().optional(),
  images: z.array(z.string()).optional(),
});

export const InspirationManagementAgentSchema = z.object({
  agent_id: z.string().nullable(),
  agent: z.object({
    id: z.string(),
    name: z.string(),
    avatar_url: z.string().nullable(),
  }).loose().nullable(),
  caller: InspirationCallerSchema,
}).loose();

export const InspirationIngestResultSchema = z.object({
  batch_id: z.string(),
  submissions: z.array(z.object({
    status: z.string(),
    job_id: z.string().nullish(),
    item_key: z.string().optional(),
    code: z.string().optional(),
  }).loose()),
}).loose();

export const InspirationIngestJobsSchema = z.object({
  jobs: z.array(z.object({
    job_id: z.string(),
    batch_id: z.string().nullish(),
    item_key: z.string().nullable(),
    status: z.string(),
    error_code: z.string().nullable(),
    created_at: z.union([z.string(), z.number()]),
    title: z.string().nullish(),
  }).loose()),
}).loose();

export const InspirationSampleSchema = z.object({
  item_key: z.string(),
  note: z.string(),
  start_seconds: z.number().nonnegative().nullish(),
  end_seconds: z.number().positive().nullish(),
  preferred_media: z.enum(["audio", "video"]).nullish(),
  highlight_paragraph: z.number().int().nonnegative().nullish(),
  added_by_type: z.enum(["admin", "member", "ai"]),
  added_by_id: z.string(),
  added_by_name: z.string(),
  state: z.enum(["pending", "ok", "rejected"]),
  requested_at: z.string(),
  decided_by_id: z.string().nullish(),
  decided_at: z.string().nullish(),
  reject_reason: z.string().nullish(),
}).loose();

export const InspirationConceptSchema = InspirationConceptSummarySchema.extend({
  format_version: z.literal(1),
  related_concepts: z.array(z.string()),
  proposed_by: z.record(z.string(), z.unknown()).nullable(),
  definition: z.string(),
  scenarios: z.array(z.string()),
  reject_reason: z.string().nullish(),
});

export const InspirationConceptDetailSchema = InspirationConceptSchema.extend({
  samples: z.array(InspirationSampleSchema.extend({ item: InspirationCardSchema })),
});

export const InspirationConceptListSchema = z.object({
  concepts: z.array(InspirationConceptSummarySchema),
}).loose();

export const InspirationCandidateSchema = z.object({
  category: z.string(),
  score: z.number().nullish(),
  evidence: z.string().nullish(),
}).loose();

export const InspirationConceptSubmissionSchema = z.object({
  record_key: z.string().startsWith("concept:"),
  concept_id: z.string(),
  title: z.string(),
  state: z.enum(["pending", "ok", "rejected"]),
  reject_reason: z.string().nullish(),
}).loose();

export const InspirationReviewItemSchema = z.union([
  z.object({
    review_id: z.string(),
    kind: z.enum(["unsorted", "uncertain"]),
    item: InspirationCardSchema,
    candidates: z.array(InspirationCandidateSchema),
    pending_reason: z.string().nullish(),
  }).loose(),
  z.object({
    review_id: z.string(),
    kind: z.literal("newcat"),
    category: z.string(),
    description: z.string(),
    reason: z.string(),
    evidence: z.array(z.string()),
    evidence_items: z.array(InspirationCardSchema),
  }).loose(),
  z.object({
    review_id: z.string(),
    kind: z.literal("concept"),
    concept: InspirationConceptSchema,
  }).loose(),
  z.object({
    review_id: z.string(),
    kind: z.literal("mount"),
    concept: InspirationConceptSchema,
    sample: InspirationSampleSchema,
    item: InspirationCardSchema,
  }).loose(),
]);

export const InspirationReviewSchema = z.object({
  items: z.array(InspirationReviewItemSchema),
  total: z.number().int().nonnegative(),
}).loose();

export const InspirationSubmissionSchema = z.union([
  z.object({
    record_key: z.string(),
    state: z.enum(["pending", "ok", "rejected"]),
    item: InspirationCardSchema,
    reject_reason: z.string().nullish(),
  }).loose(),
  InspirationConceptSubmissionSchema,
  InspirationSampleSchema.extend({
    record_key: z.string(),
    concept_id: z.string(),
    concept_title: z.string(),
    title: z.string(),
  }).loose(),
]);

export const InspirationSubmissionListSchema = z.object({
  items: z.array(InspirationSubmissionSchema),
  my_pending_count: z.number().int().nonnegative(),
}).loose();

export const InspirationOperationSchema = z.object({
  operation_id: z.string().min(1),
}).loose();

export const InspirationUndoSchema = InspirationOperationSchema.extend({
  undone: z.literal(true),
});

export type InspirationCaller = z.infer<typeof InspirationCallerSchema>;
export type InspirationCategory = z.infer<typeof InspirationCategorySchema>;
export type InspirationConceptSummary = z.infer<typeof InspirationConceptSummarySchema>;
export type InspirationStatus = z.infer<typeof InspirationStatusSchema>;
export type InspirationPurpose = z.infer<typeof InspirationPurposeSchema>;
export type InspirationCard = z.infer<typeof InspirationCardSchema>;
export type InspirationItemList = z.infer<typeof InspirationItemListSchema>;
export type InspirationComments = z.infer<typeof comments>;
export type InspirationItemDetail = z.infer<typeof InspirationItemDetailSchema>;
export type InspirationManagementAgent = z.infer<typeof InspirationManagementAgentSchema>;
export type InspirationIngestResult = z.infer<typeof InspirationIngestResultSchema>;
export type InspirationIngestJob = z.infer<typeof InspirationIngestJobsSchema>["jobs"][number];
export type InspirationSample = z.infer<typeof InspirationSampleSchema>;
export type InspirationConcept = z.infer<typeof InspirationConceptSchema>;
export type InspirationConceptDetail = z.infer<typeof InspirationConceptDetailSchema>;
export type InspirationReviewItem = z.infer<typeof InspirationReviewItemSchema>;
export type InspirationReview = z.infer<typeof InspirationReviewSchema>;
export type InspirationSubmission = z.infer<typeof InspirationSubmissionSchema>;
export type InspirationConceptSubmission = z.infer<typeof InspirationConceptSubmissionSchema>;
export type InspirationSubmissionList = z.infer<typeof InspirationSubmissionListSchema>;
export type InspirationOperation = z.infer<typeof InspirationOperationSchema>;
export type InspirationReviewKind = "all" | "unsorted" | "uncertain" | "newcat" | "concept" | "mount";

export function isInspirationIngestSubmission(
  record: InspirationSubmission,
): record is Extract<InspirationSubmission, { item: InspirationCard }> {
  return "item" in record && record.item !== undefined;
}

export function isInspirationMountSubmission(
  record: InspirationSubmission,
): record is Extract<InspirationSubmission, { item_key: string }> {
  return "item_key" in record;
}

export interface InspirationConceptInput {
  concept_id: string;
  title: string;
  category: string;
  definition?: string;
  scenarios?: string[];
  related_concepts?: string[];
  status?: "proposed";
  reason?: string;
}

export type InspirationConceptUpdate = Partial<Pick<InspirationConceptInput,
  "title" | "category" | "definition" | "scenarios" | "related_concepts"
>> & { status?: InspirationConcept["status"] };

export interface InspirationMountInput {
  item_key: string;
  note?: string;
  start_seconds?: number;
  end_seconds?: number;
  preferred_media?: "audio" | "video";
  highlight_paragraph?: number;
}
