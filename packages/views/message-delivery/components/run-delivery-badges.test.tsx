// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithI18n } from "../../test/i18n";
import { RunDeliveryBadges, type RunBadges } from "./run-delivery-badges";

function delivery(id: string) {
  return {
    id,
    requested_by: null,
    workspace_id: "ws-1",
    route_id: "route-1",
    route_revision: 1,
    autopilot_id: "ap-1",
    run_id: "run-1",
    source_kind: "run_only",
    status: "sent",
    attempts: 1,
    next_attempt_at: null,
    error_code: null,
    last_error: null,
    shard_total: 1,
    installation_id: "inst-1",
    target_key: "member:user-1",
    delivered_at: null,
    first_attempt_at: null,
    created_at: "2026-09-08T02:30:01Z",
    updated_at: "2026-09-08T02:30:02Z",
  };
}

function renderBadges(badges: RunBadges) {
  const onOpenDelivery = vi.fn();
  const onOpenRunList = vi.fn();
  const { container } = renderWithI18n(
    <RunDeliveryBadges runId="run-1" badges={badges}
      onOpenDelivery={onOpenDelivery} onOpenRunList={onOpenRunList} />,
  );
  return { container, onOpenDelivery, onOpenRunList };
}

describe("RunDeliveryBadges", () => {
  afterEach(cleanup);

  it("opens the selected row or all deliveries including overflow", async () => {
    const rows = ["sent", "failed", "queued"].map((status) => ({ ...delivery(status), status, total: 5 }));
    const { onOpenDelivery, onOpenRunList } = renderBadges({ "run-1": rows });
    const user = userEvent.setup();
    expect(screen.getAllByRole("button", { name: /view delivery:/i })).toHaveLength(3);
    await user.click(screen.getByRole("button", { name: /view delivery: failed/i }));
    expect(onOpenDelivery).toHaveBeenCalledWith(rows[1]);
    await user.click(screen.getByText("+2"));
    expect(onOpenRunList).toHaveBeenCalledWith("run-1");
  });

  it("hides errors and empty results", () => {
    expect(renderBadges(undefined).container).toBeEmptyDOMElement();
    expect(renderBadges({}).container).toBeEmptyDOMElement();
  });

  it("marks an unconfirmed batch as unsupported", () => {
    renderBadges(null);
    expect(screen.getByText(/isn't supported by this server/i)).toBeInTheDocument();
  });
});
