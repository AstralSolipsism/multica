#!/usr/bin/env python3
"""Codex effort auto-tuner (OL-259 / OL-1463 / OL-1767 / OL-1794).

Reads codexradar.com's four-task intelligence-trends dataset for the models
used by managed Codex agents and moves each agent to the cheapest reasoning
effort level whose score is within TIE_RANGE points of the best. Each round
rewrites the tracking issue's `## 最新状态` section in place (skipped when
nothing changed) and posts a comment only on an alert edge: a new anomaly, a
new overall degradation or a changed alert reason. See README.md.
"""

import argparse
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.request
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

# ---- tunables (spec OL-1463 §3) ----
TIE_RANGE = 5            # efforts scoring >= S - TIE_RANGE count as tied
DEGRADE_THRESHOLD = 10   # alert when S <= peak - DEGRADE_THRESHOLD (7-day peak)
HISTORY_WINDOW_DAYS = 7
FRESHNESS_HOURS = 72     # a model's latest batch older than this is not used
FUTURE_TOLERANCE_HOURS = 24  # completed_at may lead the clock by at most this
TRENDS_URL = "https://codexradar.com/data/intelligence-trends.json"
TRENDS_SCHEMA = "intelligence-trends/1"
SCORE_MAX = 150
USER_AGENT = "labrastro-effort-tuner/1"
REQUEST_TIMEOUT_S = 130   # cold-cache requests hang ~2min then return 524
FETCH_BUDGET_S = int(os.environ.get("EFFORT_TUNER_BUDGET_S", "600"))
# ^ whole fetch round stays within this deadline; env-overridable for ops
MULTICA = os.environ.get("MULTICA_CLI_PATH", "multica")
EXCLUDE_BLOCK = "effort-tuner-exclude"
COMMENT_FILE = "effort-tuner-comment.md"
# Tracking-issue status section (OL-1794). The script owns everything from
# this heading up to the next heading and rewrites it in place; the `state:`
# line inside carries the previous round's alert fingerprint, which is all
# the edge detection needs — no extra file or database. The collaborative
# editor's Markdown round-trip drops HTML comments and escapes bare
# underscores but keeps inline code, so that line and the params line are
# inline code (OL-1814).
STATUS_HEADING = "## 最新状态"
STATE_PREFIX = "state: `"
STATE_SUFFIX = "`"
FINGERPRINT_LEN = 16   # lowercase hex digits, what fingerprint() cuts to
FINGERPRINT_HEX = frozenset("0123456789abcdef")
REFRESHED_PREFIX = "刷新于 "

# codex-cli 0.177.4 `codex debug models`; cheapest first.
EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max", "ultra"]
MODEL_EFFORTS = {
    "gpt-6.3-astra": EFFORT_ORDER,
    "gpt-6-astra": EFFORT_ORDER,
    "gpt-6.1-sol": EFFORT_ORDER,
    "gpt-6.1-terra": EFFORT_ORDER,
    "gpt-6.2-sol": EFFORT_ORDER,
    "gpt-6.2-astra": EFFORT_ORDER,
    "gpt-6-sol": EFFORT_ORDER,
    "gpt-5.6-sol": EFFORT_ORDER,
    "gpt-5.6-terra": EFFORT_ORDER,
    "gpt-6-luna": EFFORT_ORDER[:-1],
    "gpt-5.6-luna": EFFORT_ORDER[:-1],
}

# codexradar also scores `persistent`, codex-cli's long-running work mode (a
# 24h budget per task) rather than a depth rung (OL-1767). It is silently
# ignored: never selected, never counted towards the 7-day peak, and neither
# its points nor its place in the website's effort list is checked or reported.
IGNORED_EFFORTS = frozenset(("persistent",))

# omp agents reach Codex models as `openai-codex/<model>` and accept omp's own
# effort enum only (server/pkg/agent/thinking.go): no ultra.
OMP_CODEX_PREFIX = "openai-codex/"
OMP_EFFORTS = frozenset(("low", "medium", "high", "xhigh", "max"))

# External values (website payloads, echoed exclude-list lines) pass this
# whitelist before entering any message: the server parses mentions on raw
# comment text (server/internal/util/mention.go), so backticks are no
# protection and arbitrary strings must never be echoed verbatim.
SAFE_RE = re.compile(r"^[A-Za-z0-9._:-]{1,80}$")


