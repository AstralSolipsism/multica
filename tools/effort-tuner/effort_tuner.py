#!/usr/bin/env python3
"""Codex effort auto-tuner (OL-259 / OL-1463 / OL-1767 / OL-1794 / OL-1838 / OL-1869 / OL-2015).

Reads codexradar.com's five-task trend block (`codex-five-task-trend`, embedded
in the homepage) for the models used by managed Codex agents and moves each
agent to the reasoning effort level with the highest score; only exact ties go
to the cheaper level. Each round rewrites the tracking issue's `## 最新状态`
section in place, skipped when nothing changed. See README.md.
"""

import argparse
import json
import math
import os
import re
import string
import subprocess
import sys
import time
import urllib.request
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

# ---- tunables (spec OL-1463 §3) ----
HISTORY_WINDOW_DAYS = 7
FRESHNESS_HOURS = 72     # a model's latest batch older than this is not used
FUTURE_TOLERANCE_HOURS = 24  # completed_at may lead the clock by at most this
# Since 2026-12-12 the site's headline total is the five-task weighted score
# (奶龙 90 / 秦始皇 24 / 庞贝 18 / 鹈鹕 9 / 糖果 9), published only as a JSON
# block embedded in the homepage: the newest round at the top, older ones in
# `previous[]` oldest first. The four-task intelligence-trends.json it replaced
# no longer tells the rungs apart (OL-2015).
HOME_URL = "https://codexradar.com/"
TREND_BLOCK_ID = "codex-five-task-trend"
TREND_OPEN_TAG = '<script type="application/json" id="%s">' % TREND_BLOCK_ID
TREND_CLOSE_TAG = "</script>"
FIVE_TASK_PROTOCOL = "five-nailong-weighted-150-20261212"
SCORE_MAX = 150
USER_AGENT = "labrastro-effort-tuner/1"
REQUEST_TIMEOUT_S = 130   # cold-cache requests hang ~2min then return 524
FETCH_BUDGET_S = int(os.environ.get("EFFORT_TUNER_BUDGET_S", "600"))
# ^ whole fetch round stays within this deadline; env-overridable for ops
MULTICA = os.environ.get("MULTICA_CLI_PATH", "multica")
EXCLUDE_BLOCK = "effort-tuner-exclude"
# Tracking-issue status section (OL-1794). The script owns everything from
# this heading up to the next heading and rewrites it in place, always
# matching the stored text verbatim for `--old`.
STATUS_HEADING = "## 最新状态"
REFRESHED_PREFIX = "刷新于 "
# The collaborative editor re-saves a description through its Markdown codec
# (packages/views/editor/schema/codec.ts): its parser drops the backslash of
# every `\` + ASCII punctuation escape, and its serializer encodes & < > as
# HTML entities and backslash-escapes \ ` * _ [ ] ~ outside inline code,
# whose content it keeps verbatim. The skip comparison undoes both on either
# side, so a section read back from the issue equals the freshly rendered text
# it came from. Dynamic text is rendered as inline code (see code()) because
# the comparison does not rebuild Markdown structure the codec changes — a
# bare URL or email address autolinked, `_x_` emphasised as `*x*`, `~x~`
# struck through as `~~x~~`, stray backticks or `**` — which would otherwise
# rewrite every round while such text persists
ESCAPED = frozenset(string.punctuation)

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
# whitelist before entering the tracking issue's description: the server
# parses mention links there too (server/internal/util/mention.go), so
# backticks are no protection and arbitrary strings must never be echoed
# verbatim.
SAFE_RE = re.compile(r"^[A-Za-z0-9._:-]{1,80}$")


def safe(v):
    """Whitelist gate for external values on their way into a message."""
    s = str(v)
    return s if SAFE_RE.fullmatch(s) else "<非法值，已省略>"


def safe_all(values):
    """Render a collection of external values, each through safe()."""
    return "(%s)" % ", ".join(safe(v) for v in values)


