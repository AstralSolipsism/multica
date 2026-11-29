// @vitest-environment jsdom

/** OL-193: table mode forwards the table's loaded rows, not surfaceIssues. */

import { cleanup } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "../../test/i18n";

const headerProps = vi.hoisted(() => ({
  current: undefined as Record<string, unknown> | undefined,
}));

const surfaceContext = vi.hoisted(() => ({
  controller: { surfaceIssues: [] },
  summaryScopeIssues: [{ id: "issue-1", identifier: "TES-1" }],
}));

vi.mock("@multica/core/issues/stores/issues-scope-store", () => ({
  useIssuesScope: () => "all",
}));

vi.mock("../../chat/use-start-chat-with-draft", () => ({
  useStartChatWithDraft: () => null,
}));

vi.mock("../surface/issue-surface", () => ({
  IssueSurface: ({
    renderHeader,
  }: {
    renderHeader: (context: typeof surfaceContext) => React.ReactNode;
  }) => <>{renderHeader(surfaceContext)}</>,
}));

vi.mock("../../issue-views/view-header", () => ({
  IssueViewHeader: (props: Record<string, unknown>) => {
    headerProps.current = props;
    return null;
  },
}));

import { IssuesPage } from "./issues-page";

beforeEach(() => {
  cleanup();
  headerProps.current = undefined;
});

describe("IssuesPage tip anchor scope (OL-193)", () => {
  it("forwards the surface's per-view loaded issues to IssueViewHeader", () => {
    renderWithI18n(<IssuesPage />);
    expect(headerProps.current?.tipAnchorScopeIssues).toBe(
      surfaceContext.summaryScopeIssues,
    );
  });
});