def safe(v):
    """Whitelist gate for external values on their way into a message."""
    s = str(v)
    return s if SAFE_RE.fullmatch(s) else "<非法值，已省略>"


def safe_all(values):
    """Render a collection of external values, each through safe()."""
    return "(%s)" % ", ".join(safe(v) for v in values)


class TunerError(Exception):
    """Anything that makes this round unsafe for a model; reported, not fatal.

    `reason` names the kind of failure and feeds the alert fingerprint, so it
    changes only when the underlying problem does; the message may carry
    volatile details (times, echoed stderr) and is only shown. A data error
    names its reason where the data is judged and the catch site adds the
    subject (`completed_at:<model>`); a CLI failure gets the generic reason
    and the catch site names the operation instead (`agents`, `write:<id>`).
    """

    def __init__(self, message="", reason="multica"):
        super().__init__(message)
        self.reason = reason


def run_multica(args):
    """Run a multica subcommand, parse stdout only (never stderr)."""
    proc = subprocess.run([MULTICA] + args, capture_output=True, text=True)
    if proc.returncode != 0:
        raise TunerError("multica %s failed: %s" % (args[0], proc.stderr.strip()[:300]))
    return json.loads(proc.stdout)


def http_get_json(url, timeout=REQUEST_TIMEOUT_S):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def parse_ts(value):
    """Parse an ISO-8601 timestamp into an aware UTC datetime, else None."""
    if not isinstance(value, str):
        return None
    try:
        ts = datetime.fromisoformat(value)
    except ValueError:
        return None
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    return ts.astimezone(timezone.utc)


def parse_exclude_list(description):
    """Parse the ```effort-tuner-exclude fenced block -> set of agent IDs.

    Comments after # and blank lines are ignored; an empty block is fine.
    Raises TunerError when the block is missing or a line is not a valid UUID.
    """
    match = re.search(r"```" + EXCLUDE_BLOCK + r"\s*\n(.*?)```", description, re.S)
    if not match:
        raise TunerError("tracking-issue description has no ```%s``` block" % EXCLUDE_BLOCK,
                         reason="exclude-list")
    ids = set()
    for line_no, raw in enumerate(match.group(1).splitlines(), 1):
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        try:
            ids.add(str(uuid.UUID(line)))
        except ValueError:
            raise TunerError("exclude list line %d is not a UUID: %s"
                             % (line_no, safe(line)), reason="exclude-list") from None
    return ids


def scope(model):
    """(site model, efforts the tuner may set) for a managed agent's model.

    Codex agents carry the bare model and may take its whole table; an omp
    agent is keyed by `openai-codex/<model>` and capped to OMP_EFFORTS.
    """
    base = model.removeprefix(OMP_CODEX_PREFIX)
    table = MODEL_EFFORTS[base]
    if base != model:
        table = [e for e in table if e in OMP_EFFORTS]
    return base, table


def list_managed_agents(exclude=(), multica=None):
    """Active Codex-model agents on codex and omp runtimes, keyed by ID, plus
    per-agent skip notes.

    Excluded agents are dropped before any model check (spec OL-259 §1.2
    precedes §1.3), so excluding an agent also silences its model problems.
    On omp only `openai-codex/<model>` agents are in scope: another vendor's
    model is left alone without a note. Agents with an empty model or a model
    outside MODEL_EFFORTS are reported and left alone: the daemon drops the
    effort setting for an empty model.
    """
    if multica is None:
        multica = run_multica
    runtimes = multica(["runtime", "list", "--output", "json"])
    providers = {r["id"]: r.get("provider") for r in runtimes}
    agents = multica(["agent", "list", "--output", "json"])
    managed, skipped = {}, []
    for a in agents:
        provider = providers.get(a.get("runtime_id"))
        if provider not in ("codex", "omp") or a.get("archived_at"):
            continue
        if a["id"] in exclude:
            continue
        model = a.get("model") or ""
        omp = provider == "omp"
        if omp and not model.startswith(OMP_CODEX_PREFIX):
            continue  # another vendor's model: out of scope, nothing to report
        base = model.removeprefix(OMP_CODEX_PREFIX) if omp else model
        if not model:
            skipped.append((a["id"], a.get("name", ""), "model is empty"))
        elif base not in MODEL_EFFORTS:
            skipped.append((a["id"], a.get("name", ""),
                            "model %s not in effort table" % model))
        else:
            managed[a["id"]] = a
    return managed, skipped