class TunerError(Exception):
    """A failed multica call or an unusable trends payload. The round catches
    it per step and reports the message in the status section; only a tracking
    issue that cannot be read or a failed status write ends the run with
    exit 1."""


def run_multica(args):
    """Run a multica subcommand, parse stdout only (never stderr)."""
    proc = subprocess.run([MULTICA] + args, capture_output=True, text=True)
    if proc.returncode != 0:
        raise TunerError("multica %s failed: %s" % (args[0], proc.stderr.strip()[:300]))
    return json.loads(proc.stdout)


def http_get_text(url, timeout=REQUEST_TIMEOUT_S):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8")


def trend_block(html):
    """The homepage's parsed `codex-five-task-trend` JSON block.

    The block sits in a <script type="application/json"> element. JSON cannot
    hold a literal `</script` (a browser would end the element there), so the
    first closing tag after the opening one ends the block.
    """
    start = html.find(TREND_OPEN_TAG)
    if start < 0:
        raise TunerError("首页缺少 %s 数据块" % TREND_BLOCK_ID)
    start += len(TREND_OPEN_TAG)
    end = html.find(TREND_CLOSE_TAG, start)
    if end < 0:
        raise TunerError("首页 %s 数据块没有闭合" % TREND_BLOCK_ID)
    try:
        return json.loads(html[start:end])
    except ValueError:
        raise TunerError("首页 %s 数据块不是合法 JSON" % TREND_BLOCK_ID) from None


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
        raise TunerError("tracking-issue description has no %s block" % EXCLUDE_BLOCK)
    ids = set()
    for line_no, raw in enumerate(match.group(1).splitlines(), 1):
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        try:
            ids.add(str(uuid.UUID(line)))
        except ValueError:
            raise TunerError("exclude list line %d is not a UUID: %s"
                             % (line_no, safe(line))) from None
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


def fetch_trends(deadline, http_get=None):
    """Fetch the homepage and return its validated five-task trend block.

    Each attempt's timeout is capped by the time left before the deadline, so
    the whole fetch stays inside FETCH_BUDGET_S. Raises TunerError on a failed
    fetch or an incompatible block: the round then changes nothing.
    """
    if http_get is None:
        http_get = http_get_text
    html = None
    for attempt_no in (1, 2):
        left = deadline - time.monotonic()
        if left <= 0:
            break
        try:
            html = http_get(HOME_URL, timeout=min(REQUEST_TIMEOUT_S, left))
            break
        except Exception as exc:  # timeouts, 524s, DNS — all retryable
            print("homepage fetch failed (attempt %d): %s" % (attempt_no, exc),
                  file=sys.stderr)
    if html is None:
        raise TunerError("codexradar 首页抓取失败")
    block = trend_block(html)
    if not isinstance(block, dict):
        raise TunerError("%s 返回格式不对：expected dict, got %s"
                         % (TREND_BLOCK_ID, type(block).__name__))
    protocol = block.get("protocol")
    if protocol != FIVE_TASK_PROTOCOL:
        raise TunerError("%s protocol 不对：expected %s, got %s"
                         % (TREND_BLOCK_ID, safe(FIVE_TASK_PROTOCOL), safe(protocol)))
    for key in ("points", "previous"):
        if not isinstance(block.get(key), list):
            raise TunerError("%s %s 不是列表：got %s"
                             % (TREND_BLOCK_ID, key, type(block[key]).__name__))
    for entry in block["previous"]:
        if not isinstance(entry, dict):
            raise TunerError("%s previous 含非对象元素：got %s"
                             % (TREND_BLOCK_ID, type(entry).__name__))
    return block


@dataclass
class TrendBatch:
    raw: dict
    completed: datetime | None
    points_by_model: dict
    points_valid: bool
    protocol_valid: bool


