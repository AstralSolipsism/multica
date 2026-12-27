import { createContext, type ComponentType } from "react";
import type { ImpactRequest } from "@multica/core/projects/queries";

export const IssueImpactPreview = createContext<ComponentType<{
  projectId: string;
  request: ImpactRequest;
}> | null>(null);
