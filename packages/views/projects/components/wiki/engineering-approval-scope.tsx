import type { WikiClause } from "@multica/core/api";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { AppLink } from "../../../navigation";
import { useT } from "../../../i18n";

type Approval = Omit<NonNullable<WikiClause["approved_pending"]>, "version_state" | "revision_number">;

export function ApprovalScope({ approval }: { approval: Approval }) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const { applies_to_scope: scope, activation_rule: rule, activation_progress: progress } = approval;
  if (!scope || !rule) return <p>{t(($) => $.approval.unavailable)}</p>;
  return <>
    <div className="flex flex-wrap gap-x-2">
      <span className="text-muted-foreground">{t(($) => $.approval.scope)}</span>
      {scope.kind === "milestone" ? t(($) => $.stage.label, { number: scope.milestone.startsWith("M") ? scope.milestone.slice(1) : scope.milestone }) : t(($) => $.approval[scope.kind])}
    </div>
    {scope.kind === "bound_issues" && scope.issue_ids.map((id, i) => {
      const identifier = approval.issue_identifiers?.[i];
      const required = scope.required_issue_ids?.includes(id);
      const done = progress?.bound_issue_done?.[id];
      return <div key={id} className="flex flex-wrap items-center gap-x-2">
        {identifier ? <AppLink className="text-info hover:underline" href={paths.issueDetail(issueRouteRef({ id, identifier }))}>{identifier}</AppLink> : id}
        <span>{required ? t(($) => $.approval.required) : t(($) => $.approval.eligible)}</span>
        {progress?.can_activate !== undefined && <span className={required && !done ? "text-warning" : "text-muted-foreground"}>
          {done === undefined ? t(($) => $.approval.unbound) : done ? t(($) => $.approval.finished) : t(($) => $.approval.waiting)}
        </span>}
      </div>;
    })}
    {!!approval.restricted_count && <p>{t(($) => $.reviews.hidden, { count: approval.restricted_count })} · {t(($) => $.approval.restricted)}</p>}
    <div className="flex flex-wrap gap-x-2">
      <span className="text-muted-foreground">{t(($) => $.approval.rule)}</span>
      {t(($) => $.approval[rule])}
    </div>
    {progress && <div role="status" className="text-muted-foreground">
      {rule === "on_bound_issues_done" && <p>{t(($) => $.approval.progress, { done: progress.done, total: progress.changes + (progress.missing ?? 0) })}</p>}
      {progress.missing ? <p className="text-warning">{t(($) => $.approval.bindRequired, { missing: progress.missing })}</p>
        : rule === "on_bound_issues_done" && !progress.changes && <p>{t(($) => $.approval.binding)}</p>}
    </div>}
  </>;
}