def prepare_batches(block):
    """Parse dates and index the rounds' points once for selection and history.

    The block's own round is the site's newest, but every round is sorted by
    completion here, newest first, so the order of `previous` does not matter.
    """
    batches = []
    for raw in [block, *block["previous"]]:
        points = raw.get("points")
        points_valid = isinstance(points, list)
        by_model = {}
        for point in points if points_valid else ():
            model = point.get("model") if isinstance(point, dict) else None
            if not isinstance(model, str) or not model:
                points_valid = False
                continue
            effort = point.get("effort")
            if not isinstance(effort, str) or not effort or "score150" not in point:
                points_valid = False
            by_model.setdefault(model, []).append(point)
        batches.append(TrendBatch(raw, parse_ts(raw.get("completed_at")), by_model,
                                  points_valid,
                                  raw.get("protocol") == FIVE_TASK_PROTOCOL))
    earliest = datetime.min.replace(tzinfo=timezone.utc)
    return sorted(batches, key=lambda batch: batch.completed or earliest, reverse=True)


def latest_batch(model, batches):
    """Pick a model's newest measurement, failing closed on unreadable rounds.

    Rounds are newest first. A round whose completed_at cannot be parsed
    cannot be ordered: if it mentions the model, or is broken outright, it
    blocks the model rather than letting selection fall back to an older
    round. The five-task data declares no per-model effort list, so a round
    with broken points could have measured anything: met before the model's
    newest readable round — that is, newer than it — it blocks the model too,
    while a clearly older broken round does not veto. A readable round that
    merely lacks the model is skipped.
    """
    for batch in batches:
        if batch.completed is None and (not batch.points_valid
                                        or model in batch.points_by_model):
            raise TunerError("model %s: 包含该模型的批次存在无法解析的 completed_at"
                             % model)
    for batch in batches:
        if not batch.points_valid:
            raise TunerError("round %s: points 结构损坏，无法判断是否测过 %s"
                             % (safe(batch.raw.get("round_id")), model))
        if model not in batch.points_by_model:
            continue
        if not batch.protocol_valid:
            raise TunerError("model %s: 最新批次 protocol 不是 %s：%s"
                             % (model, FIVE_TASK_PROTOCOL, safe(batch.raw.get("protocol"))))
        return batch
    return None


