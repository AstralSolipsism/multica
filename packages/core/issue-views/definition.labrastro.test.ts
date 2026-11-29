import { describe, expect, it } from "vitest";
import { createStore } from "zustand/vanilla";
import { viewStoreSlice, type IssueViewState } from "../issues/stores/view-store";
import {
  isIssueViewModified,
  issueViewDefinitionFromState,
  issueViewSeedDefinition,
} from "./definition";

function liveStateFor(view: { query: Record<string, unknown>; display: Record<string, unknown> }) {
  const store = createStore<IssueViewState>()(viewStoreSlice);
  const seed = issueViewSeedDefinition(view);
  store.setState({ ...seed.query, ...seed.display } as Partial<IssueViewState>);
  return store;
}

describe("DAG display in a saved view", () => {
  const view = {
    query: {},
    display: {
      viewMode: "dag",
      dagGrouping: "parent",
      dagShowCompleted: true,
      dagShowSatisfiedDependencies: true,
    },
  };

  it("round-trips shared DAG settings without saving personal graph state", () => {
    const store = liveStateFor(view);
    expect(store.getState()).toMatchObject({
      viewMode: "dag",
      dagGrouping: "parent",
      dagShowCompleted: true,
      dagShowSatisfiedDependencies: true,
    });

    store.setState({
      dagLineId: "line:issue-1",
      dagFocusIssueId: "issue-1",
      dagFocusReturnSelection: "issue-2",
      dagOverviewPinned: true,
      dagViewports: { overview: { x: 1, y: 2, zoom: 0.5 } },
      dagSelectedNodeId: "issue-2",
      dagSelectedDependencyIds: ["dependency-1"],
    });
    const state = store.getState();
    const { display } = issueViewDefinitionFromState(state);
    expect(display).toMatchObject(view.display);
    for (const key of [
      "dagLineId",
      "dagFocusIssueId",
      "dagFocusReturnSelection",
      "dagOverviewPinned",
      "dagViewports",
      "dagSelectedNodeId",
      "dagSelectedDependencyIds",
      "dagFocus",
    ]) {
      expect(display).not.toHaveProperty(key);
    }
    expect(isIssueViewModified(view, state)).toEqual({ filters: false, display: false });
  });
});
