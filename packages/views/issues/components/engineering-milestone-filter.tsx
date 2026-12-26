"use client";

import { engineeringStageNumbers } from "../../projects/components/engineering-utils";
import { createContext, useContext, useMemo } from "react";
import type { EngineeringConfig, EngineeringStage } from "@multica/core/api";
import { useViewStore, useViewStoreApi } from "@multica/core/issues/stores/view-store-context";
import type { Issue } from "@multica/core/types";
import { Flag } from "@multica/ui/icons";
import {
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSub,
  DropdownMenuSubContent, DropdownMenuSubTrigger,
} from "@multica/ui/components/ui/dropdown-menu";
import { useT } from "../../i18n";
import type { FilterChip } from "./filter-chips-bar";

export interface EngineeringIssueConfig {
  engineering: EngineeringConfig;
  issueMilestones: Readonly<Record<string, number>>;
}

export const EngineeringIssuesContext = createContext<EngineeringIssueConfig | null>(null);

export function useMilestoneOptions(stages: readonly EngineeringStage[], bindings: Readonly<Record<string, number>>, current: number, allowNew = false) {
  const { t } = useT("engineering");
  return useMemo(() => {
    const titles = new Map(stages.map(({ stage, title }) => [stage, title.trim()]));
    const numbers = engineeringStageNumbers(titles.keys(), Object.values(bindings), current);
    if (allowNew) numbers.push((numbers.at(-1) ?? 0) + 1);
    return [{ value: 0, label: t(($) => $.milestone.none) }, ...numbers.map((value) => {
      const code = t(($) => $.stage.label, { number: value });
      const title = titles.get(value);
      return { value, label: title ? `${code} · ${title}` : code };
    })];
  }, [stages, bindings, current, allowNew, t]);
}

export function useEngineeringFilterLabel() {
  const config = useContext(EngineeringIssuesContext);
  const { t } = useT("engineering");
  return config ? t(($) => $.milestone.label) : null;
}

export function useEngineeringMilestone() {
  const config = useContext(EngineeringIssuesContext);
  const value = useViewStore((s) => s.engineeringMilestone);
  return config ? value : undefined;
}

export function useEngineeringGanttIssues(issues: Issue[]) {
  const config = useContext(EngineeringIssuesContext);
  const value = useEngineeringMilestone();
  return useMemo(() => config && value !== undefined
    ? issues.filter((issue) => (config.issueMilestones[issue.id] ?? 0) === value)
    : issues, [issues, config, value]);
}

export function useEngineeringChip(): FilterChip | null {
  const config = useContext(EngineeringIssuesContext);
  const value = useEngineeringMilestone();
  const store = useViewStoreApi();
  const { t } = useT("engineering");
  if (!config || value === undefined) return null;
  const title = config.engineering.stages.find((stage) => stage.stage === value)?.title;
  const code = t(($) => $.stage.label, { number: value });
  return {
    key: "milestone", icon: <Flag className="size-3.5" />, label: t(($) => $.milestone.label),
    value: value === 0 ? t(($) => $.milestone.none) : title ? `${code} · ${title}` : code,
    onRemove: () => store.setState({ engineeringMilestone: undefined }),
  };
}

export function EngineeringMilestoneFilter({ children }: { children: React.ReactNode }) {
  const config = useContext(EngineeringIssuesContext);
  if (!config) return null;
  return <MilestoneMenu {...config}>{children}</MilestoneMenu>;
}

function MilestoneMenu({ engineering, issueMilestones, children }: EngineeringIssueConfig & { children: React.ReactNode }) {
  const store = useViewStoreApi();
  const value = useEngineeringMilestone();
  const options = useMilestoneOptions(engineering.stages, issueMilestones, engineering.currentStage);
  return (
    <MilestoneSubmenu options={options} value={value} onChange={(engineeringMilestone) => store.setState({ engineeringMilestone })}>
      {children}
    </MilestoneSubmenu>
  );
}

export function MilestoneSubmenu({ options, value, onChange, disabled, children }: {
  options: ReturnType<typeof useMilestoneOptions>;
  value: number | undefined;
  onChange: (value: number) => void;
  disabled?: boolean;
  children?: React.ReactNode;
}) {
  const { t } = useT("engineering");
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={disabled}>
        <Flag className="size-3.5" />
        <span className="flex-1">{t(($) => $.milestone.label)}</span>
        {children}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-72 min-w-44 max-w-72 overflow-y-auto">
        <DropdownMenuRadioGroup value={value === undefined ? "" : String(value)}
          onValueChange={(next) => onChange(Number(next))}>
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={String(option.value)}>
              <span className="truncate">{option.label}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