def finite_number(value):
    """Ints are always finite; floats must not be NaN/Inf (no int->float cast)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return isinstance(value, int) or math.isfinite(value)


def score_max_ok(value):
    """Value is a numeric 150; bool is not a number and NaN/Inf never match."""
    if not finite_number(value):
        return False
    return value == SCORE_MAX


def fetch_trends(deadline, http_get=None):
    """Fetch intelligence-trends.json with one retry and validate its envelope.

    Each attempt's timeout is capped by the time left before the deadline, so
    the whole fetch stays inside FETCH_BUDGET_S. Raises TunerError on a failed
    fetch or an incompatible payload: the round then changes nothing.
    """
    if http_get is None:
        http_get = http_get_json
    payload = None
    for attempt_no in (1, 2):
        left = deadline - time.monotonic()
        if left <= 0:
            break
        try:
            payload = http_get(TRENDS_URL, timeout=min(REQUEST_TIMEOUT_S, left))
            break
        except Exception as exc:  # timeouts, 524s, DNS — all retryable
            print("trends fetch failed (attempt %d): %s" % (attempt_no, exc),
                  file=sys.stderr)
    # Each check raises with its own reason: a network failure and a data
    # contract violation are different problems, and so are two contract
    # violations — the alert fingerprint must tell them apart.
    if payload is None:
        raise TunerError("intelligence-trends 抓取失败", reason="fetch")
    if not isinstance(payload, dict):
        raise TunerError("intelligence-trends 返回格式不对：expected dict, got %s"
                         % type(payload).__name__, reason="payload:type")
    schema = payload.get("schema")
    if schema != TRENDS_SCHEMA:
        raise TunerError("intelligence-trends schema 不对：expected %s, got %s"
                         % (safe(TRENDS_SCHEMA), safe(schema)), reason="payload:schema")
    score_max = payload.get("score_max")
    if not score_max_ok(score_max):
        raise TunerError("intelligence-trends score_max 不是 %d：%s"
                         % (SCORE_MAX, safe(score_max)), reason="payload:score_max")
    batches = payload.get("batches")
    if not isinstance(batches, list):
        raise TunerError("intelligence-trends batches 不是列表：got %s"
                         % type(batches).__name__, reason="payload:batches")
    for batch in batches:
        if not isinstance(batch, dict):
            raise TunerError("intelligence-trends batches 含非对象元素：got %s"
                             % type(batch).__name__, reason="payload:batch")
    return payload


@dataclass
class TrendBatch:
    raw: dict
    completed: datetime | None
    points_by_model: dict
    points_valid: bool
    score_max_valid: bool

    def claims_model(self, model):
        efforts = self.raw.get("model_efforts")
        return model in self.points_by_model or (
            isinstance(efforts, dict) and model in efforts)


def prepare_batches(payload):
    """Parse dates and index points once for selection and history."""
    batches = []
    for raw in payload["batches"]:
        points = raw.get("points")
        points_valid = isinstance(points, list)
        by_model = {}
        for point in points if points_valid else ():
            model = point.get("model") if isinstance(point, dict) else None
            if not isinstance(model, str) or not model:
                points_valid = False
                continue
            effort = point.get("effort")
            if not isinstance(effort, str) or not effort or "score" not in point:
                points_valid = False
            by_model.setdefault(model, []).append(point)
        batches.append(TrendBatch(raw, parse_ts(raw.get("completed_at")), by_model,
                                  points_valid, score_max_ok(raw.get("score_max"))))
    earliest = datetime.min.replace(tzinfo=timezone.utc)
    return sorted(batches, key=lambda batch: batch.completed or earliest, reverse=True)


def latest_batch(model, batches):
    """Pick the newest measurement, blocking a model on ambiguous timestamps."""
    claimed = [batch for batch in batches if batch.claims_model(model)]
    if any(batch.completed is None for batch in claimed):
        raise TunerError("model %s: 包含该模型的批次存在无法解析的 completed_at"
                         % model, reason="completed_at")
    for batch in claimed:
        if not batch.points_valid:
            raise TunerError("model %s: 批次 points 结构损坏" % model, reason="points")
        if model not in batch.points_by_model:
            continue
        if not batch.score_max_valid:
            raise TunerError("model %s: 最新批次 score_max 不是 %d：%s"
                             % (model, SCORE_MAX, safe(batch.raw.get("score_max"))),
                             reason="score_max")
        return batch
    return None


def common_efforts_for(model, batch):
    """Efforts present in both the script table and the batch's model_efforts.

    Returns (common, note) — common is cheapest-first; note is a disagreement
    message (spec OL-1463 §3) or None. Single source of truth for "both sides
    have it": used for ranking and for the 7-day peak. IGNORED_EFFORTS are
    dropped from the website's list first, so listing one is no disagreement.
    An omp group is then compared within OMP_EFFORTS: rungs omp cannot take
    are no disagreement either.
    """
    base, table = scope(model)
    model_efforts = batch.get("model_efforts")
    raw = model_efforts.get(base) if isinstance(model_efforts, dict) else None
    site = []
    if isinstance(raw, list):
        site = [e for e in raw if isinstance(e, str) and e not in IGNORED_EFFORTS]
    if base != model:
        site = [e for e in site if e in OMP_EFFORTS]
    common = [e for e in table if e in site]
    note = None
    if set(table) != set(site):
        note = ("effort table and website disagree for %s "
                "(script=%s website=%s)"
                % (model, safe_all(sorted(table)), safe_all(site)))
    return common, note


def model_scores(model, points):
    """Validate scores for a model in a structurally valid batch.

    A null score stays in the map (it is displayed as missing and never ranks).
    Bool, non-numeric, NaN and infinite scores are format errors rather than
    quietly-dropped candidates. Values are never echoed — only type names —
    so malformed payloads cannot smuggle strings into comments. Points of an
    IGNORED_EFFORTS rung are dropped before any of that: not scored, not checked.
    """
    scores = {}
    for point in points:
        effort = point["effort"]
        if effort in IGNORED_EFFORTS:
            continue
        if effort in scores:
            raise TunerError("duplicate point for %s/%s" % (model, safe(effort)),
                             reason="scores")
        score = point["score"]
        if score is None:
            scores[effort] = None
            continue
        if not finite_number(score):
            raise TunerError("score for %s/%s is not a finite number: %s"
                             % (model, safe(effort), type(score).__name__), reason="scores")
        if not 0 <= score <= SCORE_MAX:
            raise TunerError("score for %s/%s is outside the 0..%d range: %s"
                             % (model, safe(effort), SCORE_MAX,
                                type(score).__name__), reason="scores")
        scores[effort] = score
    return scores


def pick_efforts(model, batch, scores):
    """Selection rule (spec OL-1463 §3). Returns (target, S, common, notes).

    target is None when no effort qualifies (model untouched this round).
    Raises TunerError when a candidate score is malformed.
    """
    common, note = common_efforts_for(model, batch)
    notes = [note] if note else []
    candidates = [e for e in common if scores.get(e) is not None]
    if not candidates:
        return None, None, common, notes
    s_max = max(scores[e] for e in candidates)
    target = min((e for e in candidates if scores[e] >= s_max - TIE_RANGE),
                 key=EFFORT_ORDER.index)
    return target, s_max, common, notes


def batch_best(model, batch):
    """Best usable score for `model` in one batch, or None (advisory path)."""
    base, _ = scope(model)
    common, _ = common_efforts_for(model, batch.raw)
    best = None
    for point in batch.points_by_model.get(base, ()):
        if point.get("effort") not in common:
            continue
        score = point.get("score")
        if finite_number(score) and 0 <= score <= SCORE_MAX and (best is None or score > best):
            best = score
    return best


def degrade_peak(model, batches, compatibility_key, now):
    """Peak score over the last HISTORY_WINDOW_DAYS UTC days ending at now.

    Only batches with the same non-empty compatibility_key count: a judge or
    rubric change makes older scores incomparable. Historical batches whose
    score_max is not 150 (bool included) or whose key is not a non-empty string
    are skipped. Per UTC day, the max across that day's batches; the window is
    [today-6, today] regardless of staleness. Returns (peak, day) or
    (None, None).
    """
    if not isinstance(compatibility_key, str) or not compatibility_key:
        return None, None
    today = now.astimezone(timezone.utc).date()
    cutoff = today - timedelta(days=HISTORY_WINDOW_DAYS - 1)
    days = {}
    for batch in batches:
        completed = batch.completed
        if completed is None or not batch.score_max_valid:
            continue
        batch_key = batch.raw.get("compatibility_key")
        if not isinstance(batch_key, str) or not batch_key \
                or batch_key != compatibility_key:
            continue
        if completed > now + timedelta(hours=FUTURE_TOLERANCE_HOURS):
            continue  # a future completion cannot be a real past measurement
        day = completed.date()
        if not (cutoff <= day <= today):
            continue
        best = batch_best(model, batch)
        if best is None:
            continue
        days[day] = max(days.get(day, best), best)
    if not days:
        return None, None
    peak_day = max(days, key=lambda d: days[d])
    return days[peak_day], peak_day.isoformat()


def degrade_alert(model, s_max, peak, peak_day):
    """Alert string when S fell DEGRADE_THRESHOLD below the 7-day peak."""
    if peak is None or s_max is None or s_max > peak - DEGRADE_THRESHOLD:
        return None
    return ("degrade: %s best %.1f vs 7-day peak %.1f on %s (down %.1f pts)"
            % (model, s_max, peak, safe(peak_day), peak - s_max))


def plan_changes(managed, targets, scores):
    """Decide per-agent writes (spec OL-259 §5). Returns (changes, anomalies).

    anomalies are (reason, message) pairs. A model is blocked for the round
    when any of its managed agents sits on an effort that is in the table but
    has no usable score in the chosen batch: that agent must not move, and
    all agents of a model share one effort, so none of them move.
    """
    anomalies, blocked = [], set()
    for a in managed.values():
        model, current = a["model"], a.get("thinking_level") or ""
        # only models evaluated this round: models skipped for a model-level
        # anomaly (no batch, stale data, format error) are already named there
        if current and current in scope(model)[1] and model in scores \
                and scores[model].get(current) is None:
            anomalies.append(("frozen:%s" % model,
                              "agent %s (%s): current effort %s missing this round; "
                              "model %s not changed" % (a["id"], a.get("name", ""),
                                                        current, model)))
            blocked.add(model)
    changes = []
    for a in managed.values():
        model, current = a["model"], a.get("thinking_level") or ""
        target = None if model in blocked else targets.get(model)
        if target and target != current:
            changes.append((a["id"], a.get("name", ""), current or "(empty)", target))
    # same wording as the mismatch anomaly: name every agent left untouched
    frozen = {}
    for a in managed.values():
        if a["model"] in blocked:
            frozen.setdefault(a["model"], []).append(
                "%s (%s)" % (a["id"], a.get("name", "")))
    for model in sorted(frozen):
        anomalies.append(("frozen:%s" % model,
                          "本轮未改该模型的 agent：%s" % "、".join(frozen[model])))
    return changes, anomalies


def fmt_score(x):
    return "null" if x is None else "%.1f" % x


def status_section(description):
    """Lines of the tracking issue's `## 最新状态` section, heading included.

    Line-level split, no regex: the section runs from its heading up to the
    next heading line (any `#` level) or the end of the description, and the
    blank lines before that next heading stay outside so a rewrite leaves the
    surrounding layout untouched. None when the heading is missing or appears
    more than once.
    """
    lines = description.splitlines()
    starts = [i for i, line in enumerate(lines) if line.strip() == STATUS_HEADING]
    if len(starts) != 1:
        return None
    start = starts[0]
    end = next((i for i in range(start + 1, len(lines))
                if lines[i].lstrip().startswith("#")), len(lines))
    while end > start + 1 and not lines[end - 1].strip():
        end -= 1
    return lines[start:end]


def state_fingerprint(section):
    """The fingerprint the previous round left in its status section, or None.

    String splitting and hex checking, no regex: only exactly FINGERPRINT_LEN
    lowercase hex digits between the markers count, so a hand-edited or
    mangled `state:` line reads as no fingerprint.
    """
    for line in section:
        if line.startswith(STATE_PREFIX) and line.endswith(STATE_SUFFIX):
            fp = line[len(STATE_PREFIX):len(line) - len(STATE_SUFFIX)]
            if len(fp) == FINGERPRINT_LEN and FINGERPRINT_HEX.issuperset(fp):
                return fp
    return None


def fingerprint(reasons):
    """Digest of a round's alert reasons: the same reason set, same value."""
    return hashlib.sha256(
        "\n".join(sorted(set(reasons))).encode("utf-8")).hexdigest()[:FINGERPRINT_LEN]


