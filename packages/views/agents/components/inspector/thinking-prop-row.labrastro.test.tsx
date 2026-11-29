// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, screen, waitFor } from "@testing-library/react";
import type { RuntimeModel, RuntimeModelListRequest } from "@multica/core/types";
import { renderWithI18n } from "../../../test/i18n";

const mockInitiateListModels = vi.hoisted(() => vi.fn());
const mockGetListModelsResult = vi.hoisted(() => vi.fn());

vi.mock("@multica/core/api", () => ({
  api: {
    initiateListModels: (...args: unknown[]) => mockInitiateListModels(...args),
    getListModelsResult: (...args: unknown[]) => mockGetListModelsResult(...args),
  },
}));

import { ThinkingPropRow } from "./thinking-prop-row";

const DEVECO_MODEL: RuntimeModel = {
  id: "deveco/glm-5.2",
  label: "GLM-5.2",
  thinking: {
    supported_levels: [
      { value: "high", label: "High" },
      { value: "max", label: "Max" },
    ],
  },
};

const result: RuntimeModelListRequest = {
  id: "req-1",
  runtime_id: "runtime-1",
  status: "completed",
  models: [DEVECO_MODEL],
  supported: true,
  created_at: "2026-05-20T00:00:00Z",
  updated_at: "2026-05-20T00:00:00Z",
};

describe("ThinkingPropRow deveco", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInitiateListModels.mockResolvedValue(result);
    mockGetListModelsResult.mockResolvedValue(result);
  });
  afterEach(cleanup);

  it("hides the picker for an empty deveco model — no catalog entry is deveco's real default (OL-1007)", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <ThinkingPropRow
          runtimeId="runtime-1"
          runtimeOnline
          provider="deveco"
          model=""
          value=""
          canEdit
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(mockInitiateListModels).toHaveBeenCalled());
    await expect(screen.findByText("Thinking")).rejects.toThrow();
    expect(screen.queryByText("Max")).toBeNull();
    queryClient.clear();
  });
});
