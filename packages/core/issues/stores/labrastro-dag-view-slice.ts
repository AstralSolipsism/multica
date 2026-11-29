import { VIEW_MODE_CAPABILITIES, type ViewMode } from "../surface/view-mode";
import { DAG_OVERVIEW_VIEWPORT_KEY, sanitizeDagPersisted } from "./dag-preferences";

export type { ViewMode } from "../surface/view-mode";

/** Direction of a DAG neighborhood highlight, anchored at a canvas node.
 *  "both" is the click-cycle's all upstream + downstream mode. */
export type DagFocusWay = "upstream" | "downstream" | "both";
export interface DagFocusState {
  nodeId: string;
  way: DagFocusWay;
}
/** Historical shared-view values retained at the data boundary. The current
 * DAG canvas always renders task-line containers. New definitions use parent. */
export type DagGrouping = "project" | "parent" | "none";
/** Representative id namespace for task-line cards on the DAG overview. */
export const DAG_ISSUE_REP_PREFIX = "issue:";
/** One remembered viewport per DAG level ("overview" or `line:<rootId>`). */
export interface DagViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface LabrastroCardProperties {
  cost: boolean;
}

export const LABRASTRO_CARD_PROPERTY_OPTIONS = [
  { key: "cost", label: "Cost" },
] as const;

export const LABRASTRO_DEFAULT_CARD_PROPERTIES: Readonly<LabrastroCardProperties> = {
  cost: true,
};

export function labrastroCardPropertyOptionsForView<K extends string>(
  viewMode: ViewMode,
  options: { key: K; label: string }[],
) {
  if (!VIEW_MODE_CAPABILITIES[viewMode].cardProperties) return [];
  if (viewMode === "list") {
    return options.filter((option) => option.key !== "description" && option.key !== "cost");
  }
  if (viewMode === "dag") {
    return options.filter((option) => option.key === "cost");
  }
  return options;
}

export function labrastroSortOptionsForView<T extends { value: string }>(
  viewMode: ViewMode,
  grouping: string,
  options: T[],
) {
  if (!VIEW_MODE_CAPABILITIES[viewMode].ordering) return [];
  if (grouping !== "status") {
    return options.filter((option) => option.value !== "position");
  }
  return options;
}

export interface LabrastroDagViewState {
  /** Shared-view metadata; see DagGrouping. */
  dagGrouping: DagGrouping;
  /** Preferred DAG renderer, persisted by the workspace-aware view store. */
  dagRenderer: "star" | "legacy";
  setDagRenderer: (renderer: "star" | "legacy") => void;
  /** DAG's own display switch: show task lines and single tasks that already
   *  reached a done/closed category. Off by default — finished work hides. */
  dagShowCompleted: boolean;
  /** Show satisfied cross-line dependencies (overview edges and the line
   *  view's external side cards). Off by default; saved into view definitions. */
  dagShowSatisfiedDependencies: boolean;
  /** Underlying DAG level: `null` is the overview, otherwise a line's root issue
   *  id ("independent:root" for the independent grid). Persisted per user,
   *  never written into saved views. */
  dagLineId: string | null;
  /** Focus overlays the remembered overview/line level; persisted per user. */
  dagFocusIssueId: string | null;
  /** Selection to restore on exit; session only. */
  dagFocusReturnSelection: string | null;
  enterDagFocus: (issueId: string) => void;
  exitDagFocus: () => void;
  /** Set when the user deliberately returns to the overview: suppresses the
   *  single-line auto-entry until they enter a line again. */
  dagOverviewPinned: boolean;
  /** Last viewport per level key ("overview" / `line:<id>` / `focus:<id>`). */
  dagViewports: Record<string, DagViewport>;
  /** Session selection; excluded from persisted/shared view definitions. */
  dagSelectedNodeId: string | null;
  /** Session neighborhood highlight anchored at the selected node. */
  dagFocus: DagFocusState | null;
  /** Session bus selection: the raw dependency IDs running through a clicked
   *  trunk segment. Selecting a node (or changing levels) clears it. */
  dagSelectedDependencyIds: string[] | null;
  /** Persist the live viewport under a level key. */
  setDagViewportFor: (key: string, viewport: DagViewport) => void;
  setDagSelectedNodeId: (id: string | null) => void;
  setDagFocus: (focus: DagFocusState | null) => void;
  setDagSelectedDependencyIds: (ids: string[] | null) => void;
  toggleDagShowCompleted: () => void;
  toggleDagShowSatisfiedDependencies: () => void;
  /** Low-level level change (restore/auto-entry/correction): clears the
   *  session selection and focus, keeps `dagOverviewPinned` untouched. */
  setDagLineId: (lineId: string | null) => void;
  /** User deliberately enters a line: re-arms the single-line auto-entry. */
  enterDagLine: (lineId: string) => void;
  /** User deliberately returns to the overview: pins it and optionally selects
   *  the line card they came from. */
  exitDagLine: (selectCardId?: string | null) => void;
}

type DagViewSet = (
  partial:
    | Partial<LabrastroDagViewState>
    | ((state: LabrastroDagViewState) => Partial<LabrastroDagViewState>),
) => void;

