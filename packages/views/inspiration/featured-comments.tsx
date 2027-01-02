"use client";

import { createContext, useContext, useRef, useState, type ReactNode, type RefObject } from "react";
import type { InspirationComments, InspirationItemDetail } from "@multica/core/api";
import { ActorAvatar } from "@multica/ui/components/common/actor-avatar";
import { useIsTruncated } from "@multica/ui/components/common/truncated-tooltip";
import { Button } from "@multica/ui/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@multica/ui/components/ui/collapsible";
import {
  Dialog, DialogClose, DialogOverlay, DialogPopup, DialogPortal, DialogTitle, DialogTrigger,
} from "@multica/ui/components/ui/dialog";
import { Spinner } from "@multica/ui/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@multica/ui/components/ui/tabs";
import { AlertCircle, Check, ChevronRight, Heart, MessageSquare, RefreshCw, Sparkles, X } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { RelativeTime } from "../common/relative-time";
import { PostImage } from "./item-cover";
import { useCommentRefresh } from "./use-comment-refresh";

type Floor = InspirationComments["floors"][number];
type Reply = Floor["replies"][number];
type ItemProps = { workspaceId: string; detail: InspirationItemDetail };
type Refresh = ReturnType<typeof useCommentRefresh>;
const COLLAPSED_LINES = 6;

export const CommentPreviewContainer = createContext<RefObject<HTMLDivElement | null> | undefined>(undefined);

export function FeaturedComments({
  workspaceId, detail, lineCount, children,
}: ItemProps & { lineCount: number; children: ReactNode }) {
  const { t } = useT("inspiration");
  const { comments } = detail;
  const refresh = useCommentRefresh(workspaceId, detail);
  const showComments = !lineCount && (detail.content_type === "post" || !!comments);

  return (
    <Tabs className="mt-5 gap-3" defaultValue={showComments ? "comments" : "timeline"}>
      <TabsList variant="line" activateOnFocus className="sticky top-0 z-10 w-full justify-start border-b border-border bg-card p-0 group-data-horizontal/tabs:h-11">
        <TabsTrigger value="timeline" className="flex-none text-label font-semibold">
          {t(($) => $.player.timeline)} <span className="tabular-nums opacity-75">{lineCount}</span>
        </TabsTrigger>
        <TabsTrigger value="comments" className="min-w-0 flex-initial text-label font-semibold">
          <span className="truncate">{t(($) => $.comments.title)}</span>{" "}
          <span className="tabular-nums opacity-75">{comments?.total ?? 0}</span>
          {comments?.status === "failed" && !refresh.busy ? (
            <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-label={t(($) => $.comments.failed)} role="img" />
          ) : null}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="timeline">
        {refresh.feedback && "added" in refresh.feedback ? (
          <div role="status" className="mb-2"><Success added={refresh.feedback.added} /></div>
        ) : null}
        {children}
      </TabsContent>
      <TabsContent value="comments" className="min-w-0">
        {comments ? <CommentStatus comments={comments} refresh={refresh} /> : (
          <p className="rounded-lg bg-muted p-3 text-body text-muted-foreground">{t(($) => $.comments.empty)}</p>
        )}
        {!!comments?.ai_points.length && (
          <section className="mt-3 rounded-lg bg-muted p-3">
            <h4 className="mb-1.5 flex flex-wrap items-center gap-1.5 text-label font-semibold">
              <Sparkles className="size-4 text-brand" aria-hidden />{t(($) => $.comments.points)}
              <span className="text-caption font-normal text-muted-foreground">
                {t(($) => $.comments.based_on, { count: comments.total })}
              </span>
            </h4>
            <ul className="list-disc space-y-1 pl-5 text-body wrap-anywhere marker:text-muted-foreground">
              {comments.ai_points.map((point, index) => <li key={index}>{point}</li>)}
            </ul>
          </section>
        )}
        {comments && <Floors workspaceId={workspaceId} detail={detail} floors={comments.floors} />}
      </TabsContent>
    </Tabs>
  );
}

function Success({ added }: { added: number }) {
  const { t } = useT("inspiration");
  return (
    <span className="flex items-center gap-1 text-caption text-success">
      <Check className="size-4 shrink-0" aria-hidden />
      {added ? t(($) => $.comments.added, { count: added }) : t(($) => $.comments.latest)}
    </span>
  );
}