def substantive(lines):
    """The result-bearing lines of a status section. The fingerprint marker,
    the refresh time and blank lines are dropped, so two rounds with the same
    outcome compare equal and the second write is skipped."""
    return [line.strip() for line in lines
            if line.strip() and not line.startswith((STATE_PREFIX, REFRESHED_PREFIX))]


def level_lines(managed, applied):
    """One line per model with its managed agents' current levels, sorted.
    An effort written this round already is the agent's current level."""
    moved = {agent_id: new for agent_id, _, _, new in applied}
    rows = sorted((a["model"], a.get("name", ""), a["id"],
                   moved.get(a["id"], a.get("thinking_level") or ""))
                  for a in managed.values())
    by_model = {}
    for model, name, agent_id, level in rows:
        by_model.setdefault(model, []).append(
            "%s（%s）%s" % (name, agent_id, level or "(empty)"))
    return ["%s：%s" % (model, "、".join(names))
            for model, names in sorted(by_model.items())]


def model_line(model, target, scores, common, day, peak):
    """One model's latest-batch scores next to its pick and 7-day (peak, day)."""
    rungs = " · ".join("%s %s" % (e, "missing" if scores.get(e) is None
                                  else fmt_score(scores[e])) for e in common)
    best, peak_day = peak
    return "%s（批次 %s）：%s → %s；7 天峰值 %s" % (
        model, safe(day), rungs or "无候选档", target or "本轮不动",
        "—" if best is None else "%s（%s）" % (fmt_score(best), safe(peak_day)))


