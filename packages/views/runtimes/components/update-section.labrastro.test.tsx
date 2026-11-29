// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { I18nProvider } from "@multica/core/i18n/react";
import type * as CoreApi from "@multica/core/api";
import enCommon from "../../locales/en/common.json";
import enRuntimes from "../../locales/en/runtimes.json";
import { UpdateSection } from "./update-section";

const TEST_RESOURCES = { en: { common: enCommon, runtimes: enRuntimes } };

vi.mock("@multica/core/api", async (importOriginal) => ({
  ApiError: (await importOriginal<typeof CoreApi>()).ApiError,
  api: {
    initiateUpdate: vi.fn(),
    getUpdateResult: vi.fn(),
    getActiveUpdate: vi.fn().mockResolvedValue(null),
    cancelUpdate: vi.fn(),
  },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("UpdateSection Labrastro feed", () => {
  it("claims no state when the feed's latest version is itself unparseable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ version: "v0.4.40-labrastro.2" }),
      }),
    );

    render(
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <UpdateSection runtimeId="runtime-1" currentVersion="v0.4.17" isOnline />
      </I18nProvider>,
    );

    expect(await screen.findByText("v0.4.17")).toBeInTheDocument();
    expect(screen.queryByText("Latest")).not.toBeInTheDocument();
    expect(screen.queryByText("available")).not.toBeInTheDocument();
    expect(screen.queryByText("Local build")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update" })).not.toBeInTheDocument();
  });
});
