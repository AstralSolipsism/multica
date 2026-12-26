"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  api,
  errorCode,
  inspirationKeys,
  type InspirationManagementAgent,
} from "@multica/core/api";
import { useCurrentWorkspace } from "@multica/core/paths";
import { useCurrentMember } from "@multica/core/permissions";
import { agentListOptions } from "@multica/core/workspace/queries";
import { Alert, AlertDescription, AlertTitle } from "@multica/ui/components/ui/alert";
import { Button } from "@multica/ui/components/ui/button";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { AlertCircle, BookOpen, LayoutGrid, Lightbulb, ListChecks, Send } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { InspirationGallery } from "./gallery";
import { inspirationErrorMessage } from "./errors";
import { InspirationIngestControl } from "./ingest-control";
import { InspirationAgentPicker, InspirationChat } from "./inspiration-chat";
import { InspirationPlayerProvider, InspirationPlayerSurface, useInspirationPlayer } from "./player";
import { InspirationReview } from "./review";
import { InspirationSubmissions } from "./submissions";
import type { InspirationFocus, InspirationView } from "./types";
import { InspirationWiki } from "./wiki";

function ViewButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={active ? "secondary" : "ghost"}
      aria-pressed={active}
      onClick={onClick}
      className={cn(active && "shadow-surface ring-1 ring-border")}
    >
      {children}
    </Button>
  );
}

function CountBadge({ value, label }: { value: number; label: string }) {
  const { t } = useT("inspiration");
  if (value <= 0) return null;
  return (
    <span
      aria-label={t(($) => $.page.count_label, { count: value, label })}
      className="inline-flex min-w-4.5 items-center justify-center rounded-full bg-brand px-1 text-caption text-brand-foreground tabular-nums"
    >
      {value}
    </span>
  );
}

function PageLoading() {
  const { t } = useT("inspiration");
  return (
    <div className="grid gap-5 p-6 md:grid-cols-[15rem_minmax(0,1fr)]" aria-label={t(($) => $.page.loading)} aria-busy="true">
      <Skeleton className="hidden h-[30rem] rounded-xl md:block" />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {[16, 22, 18, 25, 20, 17].map((height, index) => (
          <Skeleton key={index} className="rounded-xl" style={{ height: `${height}rem` }} />
        ))}
      </div>
    </div>
  );
}

function ChatWithPlayerFocus({
  workspaceId,
  managementAgent,
  isAdmin,
  focus,
  onOpenConcept,
  onRequestAgentPicker,
}: {
  workspaceId: string;
  managementAgent: InspirationManagementAgent;
  isAdmin: boolean;
  focus: InspirationFocus;
  onOpenConcept: (conceptId: string) => void;
  onRequestAgentPicker: () => void;
}) {
  const { activeItem, drawerItem } = useInspirationPlayer();
  const item = drawerItem ?? activeItem;
  const value = useMemo<InspirationFocus>(() => ({
    ...focus,
    item: item?.item_key ?? focus.item,
  }), [focus, item]);
  return (
    <InspirationChat
      workspaceId={workspaceId}
      managementAgent={managementAgent}
      isAdmin={isAdmin}
      focus={value}
      onOpenConcept={onOpenConcept}
      onRequestAgentPicker={onRequestAgentPicker}
    />
  );
}

export function InspirationPage() {
  const workspace = useCurrentWorkspace();
  const workspaceId = workspace?.id ?? "";
  return (
    <InspirationPlayerProvider key={workspaceId} workspaceId={workspaceId}>
      <InspirationPageContent key={workspaceId} workspaceId={workspaceId} />
    </InspirationPlayerProvider>
  );
}

