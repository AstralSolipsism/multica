import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { inspirationKeys } from "../api/labrastro-inspiration-api";
import {
  InspirationPurposeSchema,
  type InspirationItemDetail,
  type InspirationItemList,
  type InspirationPurpose,
} from "../api/labrastro-inspiration-schemas";
import { markForCoalescedRefresh } from "../realtime/coalesced-refresh";

type ItemList = InfiniteData<InspirationItemList> | InspirationItemList;

function listKeys(wsId: string) {
  return [inspirationKeys.gallery(wsId), inspirationKeys.mount(wsId)];
}

// The PUT returns an operation ID only. Batch its reconciliation with the WS echo.
// A previously absent card can enter a filtered list or affect its counts.
export function refreshInspirationPurposes(qc: QueryClient, wsId: string, platform: string, id: string) {
  markForCoalescedRefresh(qc, wsId, [
    { queryKey: inspirationKeys.item(wsId, platform, id), exact: true },
    ...listKeys(wsId).map((queryKey) => ({ queryKey })),
  ]);
}

function findCard(data: ItemList, itemKey: string) {
  for (const page of "items" in data ? [data] : data.pages) {
    const card = page.items.find((item) => item.item_key === itemKey);
    if (card) return card;
  }
  return undefined;
}

function patchList(data: ItemList, itemKey: string, before: InspirationPurpose[], after: InspirationPurpose[]): ItemList {
  // Counts represent the whole result, even if the card is on a later page.
  function patchPage(page: InspirationItemList) {
    const counts = page.purpose_counts && { ...page.purpose_counts };
    if (counts) {
      for (const key of InspirationPurposeSchema.options) {
        counts[key] = Math.max(0, counts[key] + Number(after.includes(key)) - Number(before.includes(key)));
      }
    }
    return {
      ...page,
      purpose_counts: counts,
      items: page.items.map((item) => item.item_key === itemKey ? { ...item, purposes: after } : item),
    };
  }
  return "items" in data ? patchPage(data) : { ...data, pages: data.pages.map(patchPage) };
}

export async function patchInspirationPurposes(
  qc: QueryClient,
  wsId: string,
  { platform, platform_item_id: id, item_key: itemKey }: InspirationItemDetail,
  next: InspirationPurpose[],
) {
  const detailKey = inspirationKeys.item(wsId, platform, id);
  const snapshots = listKeys(wsId).flatMap((queryKey) => qc.getQueriesData<ItemList>({ queryKey }))
    .flatMap(([key, data]) => {
      const card = data && findCard(data, itemKey);
      return card ? [{ key, purposes: card.purposes }] : [];
    });
  await Promise.all([
    qc.cancelQueries({ queryKey: detailKey, exact: true }),
    ...snapshots.map(({ key }) => qc.cancelQueries({ queryKey: key, exact: true })),
  ]);

  const detail = qc.getQueryData<InspirationItemDetail>(detailKey);
  if (detail) qc.setQueryData(detailKey, { ...detail, purposes: next, purposes_pinned: true });

  function updateLists(rollback: boolean) {
    for (const { key, purposes } of snapshots) {
      qc.setQueryData<ItemList>(key, (current) => {
        const card = current && findCard(current, itemKey);
        if (!current || !card) return undefined;
        return patchList(current, itemKey, card.purposes, rollback ? purposes : next);
      });
    }
  }
  updateLists(false);

  // Roll back only this card's delta, preserving other edits and newly loaded pages.
  return () => {
    if (detail) {
      qc.setQueryData<InspirationItemDetail>(detailKey, (current) => current && {
        ...current, purposes: detail.purposes, purposes_pinned: detail.purposes_pinned,
      });
    }
    updateLists(true);
  };
}