def render_status(now, applied, issues, alerts, model_lines, managed, fp):
    """The tracking issue's `## 最新状态` section for one round, heading
    included. issues / alerts are (reason, message) pairs."""
    summary = ["%s %d" % (label, len(items)) for items, label in
               ((applied, "换档"), (issues, "异常"), (alerts, "整体降智")) if items]
    lines = [STATUS_HEADING, "",
             STATE_PREFIX + fp + STATE_SUFFIX, "",
             REFRESHED_PREFIX + now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "",
             "结论：%s" % ("、".join(summary) or "一切正常，本轮无换档"), ""]
    if applied:
        lines += ["**本轮换档**", *("- %s (%s): %s → %s" % c for c in applied), ""]
    if model_lines:
        lines += ["**各模型最新批次（满分 %d）**" % SCORE_MAX,
                  *("- " + model_lines[m] for m in sorted(model_lines)), ""]
    levels = level_lines(managed, applied)
    if levels:
        lines += ["**在管智能体当前档位**", *("- " + line for line in levels), ""]
    if issues:
        lines += ["**异常**", *("- " + msg for _, msg in issues), ""]
    if alerts:
        lines += ["**整体降智，换档没用，要不要换模型由 Master 决定**",
                  *("- " + msg for _, msg in alerts), ""]
    lines.append("params: `tie_range=%d freshness=%dh future=%dh "
                 "degrade_threshold=%d window=%dd`"
                 % (TIE_RANGE, FRESHNESS_HOURS, FUTURE_TOLERANCE_HOURS,
                    DEGRADE_THRESHOLD, HISTORY_WINDOW_DAYS))
    return lines


