"use client";

import { useCheckIssueRelease } from "@multica/core/projects/mutations";
import { useProjectWorkflow, workflowStep } from "@multica/core/issue-workflows";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { TestEvidenceList } from "../../common/test-evidence-list";
import { useT } from "../../i18n";

const targets = ["qa", "summarizing", "done"] as const;
type Patch = { pull_request_id: string; number: number; head_sha: string; base_sha: string };

export function IssueReleaseCheck({ wsId, projectId, issueId, issue, patches }: {
  wsId: string; projectId: string; issueId: string; issue: string; patches: Patch[];
}) {
  const { t } = useT("engineering");
  const workflow = useProjectWorkflow(wsId, projectId);
  const { mutate, variables, isPending, isError, data } = useCheckIssueRelease(wsId, issueId);
  const title = t(($) => $.release.check);
  const mode = data?.release_gate_mode;
  const selected = variables && ("target_status" in variables ? variables.target_status : variables.pull_request_id);
  return (
    <section aria-label={title} className="mx-2 my-2 min-w-0 space-y-2 rounded-lg border bg-card p-3 text-caption">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{title}</h3>
        {mode && <Badge size="sm" variant="neutral">{t(($) => $.release.mode[mode])}</Badge>}
      </div>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={title}>
        {targets.filter(target => target === "done" || workflowStep(workflow, target)).map(target => (
          <Button key={target} size="xs" variant={selected === target ? "brandSubtle" : "outline"}
            aria-pressed={selected === target} disabled={isPending} onClick={() => mutate({ target_status: target })}>
            {t(($) => $.release.target[target])}
          </Button>
        ))}
        {patches.map(pr => (
          <Button key={pr.pull_request_id} size="xs" variant={selected === pr.pull_request_id ? "brandSubtle" : "outline"}
            aria-pressed={selected === pr.pull_request_id} disabled={isPending || !pr.head_sha}
            title={`${pr.base_sha} → ${pr.head_sha}`}
            onClick={() => mutate({ pull_request_id: pr.pull_request_id, expected_head_sha: pr.head_sha, expected_base_sha: pr.base_sha })}>
            {t(($) => $.release.target.merge)} #{pr.number}
          </Button>
        ))}
      </div>
      {(data || isError) && <div role="status" className="space-y-2">
        {isError && <p className="text-destructive">{t(($) => $.release.failed)}</p>}
        {data && <>
          {mode === "off" ? <p>{t(($) => $.release.hint.off)}</p> :
            <Badge size="sm" variant={!data.allowed ? "destructive" : data.missing_items.length ? "warning" : "success"}>
              {!data.allowed ? t(($) => $.release.blocked) :
                data.missing_items.length ? t(($) => $.release.permitted) : t(($) => $.release.passed)}
            </Badge>}
          <ul className="divide-y break-words empty:hidden">
            {data.missing_items.map((item, index) => (
              <li key={index} className="space-y-1 py-2">
                <p className="font-medium">{item.detail}</p>
                <p className="text-muted-foreground">{item.recovery_action}</p>
              </li>
            ))}
          </ul>
          <TestEvidenceList wsId={wsId} issue={issue} patches={data.patches} />
          <p className="text-muted-foreground">{t(($) => $.release.notice)}</p>
        </>}
      </div>}
    </section>
  );
}
