import { lazy } from "react";

export const DagView = lazy(() =>
  import("../dag/dag-view").then((module) => ({ default: module.DagView })),
);
