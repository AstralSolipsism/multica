"use client";

import { useQuery } from "@tanstack/react-query";
import { useSetReleasePolicy } from "@multica/core/projects/mutations";
import { releasePolicyOptions } from "@multica/core/projects/queries";
import { useProjectWorkflow, workflowStep } from "@multica/core/issue-workflows";
import { Button } from "@multica/ui/components/ui/button";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Info } from "@multica/ui/icons";
import { useT } from "../../i18n";

const modes = ["off", "observe", "warn", "enforce"] as const;
const requirements = ["require_review", "require_qa", "require_tests", "require_boundary", "require_decisions"] as const;

export function EngineeringReleasePolicy({ wsId, projectId, canDecide }: {
  wsId: string; projectId: string; canDecide: boolean;
}) {
  const { t } = useT("engineering");
  const workflow = useProjectWorkflow(wsId, projectId);
  const { data, isPending, refetch } = useQuery(releasePolicyOptions(wsId, projectId));
  const update = useSetReleasePolicy(wsId, projectId);
  const title = t(($) => $.release.title);
  if (isPending) return <Skeleton className="m-4 h-8" aria-label={title} />;
  if (!data) return <div className="flex items-center justify-between gap-2 p-4 text-caption" role="alert">
    {t(($) => $.release.failed)}
    <Button size="xs" variant="outline" onClick={() => void refetch()}>{t(($) => $.actions.retry)}</Button>
  </div>;

  const current = data.release_gate_mode;
  const readOnly = !canDecide || update.isPending;
  return (
    <section aria-label={title} className="space-y-3 border-b p-4">
      <h3 className="font-medium">{title}</h3>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={title}>
        {modes.map(mode => (
          <Button key={mode} size="sm" variant={current === mode ? "brandSubtle" : "outline"}
            className="flex-1" aria-pressed={current === mode} disabled={readOnly}
            onClick={() => update.mutate({ release_gate_mode: mode })}>
            {t(($) => $.release.mode[mode])}
          </Button>
        ))}
      </div>
      <p className="text-caption text-muted-foreground" aria-live="polite">{t(($) => $.release.hint[current])}</p>
      <fieldset className="grid gap-2.5" disabled={readOnly || current === "off"}>
        <legend className="mb-2 text-label font-medium">{t(($) => $.release.conditions)}</legend>
        {requirements.map(key => (
          <label key={key} className="flex items-center gap-2.5 text-label">
            <Checkbox checked={data[key]} disabled={readOnly || current === "off"}
              onCheckedChange={checked => update.mutate({ [key]: checked })} />
            {t(($) => $.release[key])}
          </label>
        ))}
      </fieldset>
      {workflowStep(workflow, "qa") && <p className="text-caption text-muted-foreground">{t(($) => $.release.qaHint)}</p>}
      <p className="flex items-start gap-2 rounded-md bg-muted p-2.5 text-caption text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" />{t(($) => $.release.notice)}
      </p>
      {update.isError && <p role="alert" className="text-caption text-destructive">{t(($) => $.release.failed)}</p>}
    </section>
  );
}