export const labrastroDagViewSlice = (set: DagViewSet): LabrastroDagViewState => ({
  dagGrouping: "parent",
  dagRenderer: "star",
  setDagRenderer: (dagRenderer) => set({ dagRenderer }),
  dagShowCompleted: false,
  dagShowSatisfiedDependencies: false,
  dagLineId: null,
  dagFocusIssueId: null,
  dagFocusReturnSelection: null,
  dagOverviewPinned: false,
  dagViewports: {},
  dagSelectedNodeId: null,
  dagFocus: null,
  dagSelectedDependencyIds: null,
  setDagViewportFor: (key, viewport) =>
    set((state) => {
      // Bounded per-user history: keep the 50 most recently written levels,
      // but never evict the overview slot — every return path lands there.
      const entries = Object.entries(state.dagViewports).filter(([k]) => k !== key);
      while (entries.length >= 50) {
        const oldest = entries.findIndex(([k]) => k !== DAG_OVERVIEW_VIEWPORT_KEY);
        if (oldest === -1) break;
        entries.splice(oldest, 1);
      }
      entries.push([key, viewport]);
      return { dagViewports: Object.fromEntries(entries) };
    }),
  setDagSelectedNodeId: (dagSelectedNodeId) =>
    set({ dagSelectedNodeId, dagFocus: null, dagSelectedDependencyIds: null }),
  setDagFocus: (dagFocus) => set({ dagFocus }),
  setDagSelectedDependencyIds: (dagSelectedDependencyIds) =>
    set({ dagSelectedDependencyIds, dagSelectedNodeId: null, dagFocus: null }),
  toggleDagShowCompleted: () =>
    set((state) => ({ dagShowCompleted: !state.dagShowCompleted })),
  toggleDagShowSatisfiedDependencies: () =>
    set((state) => ({
      dagShowSatisfiedDependencies: !state.dagShowSatisfiedDependencies,
    })),
  enterDagFocus: (dagFocusIssueId) =>
    set((state) => ({
      dagFocusIssueId,
      dagFocusReturnSelection: state.dagFocusIssueId
        ? state.dagFocusReturnSelection : state.dagSelectedNodeId,
      dagSelectedNodeId: null,
      dagFocus: null,
      dagSelectedDependencyIds: null,
    })),
  exitDagFocus: () =>
    set((state) => ({
      dagFocusIssueId: null,
      dagSelectedNodeId: state.dagFocusReturnSelection,
      dagFocusReturnSelection: null,
      dagFocus: null,
      dagSelectedDependencyIds: null,
    })),
  setDagLineId: (dagLineId) =>
    set({
      dagLineId,
      dagFocusIssueId: null,
      dagFocusReturnSelection: null,
      dagSelectedNodeId: null,
      dagFocus: null,
      dagSelectedDependencyIds: null,
    }),
  enterDagLine: (dagLineId) =>
    set({
      dagLineId,
      dagFocusIssueId: null,
      dagFocusReturnSelection: null,
      dagOverviewPinned: false,
      dagSelectedNodeId: null,
      dagFocus: null,
      dagSelectedDependencyIds: null,
    }),
  exitDagLine: (selectCardId) =>
    set({
      dagLineId: null,
      dagFocusIssueId: null,
      dagFocusReturnSelection: null,
      dagOverviewPinned: true,
      dagSelectedNodeId: selectCardId ?? null,
      dagFocus: null,
      dagSelectedDependencyIds: null,
    }),
});

export function labrastroDagViewPersisted(state: LabrastroDagViewState) {
  return {
    dagGrouping: state.dagGrouping,
    dagRenderer: state.dagRenderer,
    dagShowCompleted: state.dagShowCompleted,
    dagShowSatisfiedDependencies: state.dagShowSatisfiedDependencies,
    dagLineId: state.dagLineId,
    dagFocusIssueId: state.dagFocusIssueId,
    dagOverviewPinned: state.dagOverviewPinned,
    dagViewports: state.dagViewports,
  };
}

export function splitLabrastroViewPersisted<T extends LabrastroDagViewState>(persisted: unknown) {
  const {
    dagCollapsedIds: _legacyFolds,
    dagExpandedIds: _legacyExpanded,
    dagIndependentExpanded: _legacyIndependent,
    dagDirection: _legacyDirection,
    dagViewport: legacyViewport,
    ...preferences
  } = (persisted ?? {}) as Partial<T> & {
    dagCollapsedIds?: unknown;
    dagExpandedIds?: unknown;
    dagIndependentExpanded?: unknown;
    dagDirection?: unknown;
    dagViewport?: unknown;
  };
  return { p: preferences as Partial<T>, legacyViewport };
}

export function mergeLabrastroViewPersisted<T extends LabrastroDagViewState & { viewMode: ViewMode }>(
  p: Partial<T>,
  current: T,
  legacyViewport: unknown,
) {
  return {
    viewMode: p.viewMode && Object.hasOwn(VIEW_MODE_CAPABILITIES, p.viewMode)
      ? p.viewMode
      : current.viewMode,
    ...sanitizeDagPersisted({ ...p, dagViewport: legacyViewport }, current),
  };
}