def common_efforts_for(model, points):
    """Efforts present in both the script table and the website's points.

    Returns (common, note) — common is cheapest-first; note is a disagreement
    message (spec OL-1463 §3) or None. The website's list for a model is the
    efforts of its points in the round: the five-task data declares no
    separate list. Single source of truth for "both sides have it": used for
    ranking and for the 7-day peak. IGNORED_EFFORTS are dropped from the
    website's list first, so a `persistent` point is no disagreement. An omp
    group is then compared within OMP_EFFORTS: rungs omp cannot take are no
    disagreement either.
    """
    base, table = scope(model)
    site = [p["effort"] for p in points if p["effort"] not in IGNORED_EFFORTS]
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
    so malformed payloads cannot smuggle strings into the tracking issue.
    Points of an IGNORED_EFFORTS rung are dropped before any of that: not
    scored, not checked.
    """
    scores = {}
    for point in points:
        effort = point["effort"]
        if effort in IGNORED_EFFORTS:
            continue
        if effort in scores:
            raise TunerError("duplicate point for %s/%s" % (model, safe(effort)))
        score = point["score150"]
        if score is None:
            scores[effort] = None
            continue
        if not finite_number(score):
            raise TunerError("score for %s/%s is not a finite number: %s"
                             % (model, safe(effort), type(score).__name__))
        if not 0 <= score <= SCORE_MAX:
            raise TunerError("score for %s/%s is outside the 0..%d range: %s"
                             % (model, safe(effort), SCORE_MAX,
                                type(score).__name__))
        scores[effort] = score
    return scores


def pick_efforts(model, points, scores):
    """Selection rule: strictly the highest score (OL-2015, no tie band).

    Returns (target, S, common, notes). Only levels scoring exactly S are
    candidates, and the cheapest of those wins, so a level that merely comes
    close never does. target is None when no effort qualifies (model untouched
    this round). Raises TunerError when a candidate score is malformed.
    """
    common, note = common_efforts_for(model, points)
    notes = [note] if note else []
    candidates = [e for e in common if scores.get(e) is not None]
    if not candidates:
        return None, None, common, notes
    s_max = max(scores[e] for e in candidates)
    target = min((e for e in candidates if scores[e] == s_max),
                 key=EFFORT_ORDER.index)
    return target, s_max, common, notes


def batch_best(model, batch):
    """Best usable score for `model` in one batch, or None (advisory path)."""
    base, _ = scope(model)
    common, _ = common_efforts_for(model, batch.points_by_model.get(base, ()))
    best = None
    for point in batch.points_by_model.get(base, ()):
        if point.get("effort") not in common:
            continue
        score = point.get("score150")
        if finite_number(score) and 0 <= score <= SCORE_MAX and (best is None or score > best):
            best = score
    return best


def degrade_peak(model, batches, parent_key, now):
    """Peak score over the last HISTORY_WINDOW_DAYS UTC days ending at now.

    Only rounds with the same non-empty parent_key count: a judge or rubric
    change makes older scores incomparable. Historical rounds whose protocol
    is not FIVE_TASK_PROTOCOL or whose key is not a non-empty string are
    skipped. Per UTC day, the max across that day's rounds; the window is
    [today-6, today] regardless of staleness. Returns (peak, day) or
    (None, None).
    """
    if not isinstance(parent_key, str) or not parent_key:
        return None, None
    today = now.astimezone(timezone.utc).date()
    cutoff = today - timedelta(days=HISTORY_WINDOW_DAYS - 1)
    days = {}
    for batch in batches:
        completed = batch.completed
        if completed is None or not batch.protocol_valid:
            continue
        batch_key = batch.raw.get("parent_key")
        if not isinstance(batch_key, str) or not batch_key \
                or batch_key != parent_key:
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


def plan_changes(managed, targets, scores):
    """Decide per-agent writes (spec OL-259 §5). Returns (changes, anomalies).

    anomalies are message strings shown in the status section. A model is
    blocked for the round when any of its managed agents sits on an effort
    that is in the table but has no usable score in the chosen batch: that
    agent must not move, and all agents of a model share one effort, so none
    of them move.
    """
    anomalies, blocked = [], set()
    for a in managed.values():
        model, current = a["model"], a.get("thinking_level") or ""
        # only models evaluated this round: models skipped for a model-level
        # anomaly (no batch, stale data, format error) are already named there
        if current and current in scope(model)[1] and model in scores \
                and scores[model].get(current) is None:
            anomalies.append("agent %s (%s): current effort %s missing this round; "
                             "model %s not changed" % (a["id"], a.get("name", ""),
                                                       current, model))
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
        anomalies.append("本轮未改该模型的 agent：%s" % "、".join(frozen[model]))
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


def plain(text):
    """One line as the script rendered it, before the editor's Markdown
    normalization: every backslash before ASCII punctuation dropped, left to
    right (a literal backslash is itself escaped), then the entities,
    `&amp;` last like the codec's own decoder."""
    chars, i = [], 0
    while i < len(text):
        if text[i] == "\\" and text[i + 1:i + 2] in ESCAPED:
            i += 1
        chars.append(text[i])
        i += 1
    return "".join(chars).replace("&lt;", "<").replace("&gt;", ">") \
        .replace("&quot;", '"').replace("&amp;", "&")


def substantive(lines):
    """The result-bearing lines of a status section in their plain form. The
    refresh time and blank lines are dropped, so two rounds with the same
    outcome compare equal whether or not the editor re-saved the stored
    section, and the second write is skipped."""
    return [plain(line.strip()) for line in lines
            if line.strip() and not line.startswith(REFRESHED_PREFIX)]