function InspirationPageContent({ workspaceId }: { workspaceId: string }) {
  const { t } = useT("inspiration");
  const queryClient = useQueryClient();
  const { role, isLoading: memberLoading } = useCurrentMember(workspaceId);
  const [view, setView] = useState<InspirationView>("gallery");
  const [focus, setFocus] = useState<InspirationFocus>({ view: "gallery" });
  const [selectedConceptId, setSelectedConceptId] = useState<string | null>(null);
  const [agentPickerRequest, setAgentPickerRequest] = useState(0);

  const statusQuery = useQuery({
    queryKey: inspirationKeys.status(workspaceId),
    queryFn: () => api.getInspirationStatus(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const managementQuery = useQuery({
    queryKey: inspirationKeys.managementAgent(workspaceId),
    queryFn: () => api.getInspirationManagementAgent(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const isAdmin = statusQuery.data?.caller.role === "admin"
    || managementQuery.data?.caller.role === "admin"
    || role === "owner"
    || role === "admin";
  const agentsQuery = useQuery({
    ...agentListOptions(workspaceId),
    enabled: Boolean(workspaceId) && isAdmin,
  });
  const agents = useMemo(
    () => (agentsQuery.data ?? []).filter((agent) => !agent.archived_at),
    [agentsQuery.data],
  );

  const selectView = useCallback((next: InspirationView) => {
    setView(next);
    setFocus({
      view: next === "submissions" ? "review" : next,
      concept: next === "wiki" ? selectedConceptId ?? undefined : undefined,
    });
  }, [selectedConceptId]);
  const updateFocus = useCallback((next: Partial<InspirationFocus>) => {
    setFocus((current) => ({ ...current, ...next }));
  }, []);
  const openConcept = useCallback((conceptId: string) => {
    setSelectedConceptId(conceptId);
    setView("wiki");
    setFocus({ view: "wiki", concept: conceptId });
  }, []);

  useEffect(() => {
    if (!memberLoading && !isAdmin && view === "review") selectView("submissions");
  }, [isAdmin, memberLoading, selectView, view]);

  const status = statusQuery.data;
  const managementAgent = managementQuery.data;
  const notConfigured = errorCode(statusQuery.error) === "inspiration_not_configured";
  const health = status?.health;
  const healthDetails = isAdmin && health?.status === "degraded" ? [
    health.model_circuits.length > 0
      ? t(($) => $.page.health_model_circuits, { models: health.model_circuits.join(", ") })
      : null,
    health.source_circuits.length > 0
      ? t(($) => $.page.health_source_circuits, { sources: health.source_circuits.join(", ") })
      : null,
    health.original_error_count > 0
      ? t(($) => $.page.health_original_errors, { count: health.original_error_count })
      : null,
    health.derived_missing_count > 0
      ? t(($) => $.page.health_derived_missing, { count: health.derived_missing_count })
      : null,
    health.derived_unsynced_count > 0
      ? t(($) => $.page.health_derived_unsynced, { count: health.derived_unsynced_count })
      : null,
    health.gpu_deferred
      ? t(($) => $.page.health_gpu_deferred, { count: health.gpu_deferred.count })
      : null,
  ].filter((detail): detail is string => detail !== null) : [];

  return (
    <section className="flex h-full min-h-0 flex-col bg-page-canvas text-foreground" aria-label={t(($) => $.page.workspace_label)}>
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 sm:px-4">
        <div className="flex items-center gap-2 pr-1">
          <Lightbulb className="size-4.5 text-brand" aria-hidden />
          <h1 className="font-heading text-title-sm font-semibold">{t(($) => $.page.title)}</h1>
        </div>
        <nav className="flex min-w-0 items-center gap-0.5 overflow-x-auto" aria-label={t(($) => $.page.views_label)}>
          <ViewButton active={view === "gallery"} onClick={() => selectView("gallery")}>
            <LayoutGrid aria-hidden /> {t(($) => $.page.gallery)}
          </ViewButton>
          <ViewButton active={view === "wiki"} onClick={() => selectView("wiki")}>
            <BookOpen aria-hidden /> {t(($) => $.page.wiki)}
          </ViewButton>
          {isAdmin ? (
            <ViewButton active={view === "review"} onClick={() => selectView("review")}>
              <ListChecks aria-hidden /> {t(($) => $.page.review)}
              <CountBadge value={status?.review_pending_total ?? 0} label={t(($) => $.common.pending)} />
            </ViewButton>
          ) : (
            <ViewButton active={view === "submissions"} onClick={() => selectView("submissions")}>
              <Send aria-hidden /> {t(($) => $.common.my_submissions)}
              <CountBadge value={status?.my_pending_total ?? 0} label={t(($) => $.page.pending_submissions)} />
            </ViewButton>
          )}
        </nav>
        <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          {isAdmin && managementAgent ? (
            <InspirationAgentPicker
              workspaceId={workspaceId}
              agents={agents}
              value={managementAgent}
              openRequest={agentPickerRequest}
              onChange={(next) => {
                queryClient.setQueryData(inspirationKeys.managementAgent(workspaceId), next);
              }}
            />
          ) : null}
          <InspirationIngestControl workspaceId={workspaceId} isAdmin={isAdmin} />
        </div>
      </header>

      {isAdmin && health?.status === "degraded" ? (
        <Alert className="m-3 mb-0">
          <AlertCircle aria-hidden="true" />
          <AlertTitle>{t(($) => $.page.health_title)}</AlertTitle>
          <AlertDescription>{healthDetails.join(" · ")}</AlertDescription>
        </Alert>
      ) : null}

      {managementQuery.isError ? (
        <Alert variant="destructive" className="m-3 mb-0">
          <AlertTitle>{t(($) => $.page.agent_status_title)}</AlertTitle>
          <AlertDescription>{inspirationErrorMessage(managementQuery.error, t(($) => $.page.try_again), t(($) => $.common.admin_required))}</AlertDescription>
        </Alert>
      ) : null}

      <main className="min-h-0 flex-1 overflow-y-auto">
        {statusQuery.isPending ? <PageLoading /> : null}
        {statusQuery.isError ? (
          <div className="mx-auto max-w-xl p-6 pt-16">
            <Alert variant="destructive">
              <AlertTitle>{notConfigured ? t(($) => $.page.not_configured_title) : t(($) => $.page.unavailable_title)}</AlertTitle>
              <AlertDescription>
                {notConfigured
                  ? t(($) => $.page.not_configured_description)
                  : inspirationErrorMessage(statusQuery.error, t(($) => $.page.load_failed), t(($) => $.common.admin_required))}
              </AlertDescription>
              <Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => void statusQuery.refetch()}>
                {t(($) => $.common.reload)}
              </Button>
            </Alert>
          </div>
        ) : null}
        {status ? (
          <>
            <div className="p-3 sm:p-5">
              {view === "gallery" ? (
                <InspirationGallery
                  workspaceId={workspaceId}
                  categories={status.categories}
                  isAdmin={isAdmin}
                  onOpenReview={() => selectView("review")}
                  onFocusChange={updateFocus}
                />
              ) : null}
              {view === "wiki" ? (
                <InspirationWiki
                  workspaceId={workspaceId}
                  categories={status.categories}
                  concepts={status.concepts}
                  isAdmin={isAdmin}
                  selectedConceptId={selectedConceptId}
                  onSelectConcept={setSelectedConceptId}
                  onFocusChange={updateFocus}
                />
              ) : null}
              {view === "review" && isAdmin ? <InspirationReview workspaceId={workspaceId} /> : null}
              {view === "submissions" && !isAdmin ? (
                <InspirationSubmissions workspaceId={workspaceId} onOpenConcept={openConcept} />
              ) : null}
            </div>
            <InspirationPlayerSurface categories={status.categories} isAdmin={isAdmin} />
            {managementAgent ? (
              <ChatWithPlayerFocus
                workspaceId={workspaceId}
                managementAgent={managementAgent}
                isAdmin={isAdmin}
                focus={focus}
                onOpenConcept={openConcept}
                onRequestAgentPicker={() => setAgentPickerRequest((value) => value + 1)}
              />
            ) : null}
          </>
        ) : null}
      </main>
    </section>
  );
}
