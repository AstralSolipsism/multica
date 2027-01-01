"use client";

import { createContext, useContext } from "react";
import type { ReleaseCheck } from "@multica/core/api";
import type { TraceBinding } from "@multica/core/projects/queries";
import { useActorName } from "@multica/core/workspace/hooks";
import { Badge } from "@multica/ui/components/ui/badge";
import { useDownloadAttachment } from "../editor/use-download-attachment";
import { useT, useTimeAgo } from "../i18n";
import { AppLink } from "../navigation";

type Reference = TraceBinding["verdicts"][number]["evidence_refs"][number];
type Location = { wsId: string; issue: string };
const link = "text-info hover:underline";

export const EvidenceNavigation = createContext<(() => void) | undefined>(undefined);

export function EvidenceLink({ wsId, issue, evidence: e, showRole }: Location & { evidence: Reference; showRole?: boolean }) {
  const { t } = useT("engineering");
  const download = useDownloadAttachment();
  const onNavigateInPlace = useContext(EvidenceNavigation);
  const { kind } = e;
  if (kind === "unknown") return null;
  const label = <>
    {showRole && e.test_passed && `${t(($) => $.testEvidence.review_attested)} · `}
    {t(($) => $.reviews[kind])} {e.id.slice(0, 6)}
    {e.revision != null && ` · ${t(($) => $.wiki.versionPill, { number: e.revision })}`}
  </>;
  if (e.unavailable) return <span className="text-warning" title={e.id}>{label} · {t(($) => $.traceability.unavailable)}</span>;
  if (kind === "comment") return <AppLink className={link} href={`${issue}#comment-${e.id}`} onNavigateInPlace={onNavigateInPlace}>{label}</AppLink>;
  return <button type="button" className={link} onClick={() => void download(e.id, wsId)}>{label}</button>;
}

function Reviewer({ type, id }: { type: string; id: string }) {
  const { getActorName } = useActorName();
  return <span title={id}>{getActorName(type, id)}</span>;
}

export function TestEvidenceList({ wsId, issue, patches }: Location & { patches: ReleaseCheck["patches"] }) {
  const { t } = useT("engineering");
  const timeAgo = useTimeAgo();
  return <ul className="divide-y wrap-anywhere empty:hidden">
    {patches.map(p => p.test_evidence.map((e, index) => {
      if (e.source === "unknown") return null;
      return <li key={p.pull_request_id + index} className="space-y-1 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium">{t(($) => $.testEvidence[e.source])}</span>
          <Badge size="sm" variant={e.accepted ? "success" : "neutral"}>
            {t(($) => $.testEvidence[e.accepted ? "accepted" : "ignored"])}
          </Badge>
          <code className="text-micro text-muted-foreground" title={`${p.base_sha} → ${p.head_sha}`}>#{p.number} · {p.head_sha.slice(0, 8)}</code>
        </div>
        {e.source === "ci" ? <>
          {(e.component_fqn || e.test || e.clause_ref) && <p>
            {e.component_fqn}{e.component_fqn && (e.test || e.clause_ref) && " · "}<code>{e.test || e.clause_ref}</code>
          </p>}
          {e.execution && <>
            <code className="block text-micro">{e.execution.case_id} · {e.execution.result}</code>
            <div className="flex flex-wrap gap-x-2 text-micro text-muted-foreground">
              {e.execution.report_ref.startsWith("https://") &&
                <a className={link} href={e.execution.report_ref} target="_blank" rel="noopener noreferrer">
                  {t(($) => $.testEvidence.report)} #{e.execution.run_id} / {e.execution.attempt} ↗
                </a>}
              <span title={Object.values(e.execution.environment).join(" · ")}>
                {e.execution.environment.toolchain} {e.execution.environment.target}
              </span>
              <code title={e.execution.commit_sha}>{e.execution.commit_sha.slice(0, 8)}</code>
              <span title={e.execution.scope.target_clause_version_id}>
                {t(($) => $.testEvidence.version)} · {e.execution.scope.target_clause_version_id.slice(0, 8)}
              </span>
            </div>
          </>}
          <div className="flex flex-wrap items-baseline gap-x-2 text-micro text-muted-foreground">
            {e.name || e.required_job}
            {e.details_url?.startsWith("https://") ?
              <a className={link} href={e.details_url} target="_blank" rel="noopener noreferrer">{e.conclusion || e.status} ↗</a>
              : e.conclusion || e.status}
            {e.snapshot_fetched_at &&
              <time title={e.snapshot_fetched_at} dateTime={e.snapshot_fetched_at}>{timeAgo(e.snapshot_fetched_at)}</time>}
          </div>
          {e.reason && <p className="text-caption text-muted-foreground"><code>{e.reason}</code> · {e.recovery_action}</p>}
        </> : <div className="flex flex-wrap items-baseline gap-x-2">
          {e.source === "review_attested" && <Reviewer type={e.actor_type} id={e.actor_id} />}
          <span className="text-muted-foreground" title={e.verdict_id}>{t(($) => $.reviews.stage[e.stage_kind])} · {e.verdict_id.slice(0, 8)}</span>
          <EvidenceLink wsId={wsId} issue={issue} evidence={e} />
        </div>}
      </li>;
    }))}
  </ul>;
}