function CommentStatus({ comments, refresh }: { comments: InspirationComments; refresh: Refresh }) {
  const { t, i18n } = useT("inspiration");
  const { status, attempted_at, fetched_at } = comments;
  const { busy, slow, feedback } = refresh;
  const saved = comments.floors.length > 0;
  const disabled = status === "disabled";
  const savedError = status === "failed" ? comments.error?.code ?? "job_failed" : null;
  const failure = feedback && "error" in feedback ? feedback.error : savedError;
  const warning = busy || disabled ? null : failure;
  const updated = fetched_at && (
    <span className="text-caption text-muted-foreground">
      {t(($) => $.comments.updated)} <RelativeTime value={fetched_at} />
    </span>
  );
  const date = (value: string) => new Date(value).toLocaleDateString(i18n.language, { month: "short", day: "numeric" });
  let label = t(($) => $.comments.fetch);
  let message: ReactNode;
  if (busy) {
    message = slow ? t(($) => $.comments.slow)
      : saved ? t(($) => $.comments.updating_saved) : t(($) => $.comments.fetching);
    label = t(($) => $.comments.busy);
  } else if (disabled) {
    message = t(($) => $.comments.disabled);
  } else if (warning) {
    const reason = t(($) => $.comments.errors[warning as keyof typeof $.comments.errors], {
      defaultValue: t(($) => $.comments.errors.job_failed),
    });
    message = warning === "item_busy" ? reason : fetched_at
      ? t(($) => $.comments.kept, { reason, date: date(fetched_at) })
      : t(($) => $.comments.failure, { reason });
    label = t(($) => $.common.retry);
  } else if (saved) {
    message = updated;
    label = t(($) => $.comments.refresh);
  } else if (status === "empty" && attempted_at) {
    message = <><strong className="text-foreground">{t(($) => $.comments.empty)}</strong>{" "}{t(($) => $.comments.checked, { date: date(attempted_at) })}</>;
    label = t(($) => $.comments.recheck);
  } else {
    message = <><strong className="text-foreground">{t(($) => $.comments.section)}</strong>{" "}{t(($) => $.comments.not_fetched)}</>;
  }
  const strip = !saved || !!warning || disabled;
  const success = feedback && "added" in feedback;
  return (
    <div aria-busy={busy}>
      {saved && (warning || disabled) ? <div className="mb-2">{updated}</div> : null}
      <div
        className={cn(
          "flex min-h-8 items-center gap-2 text-caption text-muted-foreground",
          strip && "min-h-11 rounded-lg bg-muted pr-2 pl-3",
          warning && "bg-warning-soft",
        )}
        role={warning ? "alert" : "status"}
      >
        {warning ? <AlertCircle className="size-4 shrink-0 text-warning" aria-hidden />
          : strip && !success ? <MessageSquare className="size-4 shrink-0" aria-hidden /> : null}
        <div className={cn("min-w-0 flex-1 wrap-anywhere", strip && "py-1", warning && "text-balance")}>
          {success ? <Success added={feedback.added} /> : message}
        </div>
        {!disabled ? (
          <Button
            size="sm" variant={strip && status !== "empty" ? "outline" : "ghost"}
            className="max-sm:min-h-11" disabled={busy} aria-disabled={busy} onClick={refresh.refresh}
          >
            {busy ? <Spinner className="size-3.5" aria-hidden /> : saved && !warning ? <RefreshCw aria-hidden /> : null}
            {label}
          </Button>
        ) : null}
      </div>
      {saved && busy ? (
        <div className="mt-2 h-0.5 overflow-hidden bg-muted" aria-hidden>
          <div className="h-full w-1/3 animate-nav-progress-sweep bg-brand motion-reduce:animate-none" />
        </div>
      ) : null}
    </div>
  );
}

function Floors({ floors, ...item }: ItemProps & { floors: Floor[] }) {
  const { t, i18n } = useT("inspiration");
  const likes = new Intl.NumberFormat(i18n.language, { notation: "compact", maximumFractionDigits: 1 });
  const renderReply = (reply: Reply) => <Comment key={reply.id} {...item} comment={reply} likes={likes} reply />;
  const [limit, setLimit] = useState(5);
  return (
    <>
      <ol className="divide-y divide-border">
        {floors.slice(0, limit).map((floor) => (
          <li key={floor.id} className="py-3">
            <Comment {...item} comment={floor} likes={likes} />
            {floor.replies.length ? (
              <div className="mt-2 ml-8 border-l-2 border-border">
                {floor.replies.slice(0, 2).map(renderReply)}
                {floor.replies.length > 2 ? (
                  <Collapsible>
                    <CollapsibleContent>
                      {floor.replies.slice(2).map(renderReply)}
                    </CollapsibleContent>
                    <CollapsibleTrigger render={<Button size="xs" variant="ghost" className="group ml-1 text-brand max-sm:min-h-11" />}>
                      <span className="group-aria-expanded:hidden">{t(($) => $.comments.replies, { count: floor.replies.length - 2 })}</span>
                      <span className="hidden group-aria-expanded:inline">{t(($) => $.comments.collapse)}</span>
                      <ChevronRight className="transition-transform duration-200 ease-ui-out group-aria-expanded:rotate-90 motion-reduce:transition-none" aria-hidden />
                    </CollapsibleTrigger>
                  </Collapsible>
                ) : null}
              </div>
            ) : null}
          </li>
        ))}
      </ol>
      {floors.length > limit ? (
        <div className="flex items-center justify-center gap-2 text-caption text-muted-foreground">
          {t(($) => $.comments.showing, { shown: limit, total: floors.length })}
          <Button size="xs" variant="ghost" className="max-sm:min-h-11" onClick={() => setLimit(limit + 5)}>
            {t(($) => $.comments.more)}
          </Button>
        </div>
      ) : null}
    </>
  );
}

