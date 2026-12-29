"use client";

import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@multica/ui/components/ui/alert-dialog";
import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Info, LoaderCircle, Pencil, Plus } from "@multica/ui/icons";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { Input } from "@multica/ui/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@multica/ui/components/ui/sheet";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@multica/ui/components/ui/tooltip";
import { cn } from "@multica/ui/lib/utils";
import type { EngineeringConfig, EngineeringStage as EngineeringStageConfig } from "@multica/core/api";
import type { MemberWithUser } from "@multica/core/types";
import { useT } from "../../i18n";
import { EngineeringReleasePolicy } from "./engineering-release-policy";
import { EngineeringSkills } from "./engineering-skills";
import type { EngineeringRoadmap, StrixnovaSkillBinding } from "./wiki/engineering-utils";

interface EngineeringSettingsProps {
  config: EngineeringConfig;
  roadmap: EngineeringRoadmap;
  stagesLoading: boolean;
  stagesError: boolean;
  members: readonly MemberWithUser[];
  pending: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  skillBindings: readonly StrixnovaSkillBinding[];
  skillsLoading: boolean;
  skillsError: boolean;
  onSkillsRetry: () => void;
  canEdit: boolean;
  canDecide: boolean;
  onChange: (data: {
    enabled?: boolean;
    currentStage?: number;
    deciderMemberIds?: string[];
    stages?: EngineeringStageConfig[];
  }, unbind?: string[]) => Promise<boolean>;
}

