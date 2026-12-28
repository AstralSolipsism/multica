import { useState } from "react";
import type { IntentDiscussion } from "@multica/core/projects/queries";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../../../i18n";

const markers = {
  observed: "●", derived: "◇", injected: "▨", theory: "◇", unknown: "?",
};
const patterns = {
  observed: "bg-foreground text-background",
  derived: "border-dashed",
  injected: "border-warning bg-[repeating-linear-gradient(135deg,transparent_0_4px,var(--muted)_4px_7px)]",
  theory: "border-dotted border-2",
  unknown: "text-muted-foreground",
};

export function Source({ kind }: { kind: keyof typeof markers }) {
  const { t } = useT("engineering");
  return <span className={`inline-block rounded-sm border px-1.5 py-0.5 text-micro font-medium ${patterns[kind]}`}>
    {markers[kind]} {t($ => $.intent[kind])}
  </span>;
}

export function Comparison({ discussion: d, theory }: { discussion: IntentDiscussion; theory: boolean }) {
  const { t } = useT("engineering");
  const [selected, select] = useState<number>();
  const [step, setStep] = useState<number>();
  const rows = d.scenarios.map(row => {
    const values = row.values;
    const cells = d.options.map((option, i) => String((Array.isArray(values) ? values[i] : values[option.id]) ?? "—"));
    const points = cells.map(cell => Array.from(cell));
    const longest = points.reduce((a, b) => a.length >= b.length ? a : b);
    const diff = longest.findIndex((value, i) => points.some(cell => cell[i] !== value));
    return { ...row, cells, diff };
  });
  const focus = selected ?? rows.findIndex(row => row.diff >= 0);
  const current = rows[Math.max(focus, 0)]!;
  const index = step ?? (current.diff < 0 ? current.cells[0]!.length - 1 : current.diff);
  const trace = !theory && current.cells.every(cell => cell.length === current.id.length && cell.length > 1 &&
    Array.from(cell).every(value => value === "0" || value === "1"));
  return <div className="space-y-3">
    <Source kind={theory ? "theory" : "derived"} />
    <table className="w-full table-fixed text-left text-caption">
      <thead><tr><th className="p-2">{t($ => $.intent.scenario)}</th>
        {d.options.map(o => <th className="p-2" key={o.id}>{o.label}</th>)}</tr></thead>
      <tbody>{rows.map((row, i) => <tr key={row.id} className={`border-t ${row.diff >= 0 ? "bg-warning/10" : ""}`}>
        <th className="p-2 font-medium">{theory ? row.label :
          <button type="button" className="text-left text-info hover:underline aria-pressed:underline"
            aria-pressed={current === row} onClick={() => { select(i); setStep(undefined); }}>{row.id} · {row.label}</button>}</th>
        {row.cells.map((cell, j) => <td key={j} className="p-2">
          <span className={`rounded-sm border px-1.5 py-0.5 font-mono ${theory ? patterns.theory : patterns.derived}`}>{cell}</span>
        </td>)}
      </tr>)}</tbody>
    </table>
    {trace && <div className="space-y-2 rounded-lg border p-3">
      <p className="font-medium">{current.label}</p>
      <div className="flex flex-wrap gap-1">{Array.from(current.id).map((event, i) =>
        <Button size="xs" key={i} aria-pressed={index === i} variant={index === i ? "default" : "outline"}
          onClick={() => setStep(i)}>{i + 1} · {event}</Button>)}</div>
      {d.options.map((option, i) => <p key={option.id}>{option.label} · <strong>{current.cells[i]![index]}</strong></p>)}
    </div>}
  </div>;
}