def code(text):
    """`text` quoted as inline code for the status section, "" when blank.
    The editor keeps what sits between backticks verbatim but stores it
    between single backticks whatever opened it, so the text is made one
    line (whitespace runs collapse) and carries no backtick (´ stands in)."""
    text = " ".join(str(text).replace("`", "´").split())
    return "`%s`" % text if text else ""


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
            "%s（%s）%s" % (code(name), agent_id, level or "(empty)"))
    return ["%s：%s" % (code(model), "、".join(names))
            for model, names in sorted(by_model.items())]


def model_line(model, target, scores, common, day, peak):
    """One model's latest-batch scores next to its pick and 7-day (peak, day)."""
    rungs = " · ".join("%s %s" % (e, "missing" if scores.get(e) is None
                                  else fmt_score(scores[e])) for e in common)
    best, peak_day = peak
    return "%s（批次 %s）：%s → %s；7 天峰值 %s" % (
        code(model), safe(day), rungs or "无候选档", target or "本轮不动",
        "—" if best is None else "%s（%s）" % (fmt_score(best), safe(peak_day)))


def render_status(now, applied, issues, model_lines, managed):
    """The tracking issue's `## 最新状态` section for one round, heading
    included. issues are message strings. Every agent name, model name and
    anomaly message is inline code: the editor keeps those verbatim, so text
    the codec would otherwise rebuild (see ESCAPED) does not rewrite the
    section every round."""
    summary = ["%s %d" % (label, len(items)) for items, label in
               ((applied, "换档"), (issues, "异常")) if items]
    lines = [STATUS_HEADING, "",
             REFRESHED_PREFIX + now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "",
             "结论：%s" % ("、".join(summary) or "一切正常，本轮无换档"), ""]
    if applied:
        lines += ["**本轮换档**",
                  *("- %s (%s): %s → %s" % (c[0], code(c[1]), c[2], c[3])
                    for c in applied), ""]
    if model_lines:
        lines += ["**各模型最新批次（满分 %d）**" % SCORE_MAX,
                  *("- " + model_lines[m] for m in sorted(model_lines)), ""]
    levels = level_lines(managed, applied)
    if levels:
        lines += ["**在管智能体当前档位**", *("- " + line for line in levels), ""]
    if issues:
        lines += ["**异常**", *("- " + code(msg) for msg in issues), ""]
    lines.append("params: `freshness=%dh future=%dh window=%dd`"
                 % (FRESHNESS_HOURS, FUTURE_TOLERANCE_HOURS,
                    HISTORY_WINDOW_DAYS))
    return lines