def render_alert(issues, alerts):
    """The edge-alert comment; the full picture is in the status section."""
    lines = ["本轮出现新的异常或整体降智，或告警原因较上轮变化；详见正文「最新状态」。"]
    if issues:
        lines += ["", "**异常**", *("- " + msg for _, msg in issues)]
    if alerts:
        lines += ["", "**整体降智，换档没用，要不要换模型由 Master 决定**",
                  *("- " + msg for _, msg in alerts)]
    return "\n".join(lines)


def post_comment(tracking_issue, body, multica):
    """Send one comment through a UTF-8 file, then remove the file."""
    with open(COMMENT_FILE, "w", encoding="utf-8") as fh:
        fh.write(body + "\n")
    try:
        multica(["issue", "comment", "add", tracking_issue, "--content-file", COMMENT_FILE])
    finally:
        os.remove(COMMENT_FILE)


def apply_changes(changes, dry_run=False, multica=None):
    """Write per-agent effort changes (spec OL-259 §5.2). Returns (applied, issues).

    A failed update or a mismatched read-back is recorded as a (reason,
    message) issue and the round moves on to the next agent; already-applied
    changes are kept and listed in the status section.
    """
    if multica is None:
        multica = run_multica
    applied, issues = [], []
    for agent_id, name, old, new in changes:
        if dry_run:
            print("dry-run: would set %s (%s) thinking_level %s → %s"
                  % (agent_id, name, old, new))
            applied.append((agent_id, name, old, new))
            continue
        try:
            multica(["agent", "update", agent_id, "--thinking-level", new])
        except TunerError as exc:
            issues.append(("write:%s" % agent_id,
                           "agent %s (%s) 改为 %s 失败：%s" % (agent_id, name, new, exc)))
            continue
        try:
            after = multica(["agent", "get", agent_id, "--output", "json"])
        except TunerError as exc:
            # the update may already have taken effect — we just cannot confirm
            issues.append(("write:%s" % agent_id,
                           "agent %s (%s) 改为 %s 后无法确认是否生效：%s"
                           % (agent_id, name, new, exc)))
            continue
        got = after.get("thinking_level") or ""
        if got != new:
            issues.append(("write:%s" % agent_id,
                           "agent %s (%s) 改为 %s 失败：回读为 %s"
                           % (agent_id, name, new, got or "(empty)")))
            continue
        applied.append((agent_id, name, old, new))
        print("changed %s (%s): %s → %s" % (agent_id, name, old, new))
    return applied, issues