function Comment({ comment, likes, reply, ...item }: ItemProps & {
  comment: Floor | Reply;
  likes: Intl.NumberFormat;
  reply?: boolean;
}) {
  const { t } = useT("inspiration");
  const { author, text, images } = comment;
  const name = author.name;
  const target = typeof comment.reply_to_name === "string" && comment.reply_to_name;
  const body = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const truncated = useIsTruncated(body, text, COLLAPSED_LINES);
  return (
    <div className={cn("flex gap-2", reply && "-ml-0.5 border-l-2 border-transparent py-1 pl-2", reply && author.is_video_author && "border-brand")}>
      <ActorAvatar name={name} initials={Array.from(name)[0] ?? ""} size="md" className={author.is_video_author ? "bg-brand/15 text-brand" : undefined} />
      <div className="min-w-0 flex-1">
        <div className="flex min-h-6 items-center gap-1.5 text-label font-semibold">
          <span className="truncate">{name}</span>
          {author.is_video_author ? <span className="shrink-0 rounded-sm bg-brand/12 px-1.5 text-caption text-brand">{t(($) => $.comments.author)}</span> : null}
          <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-caption font-normal text-muted-foreground tabular-nums">
            <Heart className="size-3.5" aria-hidden />
            <span className="sr-only">{t(($) => $.comments.likes)}</span>{likes.format(comment.likes)}
          </span>
        </div>
        <p
          ref={body}
          className="mt-0.5 overflow-hidden text-body leading-relaxed whitespace-pre-line wrap-anywhere [interpolate-size:allow-keywords] transition-[max-height] duration-200 ease-ui-out motion-reduce:transition-none"
          style={{ maxHeight: expanded ? "max-content" : `${COLLAPSED_LINES}lh` }}
        >
          {target ? <span className="text-muted-foreground">{t(($) => $.comments.reply_to, { name: target })}</span> : null}
          {text}
        </p>
        {truncated || expanded ? (
          <Button size="xs" variant="ghost" className="text-brand max-sm:min-h-11" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? t(($) => $.comments.collapse) : t(($) => $.comments.expand)}
          </Button>
        ) : null}
        {images.length > 0 ? <CommentImages {...item} images={images} /> : null}
      </div>
    </div>
  );
}

function CommentImages({ workspaceId, detail, images }: ItemProps & { images: Floor["images"] }) {
  const { t } = useT("inspiration");
  const container = useContext(CommentPreviewContainer);
  return (
    <div className={cn("mt-2 grid gap-1.5", images.length === 1 ? "max-w-[220px]" : "max-w-80 grid-cols-3")}>
      {images.map(({ thumb, display }, index) => {
        const alt = t(($) => $.comments.image, { index: index + 1, total: images.length });
        return (
          <Dialog key={thumb} onOpenChange={(open) => {
            // Move focus off the exiting button before the parent tries to restore a removed child.
            if (!open) container?.current?.focus({ preventScroll: true });
          }}>
            <DialogTrigger
              aria-label={alt}
              className={cn("relative cursor-zoom-in rounded-lg focus-visible:outline-2 focus-visible:outline-ring", images.length === 1 ? "aspect-4/3" : "aspect-square")}
            >
              <PostImage workspaceId={workspaceId} item={detail} variant={thumb} alt={alt} className="absolute inset-0 aspect-auto size-full object-cover" />
            </DialogTrigger>
            <DialogPortal container={container}>
              <DialogOverlay forceRender className="absolute rounded-xl bg-black/80 max-[600px]:rounded-none" />
              <DialogPopup
                showCloseButton={false}
                finalFocus={() => true}
                className="absolute w-fit overflow-visible bg-transparent p-0 shadow-none ring-0 sm:max-w-[calc(100%-2rem)]"
              >
                <DialogTitle className="sr-only">{alt}</DialogTitle>
                <PostImage workspaceId={workspaceId} item={detail} variant={display} alt={alt} className="max-h-[min(740px,calc(100dvh-6rem))] w-auto border-0 bg-transparent object-contain" />
                <DialogClose render={<Button size="icon" className="absolute top-2 right-2 bg-black/70 text-white hover:bg-black/90 max-sm:size-11" aria-label={t(($) => $.comments.close)} />}>
                  <X aria-hidden />
                </DialogClose>
              </DialogPopup>
            </DialogPortal>
          </Dialog>
        );
      })}
    </div>
  );
}
