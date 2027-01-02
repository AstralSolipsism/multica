// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { inspirationKeys } from "../api/labrastro-inspiration-api";
import { InspirationItemDetailSchema, InspirationItemListSchema } from "../api/labrastro-inspiration-schemas";
import contract from "../api/__fixtures__/inspiration-contract.v1.json";
import { patchInspirationPurposes } from "./purposes";

it("updates counts on every page and rolls back only the failed item's contribution", async () => {
  const qc = new QueryClient();
  const detail = InspirationItemDetailSchema.parse(contract.comments_ready);
  const page = InspirationItemListSchema.parse(contract.items_purpose_ai);
  const [video, post] = page.items;
  const itemKey = inspirationKeys.item("ws", detail.platform, detail.platform_item_id);
  const gallery = [...inspirationKeys.gallery("ws"), null, "all", undefined, ""];
  const mount = [...inspirationKeys.mount("ws"), "concept", ""];
  const other = [...inspirationKeys.gallery("ws"), null, "post", undefined, ""];
  const initial = {
    pages: [{ ...page, items: [post!] }, { ...page, items: [video!] }],
    pageParams: [0, 1],
  };
  qc.setQueryData(itemKey, detail);
  qc.setQueryData(gallery, initial);
  qc.setQueryData(mount, { ...page, purpose_counts: undefined });
  qc.setQueryData(other, { pages: [initial.pages[0]], pageParams: [0] });
  const unrelated = qc.getQueryData(other);

  const rollback = await patchInspirationPurposes(qc, "ws", detail, ["technique"]);
  const counts = { reference: 1, technique: 1 };
  expect(qc.getQueryData(itemKey)).toMatchObject({ purposes: ["technique"], purposes_pinned: true });
  expect(qc.getQueryData(gallery)).toMatchObject({
    pages: [
      { items: [post], purpose_counts: counts },
      { items: [{ purposes: ["technique"] }], purpose_counts: counts },
    ],
    pageParams: [0, 1],
  });
  expect(qc.getQueryData(mount)).toMatchObject({ items: [{ purposes: ["technique"] }, post], purpose_counts: undefined });
  expect(qc.getQueryData(other)).toBe(unrelated);

  await patchInspirationPurposes(qc, "ws", InspirationItemDetailSchema.parse(contract.item_post), ["technique"]);
  rollback();
  expect(qc.getQueryData(itemKey)).toEqual(detail);
  expect(qc.getQueryData(gallery)).toMatchObject({
    pages: [
      { items: [{ purposes: ["technique"] }], purpose_counts: counts },
      { items: [video], purpose_counts: counts },
    ],
  });
  expect(qc.getQueryData(mount)).toMatchObject({ items: [video, { purposes: ["technique"] }] });
});