def run_round(tracking_issue, dry_run=False, multica=None, http_get=None, now=None):
    """One full round: read, fetch, decide, write, report. Returns exit code.

    multica / http_get / now are injection points for the offline tests; `now`
    drives both freshness and the 7-day degrade window. issues and alerts are
    (reason, message) pairs: the reason is a stable tag naming the kind of
    problem and its subject and feeds the alert fingerprint, the message is
    what readers see. Data errors take their reason from the TunerError raised
    (plus the model where the loop is per model); operational failures are
    tagged where they happen.
    """
    if multica is None:
        multica = run_multica
    if now is None:
        now = datetime.now(timezone.utc)
    elif now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    issues, alerts, applied = [], [], []
    managed, scores, model_lines = {}, {}, {}

    def finish():
        section = status_section(description)
        if section is None:
            issues.append(("status-section", "跟踪单正文须有且仅有一个 `%s` 标题；本轮状态未写回"
                           % STATUS_HEADING))
        previous = state_fingerprint(section) if section else None
        current = fingerprint(reason for reason, _ in issues + alerts)
        lines = render_status(now, applied, issues, alerts, model_lines, managed, current)
        print("status section:")
        print("\n".join(lines))
        write_failed = False
        if section is None:
            print("status section missing, not written")
        elif substantive(section) != substantive(lines):
            if dry_run:
                print("dry-run: would refresh the status section in place")
            else:
                try:
                    multica(["issue", "edit-description", tracking_issue,
                             "--old", "\n".join(section), "--new", "\n".join(lines)])
                    print("status section refreshed in place")
                except TunerError as exc:
                    write_failed = True
                    issues.append(("status-write", "状态区写回失败：%s" % exc))
        else:
            print("status section unchanged, write skipped")
        if (issues or alerts) and (write_failed or previous != current):
            comment = render_alert(issues, alerts)
            if dry_run:
                print("dry-run: alert comment not sent:")
                print(comment)
            else:
                post_comment(tracking_issue, comment, multica)
                print("alert posted to %s:" % tracking_issue)
                print(comment)
        else:
            print("no alert (%s)" % ("same as last round" if issues or alerts
                                     else "nothing to alert"))
        return 0

    issue = multica(["issue", "get", tracking_issue, "--output", "json"])
    description = issue.get("description") or ""
    try:
        exclude = parse_exclude_list(description)
    except TunerError as exc:
        # spec OL-259 §1.2: nothing is changed at all this round
        issues.append((exc.reason, "%s；本轮未改任何 agent" % exc))
        return finish()
    try:
        managed, skipped = list_managed_agents(exclude, multica=multica)
    except TunerError as exc:
        issues.append(("agents", "%s；本轮未改任何 agent" % exc))
        return finish()
    for agent_id, name, why in skipped:
        issues.append(("skipped:%s" % agent_id,
                       "agent %s (%s) skipped: %s；本轮未改该 agent" % (agent_id, name, why)))

    targets = {}
    if managed:
        deadline = time.monotonic() + FETCH_BUDGET_S
        try:
            batches = prepare_batches(fetch_trends(deadline, http_get=http_get))
        except TunerError as exc:
            issues.append((exc.reason, "%s；本轮未改任何 agent" % exc))
            return finish()
        models = sorted({a["model"] for a in managed.values()})
        for model in models:
            base, _ = scope(model)
            model_agents = "、".join("%s (%s)" % (a["id"], a.get("name", ""))
                                    for a in managed.values()
                                    if a["model"] == model)
            try:
                batch = latest_batch(base, batches)
            except TunerError as exc:
                issues.append(("%s:%s" % (exc.reason, model),
                               "%s；本轮未改该模型的 agent：%s" % (exc, model_agents)))
                continue
            if batch is None:
                issues.append(("no-batch:%s" % model,
                               "model %s: intelligence-trends 中没有包含该模型的有效批次；"
                               "本轮未改该模型的 agent：%s" % (model, model_agents)))
                continue
            completed = batch.completed
            if completed > now + timedelta(hours=FUTURE_TOLERANCE_HOURS):
                issues.append(("future:%s" % model,
                               "model %s: 最新批次完成于 %s，晚于当前时间超过 %d 小时；"
                               "本轮未改该模型的 agent：%s"
                               % (model, safe(completed.strftime("%Y-%m-%dT%H:%M:%SZ")),
                                  FUTURE_TOLERANCE_HOURS, model_agents)))
                continue
            age = now - completed
            if age > timedelta(hours=FRESHNESS_HOURS):
                issues.append(("stale:%s" % model,
                               "model %s: 最新有效批次完成于 %s，距今 %.1f 小时，超过 %d 小时新鲜度阈值；"
                               "本轮未改该模型的 agent：%s"
                               % (model, safe(completed.strftime("%Y-%m-%dT%H:%M:%SZ")),
                                  age.total_seconds() / 3600.0, FRESHNESS_HOURS,
                                  model_agents)))
                continue
            try:
                model_points = model_scores(model, batch.points_by_model[base])
                target, s_max, common, notes = pick_efforts(model, batch.raw, model_points)
            except TunerError as exc:
                issues.append(("%s:%s" % (exc.reason, model),
                               "%s；本轮未改该模型的 agent：%s" % (exc, model_agents)))
                continue
            issues.extend(("table:%s" % model, note) for note in notes)
            scores[model] = model_points
            targets[model] = target
            peak = ((degrade_peak(model, batches, batch.raw.get("compatibility_key"), now))
                    if target is not None else (None, None))
            alert = degrade_alert(model, s_max, *peak)
            if alert:
                alerts.append(("degrade:%s" % model, alert))
            model_lines[model] = model_line(model, target, model_points, common,
                                            completed.date().isoformat(), peak)
        changes, plan_issues = plan_changes(managed, targets, scores)
        issues.extend(plan_issues)
        applied, write_issues = apply_changes(changes, dry_run=dry_run, multica=multica)
        issues.extend(write_issues)
    return finish()


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--tracking-issue", required=True,
                   help="tracking issue key or ID: exclude list source, status section "
                        "and alert target")
    p.add_argument("--dry-run", action="store_true",
                   help="compute and print the status section and any alert; change nothing")
    args = p.parse_args(argv)
    try:
        return run_round(args.tracking_issue, dry_run=args.dry_run)
    except TunerError as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
