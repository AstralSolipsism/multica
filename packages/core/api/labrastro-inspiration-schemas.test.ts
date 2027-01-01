// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  InspirationCategorySchema,
  InspirationIngestJobsSchema,
  InspirationItemDetailSchema,
  InspirationItemListSchema,
  InspirationReviewItemSchema,
  InspirationStatusSchema,
  InspirationSubmissionSchema,
} from "./labrastro-inspiration-schemas";
// Byte-identical to kb/tests/fixtures at 3291e8158f472afd1e4d7c9309b74f73c1e6f043.
import contract from "./__fixtures__/inspiration-contract.v1.json";

const item = {
  item_key: "bili:1",
  title: "切片",
  platform: "bili",
  platform_item_id: "1",
  duration_seconds: 90,
  content_type: "video",
  submitted_by: null,
  has_cover: true,
  highlight: "重点",
  category: null,
  categories: [],
  concepts: [],
  slice: null,
  post: null,
};

describe("inspiration row compatibility", () => {
  it("preserves the snapshot after failure and isolates unreadable comments from playback", () => {
    const saved = InspirationItemDetailSchema.parse(contract.comments_ready).comments!;
    const failed = InspirationItemDetailSchema.parse(contract.comments_failed_snapshot_kept).comments!;
    expect(failed).toEqual({ ...saved, status: "failed", error: contract.comments_job_failed.error });
    const malformed = { ...saved, floors: [{ ...saved.floors[0], id: 123 }] };
    expect(InspirationItemDetailSchema.parse({ ...contract.comments_ready, comments: malformed }).comments).toBeUndefined();
    expect(InspirationItemDetailSchema.parse(contract.item_local)).toMatchObject({ url: "", imported_at: contract.item_local.imported_at });
    expect(InspirationItemDetailSchema.parse(contract.item_post).comments).toBeUndefined();
  });

  it("defaults legacy purposes without inventing counts or manual confirmation", () => {
    const legacy = InspirationItemListSchema.parse({ total: 1, items: [item] });
    expect(legacy.items[0]?.purposes).toEqual([]);
    expect(legacy.purpose_counts).toBeUndefined();
    const detail = { ...contract.item_video, purposes_pinned: undefined };
    expect(InspirationItemDetailSchema.parse(detail).purposes_pinned).toBeUndefined();
    expect(InspirationItemDetailSchema.safeParse({ ...detail, purposes_pinned: "false" }).success).toBe(false);
    expect(InspirationItemListSchema.safeParse({ total: 1, items: [{ ...item, purposes: ["other"] }] }).success).toBe(false);
    expect(InspirationItemListSchema.safeParse({ ...legacy, purpose_counts: { reference: -1, technique: 0 } }).success).toBe(false);
  });

  it("parses category counts and remains compatible with older kb responses", () => {
    const category = contract.status_ok.categories[0]!;
    expect(InspirationCategorySchema.parse(category).item_count).toBe(category.item_count);
    expect(InspirationItemListSchema.parse(contract.items)).toMatchObject({
      all_total: contract.items.all_total,
      category_counts: contract.items.category_counts,
    });

    const legacyCategory: Record<string, unknown> = { ...category };
    delete legacyCategory.item_count;
    const legacyItems: Record<string, unknown> = { ...contract.items };
    delete legacyItems.all_total;
    delete legacyItems.category_counts;
    expect(InspirationCategorySchema.parse(legacyCategory).item_count).toBeUndefined();
    expect(InspirationItemListSchema.parse(legacyItems)).toMatchObject({ total: contract.items.total });
    expect(InspirationItemListSchema.parse(legacyItems).all_total).toBeUndefined();
    expect(InspirationItemListSchema.parse(legacyItems).category_counts).toBeUndefined();
  });

  it("accepts Unix-second job timestamps alongside the kb ISO timestamp", () => {
    const job = contract.jobs.jobs[0]!;
    expect(InspirationIngestJobsSchema.parse({
      jobs: [{ ...job, created_at: 1767225601 }],
    }).jobs[0]).toMatchObject({ created_at: 1767225601, title: null, batch_id: job.batch_id });
  });

  it("parses the optional administrator health projection", () => {
    const status = {
      caller: { user_id: "admin", name: "管理员", role: "admin" },
      categories: [],
      concepts: [],
      gallery_total: 0,
      my_pending_total: 0,
      ingest_running_total: 0,
      health: {
        status: "degraded",
        model_circuits: ["openai"],
        source_circuits: ["douyin"],
        original_error_count: 2,
        derived_missing_count: 1,
        derived_unsynced_count: 3,
        gpu_deferred: { count: 4, since: 1760000000 },
      },
    };

    expect(InspirationStatusSchema.parse(status)).toMatchObject({ health: status.health });
    const withoutHealth: Record<string, unknown> = { ...status };
    delete withoutHealth.health;
    expect(InspirationStatusSchema.parse(withoutHealth)).not.toHaveProperty("health");
  });

  it("accepts null and omitted reject reasons for every submission kind", () => {
    const ingest = contract.my_submissions.items[0]!;

    expect(InspirationSubmissionSchema.parse({ ...ingest, reject_reason: null }))
      .toMatchObject({ record_key: ingest.record_key, reject_reason: null });

    for (const submission of contract.my_submissions.items) {
      const omitted: Record<string, unknown> = { ...submission };
      delete omitted.reject_reason;

      expect(InspirationSubmissionSchema.parse({ ...submission, reject_reason: null }).reject_reason).toBeNull();
      expect(InspirationSubmissionSchema.parse(omitted)).not.toHaveProperty("reject_reason");
      expect(InspirationSubmissionSchema.parse(submission).reject_reason).toBe(submission.reject_reason);
    }
  });

  it("retains created_at and other additional fields on review and submission rows", () => {
    const review = InspirationReviewItemSchema.parse({
      review_id: "item:a",
      kind: "uncertain",
      item,
      candidates: [],
      created_at: "2026-01-01",
    });
    const submission = InspirationSubmissionSchema.parse({
      record_key: "ingest:a",
      state: "ok",
      item,
      reject_reason: "",
      created_at: "2026-01-01",
    });

    expect(review).toMatchObject({ created_at: "2026-01-01" });
    expect(submission).toMatchObject({ created_at: "2026-01-01" });
  });

  it("parses concept review and submission rows", () => {
    const concept = {
      concept_id: "rhythm",
      title: "节奏",
      category: "音乐",
      status: "proposed",
      format_version: 1,
      related_concepts: [],
      proposed_by: { user_id: "member-1", reason: "补充音乐概念" },
      definition: "音乐的时间组织",
      scenarios: [],
    };

    expect(InspirationReviewItemSchema.parse({
      review_id: "concept:rhythm",
      kind: "concept",
      concept,
    })).toMatchObject({ review_id: "concept:rhythm", kind: "concept" });
    expect(InspirationSubmissionSchema.parse({
      record_key: "concept:rhythm",
      concept_id: "rhythm",
      title: "节奏",
      state: "rejected",
      reject_reason: "重名",
    })).toMatchObject({ record_key: "concept:rhythm", state: "rejected", reject_reason: "重名" });
  });

  it("rejects malformed mount rows instead of accepting them as concepts", () => {
    const mount = {
      record_key: "mount:c:bili:1",
      concept_id: "c",
      concept_title: "构图",
      title: "挂载条目",
      item_key: "bili:1",
      note: "挂载说明",
      start_seconds: null,
      end_seconds: null,
      highlight_paragraph: null,
      added_by_type: "member",
      added_by_id: "member-1",
      added_by_name: "成员",
      state: "pending",
      requested_at: "2026-12-21T08:00:00Z",
      reject_reason: "",
    };
    const missingItemKey: Record<string, unknown> = { ...mount };
    delete missingItemKey.item_key;

    expect(InspirationSubmissionSchema.safeParse(missingItemKey).success).toBe(false);
    expect(InspirationSubmissionSchema.safeParse({ ...mount, note: { text: "对象" } }).success).toBe(false);
  });

  it("still rejects known rows with missing required fields", () => {
    expect(InspirationReviewItemSchema.safeParse({
      review_id: "item:a",
      kind: "uncertain",
      item,
      created_at: "2026-01-01",
    }).success).toBe(false);
    expect(InspirationSubmissionSchema.safeParse({
      record_key: "ingest:a",
      state: "ok",
      reject_reason: "",
      created_at: "2026-01-01",
    }).success).toBe(false);
  });
});