def apply_changes(changes, dry_run=False, multica=None):
    """Write per-agent effort changes (spec OL-259 §5.2). Returns (applied, issues).

    A failed update or a mismatched read-back is recorded as an issue message
    and the round moves on to the next agent; already-applied changes are
    kept and listed in the status section.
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
            issues.append("agent %s (%s) 改为 %s 失败：%s" % (agent_id, name, new, exc))
            continue
        try:
            after = multica(["agent", "get", agent_id, "--output", "json"])
        except TunerError as exc:
            # the update may already have taken effect — we just cannot confirm
            issues.append("agent %s (%s) 改为 %s 后无法确认是否生效：%s"
                          % (agent_id, name, new, exc))
            continue
        got = after.get("thinking_level") or ""
        if got != new:
            issues.append("agent %s (%s) 改为 %s 失败：回读为 %s"
                          % (agent_id, name, new, got or "(empty)"))
            continue
        applied.append((agent_id, name, old, new))
        print("changed %s (%s): %s → %s" % (agent_id, name, old, new))
    return applied, issues


def run_round(tracking_issue, dry_run=False, multica=None, http_get=None, now=None):
    """One full round: read, fetch, decide, write, report. Returns exit code.

    multica / http_get / now are injection points for the offline tests; `now`
    drives both freshness and the 7-day peak window. issues are the message
    strings the status section lists under 异常: a data error is the
    TunerError message (the per-model loop adds the agents left untouched),
    an operational failure is described where it happens.
    """
    if multica is None:
        multica = run_multica
    if now is None:
        now = datetime.now(timezone.utc)
    elif now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    issues, applied = [], []
    managed, scores, model_lines = {}, {}, {}

    def finish():
        section = status_section(description)
        lines = render_status(now, applied, issues, model_lines, managed)
        print("status section:")
        print("\n".join(lines))
        if section is None:
            print("error: 跟踪单正文须有且仅有一个 `%s` 标题；本轮状态未写回" % STATUS_HEADING,
                  file=sys.stderr)
            return 1
        if substantive(section) == substantive(lines):
            print("status section unchanged, write skipped")
        elif dry_run:
            print("dry-run: would refresh the status section in place")
        else:
            # a failed write raises TunerError: main() reports it and exits 1
            multica(["issue", "edit-description", tracking_issue,
                     "--old", "\n".join(section), "--new", "\n".join(lines)])
            print("status section refreshed in place")
        return 0

    issue = multica(["issue", "get", tracking_issue, "--output", "json"])
    description = issue.get("description") or ""
    try:
        exclude = parse_exclude_list(description)
    except TunerError as exc:
        # spec OL-259 §1.2: nothing is changed at all this round
        issues.append("%s；本轮未改任何 agent" % exc)
        return finish()
    try:
        managed, skipped = list_managed_agents(exclude, multica=multica)
    except TunerError as exc:
        issues.append("%s；本轮未改任何 agent" % exc)
        return finish()
    for agent_id, name, why in skipped:
        issues.append("agent %s (%s) skipped: %s；本轮未改该 agent" % (agent_id, name, why))

    targets = {}
    if managed:
        deadline = time.monotonic() + FETCH_BUDGET_S
        try:
            batches = prepare_batches(fetch_trends(deadline, http_get=http_get))
        except TunerError as exc:
            issues.append("%s；本轮未改任何 agent" % exc)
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
                issues.append("%s；本轮未改该模型的 agent：%s" % (exc, model_agents))
                continue
            if batch is None:
                issues.append("model %s: %s 中没有包含该模型的有效批次；"
                              "本轮未改该模型的 agent：%s"
                              % (model, TREND_BLOCK_ID, model_agents))
                continue
            completed = batch.completed
            if completed > now + timedelta(hours=FUTURE_TOLERANCE_HOURS):
                issues.append("model %s: 最新批次完成于 %s，晚于当前时间超过 %d 小时；"
                              "本轮未改该模型的 agent：%s"
                              % (model, safe(completed.strftime("%Y-%m-%dT%H:%M:%SZ")),
                                 FUTURE_TOLERANCE_HOURS, model_agents))
                continue
            age = now - completed
            if age > timedelta(hours=FRESHNESS_HOURS):
                issues.append("model %s: 最新有效批次完成于 %s，距今 %.1f 小时，超过 %d 小时新鲜度阈值；"
                              "本轮未改该模型的 agent：%s"
                              % (model, safe(completed.strftime("%Y-%m-%dT%H:%M:%SZ")),
                                 age.total_seconds() / 3600.0, FRESHNESS_HOURS,
                                 model_agents))
                continue
            try:
                model_points = model_scores(model, batch.points_by_model[base])
                target, _, common, notes = pick_efforts(
                    model, batch.points_by_model[base], model_points)
            except TunerError as exc:
                issues.append("%s；本轮未改该模型的 agent：%s" % (exc, model_agents))
                continue
            issues.extend(notes)
            scores[model] = model_points
            targets[model] = target
            peak = ((degrade_peak(model, batches, batch.raw.get("parent_key"), now))
                    if target is not None else (None, None))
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
                   help="tracking issue key or ID: exclude list source and the issue "
                        "whose status section is refreshed")
    p.add_argument("--dry-run", action="store_true",
                   help="compute and print the status section; change nothing")
    args = p.parse_args(argv)
    try:
        return run_round(args.tracking_issue, dry_run=args.dry_run)
    except TunerError as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
