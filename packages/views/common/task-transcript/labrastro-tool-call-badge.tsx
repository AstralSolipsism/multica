import { BookOpen, Plug } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import type { LabrastroToolCall } from "./labrastro-tool-call";

export function LabrastroToolCallIcon({
  call,
  className,
}: {
  call: LabrastroToolCall;
  className?: string;
}) {
  const Icon = call.kind === "skill" ? BookOpen : Plug;
  return <Icon aria-hidden className={className} />;
}

export function LabrastroToolCallBadge({
  call,
  className,
  showIcon = true,
}: {
  call: LabrastroToolCall;
  className?: string;
  showIcon?: boolean;
}) {
  return (
    <span
      data-labrastro-tool-call={call.kind}
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-1 whitespace-nowrap rounded-sm bg-muted/60 px-1.5 py-0.5 text-micro font-medium text-muted-foreground",
        className,
      )}
    >
      {showIcon && <LabrastroToolCallIcon call={call} className="size-3 shrink-0" />}
      <span className="min-w-0 truncate">{call.label}</span>
    </span>
  );
}