export function EngineeringSettings({
  config,
  roadmap,
  stagesLoading,
  stagesError,
  members,
  pending,
  open,
  onOpenChange,
  skillBindings,
  skillsLoading,
  skillsError,
  onSkillsRetry,
  canEdit,
  canDecide,
  onChange,
}: EngineeringSettingsProps) {
  const { t } = useT("engineering");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<{ stage: number; title: string; goal: string; isNew: boolean } | null>(null);
  const [deleting, setDeleting] = useState<number | null>(null);
  useEffect(() => {
    if (!open) {
      setEditing(null);
      setDeleting(null);
    }
  }, [open]);

  const visibleMembers = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return normalized ? members.filter((member) => `${member.name} ${member.email ?? ""}`.toLocaleLowerCase().includes(normalized)) : members;
  }, [members, query]);

  const sortedConfiguredStages = useMemo(
    () => [...config.stages].sort((a, b) => a.stage - b.stage),
    [config.stages],
  );
  const nextStage = (roadmap.stages.at(-1)?.stage ?? 0) + 1;
  const target = roadmap.stages.find((stage) => stage.stage === deleting);
  const remaining = roadmap.stages.filter((stage) => stage !== target);
  const adjacent = remaining.find((stage) => stage.stage > config.currentStage) ?? remaining.at(-1);
  const removeStage = async () => {
    if (!target) return;
    const stages = config.stages.filter((item) => item.stage !== target.stage);
    const currentStage = target.stage === config.currentStage ? adjacent?.stage ?? 1
      : Math.min(config.currentStage, (remaining.at(-1)?.stage ?? 0) + 1);
    if (await onChange({ stages, currentStage }, target.tasks.map((task) => task.id))) setDeleting(null);
  };
  const statusLabels = useMemo(() => ({
    completed: t(($) => $.stage.status.completed),
    review: t(($) => $.stage.status.review),
    current: t(($) => $.stage.status.current),
    locked: t(($) => $.stage.status.locked),
  }), [t]);

  const saveStage = async () => {
    if (!editing?.title.trim()) return;
    const title = editing.title.trim();
    const goal = editing.goal.trim();
    const next = editing.isNew
      ? [...config.stages, { stage: editing.stage, title, goal }]
      : config.stages.some((stage) => stage.stage === editing.stage)
        ? config.stages.map((stage) => stage.stage === editing.stage ? { ...stage, title, goal } : stage)
        : [...config.stages, { stage: editing.stage, title, goal }];
    next.sort((a, b) => a.stage - b.stage);
    const resume = editing.isNew && config.currentStage > editing.stage;
    if (await onChange({ stages: next, ...(resume ? { currentStage: editing.stage } : {}) })) setEditing(null);
  };

  const canMoveStage = (stageNumber: number, direction: -1 | 1) => {
    if (stagesLoading || stagesError) return false;
    const index = sortedConfiguredStages.findIndex((stage) => stage.stage === stageNumber);
    if (index < 0) return false;
    const target = sortedConfiguredStages[index + direction];
    if (!target) return false;
    const currentSummary = roadmap.stages.find((stage) => stage.stage === stageNumber);
    const targetSummary = roadmap.stages.find((stage) => stage.stage === target.stage);
    return !!currentSummary && currentSummary.stage > config.currentStage && currentSummary.total === 0
      && !!targetSummary && targetSummary.stage > config.currentStage && targetSummary.total === 0;
  };

  const moveStage = async (stageNumber: number, direction: -1 | 1) => {
    if (!canMoveStage(stageNumber, direction)) return;
    const index = sortedConfiguredStages.findIndex((stage) => stage.stage === stageNumber);
    const targetNumber = sortedConfiguredStages[index + direction]!.stage;
    const next = sortedConfiguredStages.map((stage) => ({
      ...stage,
      stage: stage.stage === stageNumber ? targetNumber : stage.stage === targetNumber ? stageNumber : stage.stage,
    })).sort((a, b) => a.stage - b.stage);
    await onChange({ stages: next });
  };

  const renderStageForm = () => {
    if (!editing) return null;
    return (
      <div className="space-y-2" data-settings-stage-form={editing.stage}>
        <div className="text-caption font-medium text-muted-foreground">
          {t(($) => $.stage.label, { number: editing.stage })}
        </div>
        <Input
          aria-label={t(($) => $.stage.nameLabel)}
          placeholder={t(($) => $.stage.nameLabel)}
          value={editing.title}
          maxLength={60}
          disabled={pending}
          autoFocus
          onChange={(event) => setEditing({ ...editing, title: event.target.value })}
        />
        {editing.title.length >= 50 && <div className="text-right text-caption tabular-nums text-muted-foreground">{editing.title.length}/60</div>}
        <Textarea
          aria-label={t(($) => $.stage.goalLabel)}
          placeholder={t(($) => $.stage.goalLabel)}
          value={editing.goal}
          maxLength={280}
          rows={2}
          disabled={pending}
          onChange={(event) => setEditing({ ...editing, goal: event.target.value })}
        />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setEditing(null)}>
            {t(($) => $.actions.cancel)}
          </Button>
          <Button type="button" size="sm" disabled={pending || !editing.title.trim()} onClick={() => void saveStage()}>
            {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {t(($) => $.actions.save)}
          </Button>
        </div>
      </div>
    );
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" overlayClassName="bg-black/24 supports-backdrop-filter:backdrop-blur-none" className="w-[420px] max-w-[92%] gap-0 p-0 sm:max-w-[420px]" data-engineering-region="settings">
        <SheetHeader className="border-b pr-12">
          <SheetTitle className="flex items-center gap-2">{pending ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}{t(($) => $.settings.title)}</SheetTitle>
          <SheetDescription>{t(($) => $.messages.serverAuthoritative)}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <section className="border-b p-4" data-engineering-stages>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                <h2 className="text-label font-medium">{t(($) => $.stage.flowLabel)}</h2>
                {canDecide && sortedConfiguredStages.length > 1 ? (
                  <Tooltip>
                    <TooltipTrigger render={<Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground" aria-label={t(($) => $.stage.reorderHint)}><Info aria-hidden="true" /></Button>} />
                    <TooltipContent side="top" className="max-w-64">{t(($) => $.stage.reorderHint)}</TooltipContent>
                  </Tooltip>
                ) : null}
              </div>
              {canDecide ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-caption"
                  disabled={pending || editing?.isNew || stagesLoading || stagesError}
                  onClick={() => { setDeleting(null); setEditing({ stage: nextStage, title: "", goal: "", isNew: true }); }}
                >
                  <Plus aria-hidden="true" />
                  {t(($) => $.stage.add)}
                </Button>
              ) : null}
            </div>
            <ul className="mt-3 divide-y rounded-md border empty:hidden">
              {roadmap.stages.map((stage) => {
                const isEditingRow = editing !== null && !editing.isNew && editing.stage === stage.stage;
                const isConfigured = sortedConfiguredStages.some((item) => item.stage === stage.stage);
                return (
                  <li key={stage.stage} className="p-3" data-settings-stage={stage.stage}>
                    {target === stage && !stage.total ? (
                      <div className="flex items-center gap-2 text-label">
                        <span className="mr-auto">{t(($) => $.stage.deleteTitle, { stage: stage.stage })}</span>
                        <Button variant="ghost" size="sm" disabled={pending} onClick={() => setDeleting(null)}>{t(($) => $.actions.cancel)}</Button>
                        <Button variant="destructive" size="sm" disabled={pending} onClick={() => void removeStage()}>{t(($) => $.stage.delete)}</Button>
                      </div>
                    ) : isEditingRow ? renderStageForm() : (
                      <>
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="shrink-0 text-caption font-medium">{t(($) => $.stage.label, { number: stage.stage })}</span>
                            <Badge variant={stage.stage === config.currentStage ? "default" : "secondary"} className={cn("h-5 px-1.5 text-micro", stage.status === "completed" && "text-success")}>
                              {statusLabels[stage.status]}
                            </Badge>
                          </div>
                          <span className="shrink-0 text-caption text-muted-foreground tabular-nums">
                            {stage.closed}/{stage.total}
                            {stage.status === "completed" && stage.total > stage.closed ? ` · ${t(($) => $.stage.leftover, { count: stage.total - stage.closed })}` : ""}
                          </span>
                        </div>
                        <div className="mt-1 truncate text-label font-medium">
                          {stage.title || t(($) => $.stage.default, { number: stage.stage })}
                        </div>
                        {stage.goal ? (
                          <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap text-caption text-muted-foreground">{stage.goal}</p>
                        ) : null}
                        {canDecide ? (
                          <div className="mt-2 flex items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-3">
                              <Button
                                type="button"
                                variant="link"
                                size="sm"
                                className="h-auto gap-1 p-0 text-caption"
                                disabled={pending}
                                onClick={() => setEditing({ stage: stage.stage, title: stage.title, goal: stage.goal, isNew: false })}
                              >
                                <Pencil className="size-3" aria-hidden="true" />
                                {t(($) => $.stage.edit)}
                              </Button>
                              {stage.stage !== config.currentStage ? (
                                <Button
                                  type="button"
                                  variant="link"
                                  size="sm"
                                  className="h-auto p-0 text-caption"
                                  disabled={pending}
                                  onClick={() => void onChange({ currentStage: stage.stage })}
                                >
                                  {t(($) => $.stage.makeCurrent)}
                                </Button>
                              ) : null}
                              <Button type="button" variant="ghost" size="sm" className="h-auto p-0 text-caption text-muted-foreground hover:text-destructive"
                                disabled={pending || stagesLoading || stagesError}
                                onClick={() => { setEditing(null); setDeleting(stage.stage); }}>
                                {t(($) => $.stage.delete)}
                              </Button>
                            </div>
                            {isConfigured && sortedConfiguredStages.length > 1 ? (
                              <span className="inline-flex shrink-0 items-center gap-0.5">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  aria-label={t(($) => $.stage.moveEarlier)}
                                  disabled={pending || !canMoveStage(stage.stage, -1)}
                                  onClick={() => void moveStage(stage.stage, -1)}
                                >
                                  <ArrowUp aria-hidden="true" />
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  aria-label={t(($) => $.stage.moveLater)}
                                  disabled={pending || !canMoveStage(stage.stage, 1)}
                                  onClick={() => void moveStage(stage.stage, 1)}
                                >
                                  <ArrowDown aria-hidden="true" />
                                </Button>
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                      </>
                    )}
                  </li>
                );
              })}
              {editing?.isNew ? <li className="bg-muted/30 p-3">{renderStageForm()}</li> : null}
            </ul>
            {target && target.total > 0 && (
              <AlertDialog open onOpenChange={(value) => { if (!value) setDeleting(null); }}>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{t(($) => $.stage.deleteTitle, { stage: target.stage })}</AlertDialogTitle>
                    <AlertDialogDescription>
                      {t(($) => $.stage.deleteHint, { count: target.total })}
                      {target.stage === config.currentStage && adjacent && <> {t(($) => $.stage.deleteCurrent, { stage: adjacent.stage })}</>}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel disabled={pending}>{t(($) => $.actions.cancel)}</AlertDialogCancel>
                    <AlertDialogAction disabled={pending} onClick={(event) => { event.preventDefault(); void removeStage(); }}>
                      {t(($) => $.stage.deleteBound)}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
          </section>
          {config.enabled && <EngineeringReleasePolicy wsId={config.workspaceId} projectId={config.projectId} canDecide={canDecide} />}
          <section className="border-b p-4">
            <fieldset>
              <legend className="font-medium">{t(($) => $.settings.decidersLabel)}</legend>
              <p className="mt-1 text-caption text-muted-foreground">{t(($) => $.settings.decidersHint)}</p>
              <Input className="mt-3" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t(($) => $.settings.searchMembers)} aria-label={t(($) => $.settings.searchMembers)} />
              <div className="mt-2 max-h-43 overflow-y-auto border-y">
                {visibleMembers.map((member) => {
                  const alwaysIncluded = member.role === "owner" || member.role === "admin";
                  const checked = alwaysIncluded || config.deciderMemberIds.includes(member.user_id);
                  return (
                    <label key={member.id} className="flex min-h-10 items-center gap-3 border-b py-2 text-label last:border-b-0">
                      <Checkbox
                        checked={checked}
                        disabled={!canEdit || pending || alwaysIncluded}
                        onCheckedChange={() => {
                          const next = new Set(config.deciderMemberIds);
                          if (checked) next.delete(member.user_id); else next.add(member.user_id);
                          void onChange({ deciderMemberIds: [...next] });
                        }}
                      />
                      <span className="min-w-0 flex-1 truncate">{member.name}</span>
                      {alwaysIncluded ? <span className="text-caption text-muted-foreground">{member.role}</span> : null}
                    </label>
                  );
                })}
                {!visibleMembers.length ? <p className="py-4 text-center text-caption text-muted-foreground">{t(($) => $.settings.noMembers)}</p> : null}
              </div>
            </fieldset>
          </section>
          <div className="border-b p-4">
            <EngineeringSkills bindings={skillBindings} loading={skillsLoading} error={skillsError} onRetry={onSkillsRetry} />
          </div>
          {canEdit ? <section className="p-4" data-engineering-disable>
            <h2 className="text-label font-medium text-muted-foreground">{t(($) => $.settings.disableTitle)}</h2>
            <p className="mt-1 text-caption text-muted-foreground">{t(($) => $.settings.disableHint)}</p>
            <Button type="button" variant="ghost" size="sm" className="mt-3 text-destructive hover:text-destructive" disabled={pending} onClick={() => void onChange({ enabled: false })}>{t(($) => $.settings.disableAction)}</Button>
          </section> : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}
