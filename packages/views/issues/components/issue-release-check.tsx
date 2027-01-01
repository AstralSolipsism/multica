"use client";

import { useState } from "react";
import type { ApiClient, ReleaseTarget } from "@multica/core/api";
import { useIssueStatuses } from "@multica/core/issue-statuses/hooks";
import { useProjectWorkflow } from "@multica/core/issue-workflows";
import { useCheckIssueRelease } from "@multica/core/projects/mutations";
import { Button } from "@multica/ui/components/ui/button";
import { TestEvidenceList } from "../../common/test-evidence-list";
import { useT } from "../../i18n";
import { useStatusLabel } from "../utils/status-label";
import { DeliveryDisclosure } from "./delivery-disclosure";

type Patch = Awaited<ReturnType<ApiClient["getIssueReviewVerdicts"]>>["patches"][number];
type Option = { key: string; label: string; target: ReleaseTarget };

export function IssueReleaseCheck({ wsId, projectId, issueId, issue, patches, status }: {
  wsId: string; projectId: string; issueId: string; issue: string; patches: Patch[]; status?: string;
}) {
  const { t } = useT("engineering");
  const workflow = useProjectWorkflow(wsId, projectId);
  const catalog = useIssueStatuses(wsId);
  const label = useStatusLabel(wsId);
  const options: Option[] = [];
  for (const { status_key: key } of workflow?.steps ?? []) {
    if (key === status || catalog.entryOf(key)?.archived_at) continue;
    if (key === "qa" || key === "summarizing" || catalog.categoryOf(key) === "done") {
      options.push({ key, label: key === "done" ? t(($) => $.release.target.done) : label(key), target: { target_status: key } });
    }
  }
  for (const pr of patches) {
    if (pr.state !== "open" || !pr.head_sha || !pr.base_sha) continue;
    options.push({
      key: `pr:${pr.pull_request_id}`,
      label: [t(($) => $.release.target.merge), `#${pr.number}`, pr.repository].filter(Boolean).join(" "),
      target: { pull_request_id: pr.pull_request_id, expected_head_sha: pr.head_sha, expected_base_sha: pr.base_sha },
    });
  }
  if (!options.length) return null;
  return <Preview key={JSON.stringify(options)} wsId={wsId} issueId={issueId} issue={issue} options={options} />;
}

function Preview({ wsId, issueId, issue, options }: {
  wsId: string; issueId: string; issue: string; options: Option[];
}) {
  const { t } = useT("engineering");
  const [key, select] = useState(options[0]!.key);
  const selected = options.find(option => option.key === key)!;
  const { mutate, reset, isPending, isError, data } = useCheckIssueRelease(wsId, issueId);
  const title = t(($) => $.release.check);
  return (
    <section aria-label={title} className="min-w-0 space-y-2 text-caption wrap-anywhere">
      <label className="block space-y-1.5 font-medium">
        <span>{t(($) => $.delivery.target)}</span>
        <select className="block w-full rounded-md border bg-background px-2 py-1.5 font-normal focus-visible:outline-ring"
          value={key} disabled={isPending} onChange={event => { select(event.target.value); reset(); }}>
          {options.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
        </select>
      </label>
      <p className="text-muted-foreground">{t(($) => $.delivery.previewHint)}</p>
      <Button size="sm" variant="outline" disabled={isPending} onClick={() => mutate(selected.target)}>
        {isPending ? t(($) => $.delivery.checking) : title}
      </Button>
      {(data || isError) && <div role="status" className="space-y-2 border-t pt-2">
        {isError && <p className="text-destructive">{t(($) => $.release.failed)}</p>}
        {data && <>
          <p className="font-medium">{t(($) => $.delivery.target)} · {selected.label} · {t(($) => $.release.mode[data.release_gate_mode])}</p>
          <p className={data.allowed ? "text-muted-foreground" : "text-destructive"}>
            {data.release_gate_mode === "off" || data.release_gate_mode === "observe"
              ? t(($) => $.release.hint[data.release_gate_mode])
              : !data.allowed ? t(($) => $.release.blocked)
              : data.missing_items.length ? t(($) => $.release.permitted) : t(($) => $.release.passed)}
          </p>
          {data.missing_items.length > 0 && <DeliveryDisclosure label={`${t(($) => $.delivery.missing)} · ${data.missing_items.length}`}>
            <ul className="divide-y">
              {data.missing_items.map((item, index) => (
                <li key={index} className="space-y-1 py-2">
                  <p className="font-medium">{item.detail}</p>
                  <p className="text-muted-foreground">{item.recovery_action}</p>
                </li>
              ))}
            </ul>
          </DeliveryDisclosure>}
          {data.patches.some(p => p.test_evidence.length) && <DeliveryDisclosure label={t(($) => $.traceability.tests)}>
            <TestEvidenceList wsId={wsId} issue={issue} patches={data.patches} />
          </DeliveryDisclosure>}
          {"pull_request_id" in selected.target && <p className="text-muted-foreground">{t(($) => $.release.notice)}</p>}
        </>}
      </div>}
    </section>
  );
}
