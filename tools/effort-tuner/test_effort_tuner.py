#!/usr/bin/env python3
"""Offline unit tests for effort_tuner (OL-1463). No network.

Run: python3 test_effort_tuner.py  (also works under pytest)
"""
import contextlib
import copy
import datetime
import io
import itertools
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
import effort_tuner as et

ASTRA_ORDER = et.MODEL_EFFORTS["gpt-6-astra"]   # low..ultra
OMP_A63 = "openai-codex/gpt-6.3-astra"

FIXTURES = Path(__file__).parent / "fixtures"
UTC = datetime.timezone.utc
NOW = datetime.datetime(2026, 11, 19, 3, 0, tzinfo=UTC)
TODAY = NOW.date()

ID1 = "11111111-1111-1111-1111-111111111111"
ID2 = "22222222-2222-2222-2222-222222222222"
ID3 = "33333333-3333-3333-3333-333333333333"
ID4 = "44444444-4444-4444-4444-444444444444"


def load(name="intelligence-trends.json"):
    with open(FIXTURES / name, encoding="utf-8") as fh:
        return json.load(fh)


def fixture_batch(batch_id):
    return next(b for b in load()["batches"] if b["id"] == batch_id)


def latest_batch(model, payload):
    batch = et.latest_batch(model, et.prepare_batches(payload))
    return (batch.raw, batch.completed) if batch else (None, None)


def model_scores(model, raw):
    batch, = et.prepare_batches({"batches": [raw]})
    return et.model_scores(model, batch.points_by_model[model])


def degrade_peak(model, payload, compatibility_key, now):
    return et.degrade_peak(model, et.prepare_batches(payload), compatibility_key, now)


def degrade_alert(model, payload, compatibility_key, score, now):
    peak = et.degrade_peak(model, et.prepare_batches(payload), compatibility_key, now)
    return et.degrade_alert(model, score, *peak)


def point(model, effort, score):
    return {"model": model, "effort": effort, "score": score}


def make_batch(points, completed="2026-11-18T00:00:00+00:00", compat="k",
               efforts=None, score_max=150):
    b = {"id": "b", "score_max": score_max, "compatibility_key": compat,
         "completed_at": completed, "points": points}
    if efforts is not None:
        b["model_efforts"] = efforts
    return b


def with_points(model, scores, compat="k", completed="2026-11-18T00:00:00+00:00"):
    return make_batch([point(model, e, s) for e, s in scores.items()],
                      completed=completed, compat=compat,
                      efforts={model: list(scores)})


def agent(id_hex, model, thinking_level="", name="A", runtime="rt-codex"):
    return {"id": id_hex, "name": name, "model": model,
            "thinking_level": thinking_level, "archived_at": None,
            "runtime_id": runtime}


def description(exclude_body):
    """A tracking issue laid out like OL-1793: status section on top."""
    return ("rules\n\n## 最新状态\n\n> 等待脚本改造合入并完成首次刷新。\n\n"
            "## 不调档名单\n\n```effort-tuner-exclude\n%s\n```\n\n## 维护说明\n\n- see README"
            % exclude_body)


DESC = description(ID2)
NO_SECTION = "rules\n\n```effort-tuner-exclude\n%s\n```\n" % ID2


def editor_saves(text):
    """What the collaborative editor stores for a description (OL-1814): an
    HTML comment line comes back empty and a bare underscore outside inline
    code is escaped; inline code itself is kept verbatim."""
    lines = []
    for line in text.split("\n"):
        if line.startswith("<!--") and line.endswith("-->"):
            lines.append("")
        else:
            lines.append("`".join(p.replace("_", "\\_") if i % 2 == 0 else p
                                  for i, p in enumerate(line.split("`"))))
    return "\n".join(lines)


class ExcludeListTests(unittest.TestCase):
    def desc(self, body):
        return "before\n```effort-tuner-exclude\n%s\n```" % body

    def test_normal_list(self):
        ids = et.parse_exclude_list(self.desc("%s # me\n\n%s" % (ID1, ID2)))
        self.assertEqual(ids, {ID1, ID2})

    def test_empty_list(self):
        self.assertEqual(et.parse_exclude_list(self.desc("# only comments\n\n")), set())

    def test_missing_block(self):
        with self.assertRaises(et.TunerError):
            et.parse_exclude_list("no block here")

    def test_invalid_line_reports_line_number_and_sanitized_value(self):
        with self.assertRaises(et.TunerError) as ctx:
            et.parse_exclude_list(
                self.desc("%s\n[@someone](mention://member/deadbeef)" % ID1))
        # line number kept for locating; the pasted mention link is whitelisted
        self.assertIn("line 2", str(ctx.exception))
        self.assertIn("<非法值，已省略>", str(ctx.exception))
        self.assertNotIn("mention://", str(ctx.exception))


class ManagedAgentTests(unittest.TestCase):
    def run_filter(self, agents, exclude=()):
        runtimes = [{"id": "rt-codex", "provider": "codex"},
                    {"id": "rt-omp", "provider": "omp"},
                    {"id": "rt-other", "provider": "claude"}]
        calls = []

        def multica(args):
            calls.append(args)
            return runtimes if args[0] == "runtime" else agents

        return et.list_managed_agents(exclude, multica=multica), calls

    def test_filtering_and_skips(self):
        agents = [
            agent(ID1, "gpt-6.2-sol", "high"),
            agent(ID2, "", ""),                                       # empty model
            agent(ID3, "gpt-9", ""),                                  # unknown model
            {**agent(ID4, "gpt-6-astra"), "archived_at": "2026-10-01"},
            agent("55555555-5555-5555-5555-555555555555", "gpt-6-astra",
                  runtime="rt-other", name="other-runtime"),
        ]
        (managed, skipped), calls = self.run_filter(agents)
        self.assertEqual(list(managed), [ID1])
        self.assertEqual(len(skipped), 2)
        self.assertIn("model is empty", skipped[0][2])
        self.assertIn("not in effort table", skipped[1][2])
        self.assertEqual([c[0] for c in calls], ["runtime", "agent"])

    def test_excluded_agent_silenced_before_model_check(self):
        # spec OL-259 §1.2 (exclude) precedes §1.3 (model checks)
        agents = [agent(ID1, "", "", name="excluded-one"),
                  agent(ID2, "gpt-6-astra", "max", name="kept")]
        (managed, skipped), _ = self.run_filter(agents, exclude={ID1})
        self.assertEqual(list(managed), [ID2])
        self.assertEqual(skipped, [])

    def test_omp_tunes_openai_codex_models_only(self):
        # OL-1767: omp agents reach Codex as `openai-codex/<model>`; other
        # vendors' models are out of scope — untouched and unreported
        agents = [agent(i, m, "high", runtime="rt-omp") for i, m in
                  ((ID1, OMP_A63), (ID2, "openai-codex/gpt-9"), (ID3, "gpt-6.3-astra"),
                   (ID4, "kimi-code/k3.1-pro"), (ID4, ""))]
        (managed, skipped), _ = self.run_filter(agents)
        self.assertEqual(list(managed), [ID1])
        self.assertEqual([s[0] for s in skipped], [ID2])   # unknown Codex model: reported
        (managed, skipped), _ = self.run_filter(agents, exclude={ID1})
        self.assertEqual((list(managed), [s[0] for s in skipped]), ([], [ID2]))

    def test_current_effort_empty_or_unknown_is_not_checked(self):
        a_empty = agent(ID1, "gpt-6-astra", "")
        a_odd = agent(ID2, "gpt-6-astra", "weird")
        scores = {e: 100.0 for e in ASTRA_ORDER}
        scores["low"] = None  # low has no usable score this round
        changes, anomalies = et.plan_changes(
            {a_empty["id"]: a_empty, a_odd["id"]: a_odd},
            {"gpt-6-astra": "low"}, {"gpt-6-astra": scores})
        self.assertEqual(anomalies, [])
        # no fetch check for empty/unknown current efforts; both would move to low
        self.assertEqual([c[0] for c in changes], [ID1, ID2])

class TimestampTests(unittest.TestCase):
    def test_offsets_normalized_to_utc(self):
        self.assertEqual(et.parse_ts("2026-11-18T01:00:00+08:00"),
                         et.parse_ts("2026-11-17T17:00:00+00:00"))

    def test_naive_timestamp_is_utc(self):
        self.assertEqual(et.parse_ts("2026-11-18T01:00:00"),
                         et.parse_ts("2026-11-18T01:00:00Z"))

    def test_invalid_timestamps(self):
        for bad in (None, 1760000000, "", "not-a-date"):
            self.assertIsNone(et.parse_ts(bad))


class BatchSelectionTests(unittest.TestCase):
    def test_latest_batch_for_astra_skips_newest_batch_without_model(self):
        # the 2026-11-19 round measured only 6.1/6.2 models; astra keeps 11-17
        batch, completed = latest_batch("gpt-6-astra", load())
        self.assertEqual(batch["id"], "fixture-20261117-astra")
        self.assertEqual(completed, et.parse_ts("2026-11-17T22:21:37.351972+00:00"))

    def test_utc_order_beats_raw_string_order(self):
        # 2026-11-18T01:00:00+08:00 is 11-17T17:00Z, i.e. older than the
        # 11-17T22:21Z batch although its raw string sorts later
        early = fixture_batch("fixture-20261118-early-shanghai")
        self.assertGreater(early["completed_at"], "2026-11-17T22:21:37.351972+00:00")
        batch, _ = latest_batch("gpt-6-astra", load())
        self.assertNotEqual(batch["id"], "fixture-20261118-early-shanghai")

    def test_latest_batch_for_622_models_is_newest(self):
        for model in ("gpt-6.2-sol", "gpt-6.2-astra"):
            batch, _ = latest_batch(model, load())
            self.assertEqual(batch["id"], "fixture-20261118-sol62")

    def test_bad_completed_at_blocks_the_model(self):
        payload = load()
        batch = next(b for b in payload["batches"]
                     if b["id"] == "fixture-20261117-astra")
        batch["completed_at"] = "soon"
        with self.assertRaises(et.TunerError) as ctx:
            latest_batch("gpt-6-astra", payload)
        self.assertIn("completed_at", str(ctx.exception))

    def test_bad_completed_at_for_another_model_does_not_block(self):
        payload = load()
        batch = next(b for b in payload["batches"]
                     if b["id"] == "fixture-20261118-sol62")
        batch["completed_at"] = "soon"   # only 6.2 models live in this batch
        resolved, _ = latest_batch("gpt-6-astra", payload)
        self.assertEqual(resolved["id"], "fixture-20261117-astra")

    def test_latest_batch_bad_score_max_blocks_instead_of_falling_back(self):
        # the older 20261118-early-shanghai batch still has astra points, but a
        # corrupt newest batch must block the model rather than silently using it
        payload = load()
        batch = next(b for b in payload["batches"]
                     if b["id"] == "fixture-20261117-astra")
        batch["score_max"] = 100
        with self.assertRaises(et.TunerError) as ctx:
            latest_batch("gpt-6-astra", payload)
        self.assertIn("score_max", str(ctx.exception))

    def test_latest_batch_bool_score_max_blocks(self):
        payload = load()
        batch = next(b for b in payload["batches"]
                     if b["id"] == "fixture-20261117-astra")
        batch["score_max"] = True
        with self.assertRaises(et.TunerError):
            latest_batch("gpt-6-astra", payload)

    def test_corrupt_points_in_latest_batch_blocks_instead_of_falling_back(self):
        # model_efforts still lists astra: a null points list must block the
        # model, not look like "this batch never tested it" and reuse 11-17
        payload = load()
        batch = next(b for b in payload["batches"]
                     if b["id"] == "fixture-20261117-astra")
        batch["points"] = None
        with self.assertRaises(et.TunerError) as ctx:
            latest_batch("gpt-6-astra", payload)
        self.assertIn("points 结构损坏", str(ctx.exception))

    def test_points_with_bad_elements_block_instead_of_falling_back(self):
        for bad_points in ([None], [{}]):
            payload = load()
            batch = next(b for b in payload["batches"]
                         if b["id"] == "fixture-20261117-astra")
            batch["points"] = bad_points
            with self.assertRaises(et.TunerError) as ctx:
                latest_batch("gpt-6-astra", payload)
            self.assertIn("points 结构损坏", str(ctx.exception))

    def test_older_bad_record_does_not_veto_newer_valid_batch(self):
        # newest-first walk: a clearly older corrupt batch must not block the
        # usable newer batch that actually measured the model
        payload = load()
        old = next(b for b in payload["batches"]
                   if b["id"] == "fixture-20261118-early-shanghai")
        old["completed_at"] = "2025-11-17T17:00:00+00:00"
        old["points"] = None
        batch, _ = latest_batch("gpt-6-astra", payload)
        self.assertEqual(batch["id"], "fixture-20261117-astra")

    def test_no_batch_contains_model(self):
        payload = {"batches": [fixture_batch("fixture-20261118-sol62")]}
        self.assertEqual(latest_batch("gpt-6-astra", payload), (None, None))

    def test_model_only_in_model_efforts_is_not_a_batch(self):
        # a listed model with no measured point must not become "latest"
        b = make_batch([], efforts={"gpt-6-astra": list(ASTRA_ORDER)})
        self.assertEqual(latest_batch("gpt-6-astra", {"batches": [b]}),
                         (None, None))


class SelectionTests(unittest.TestCase):
    def setUp(self):
        self.astra_batch = fixture_batch("fixture-20261117-astra")
        self.astra_scores = model_scores("gpt-6-astra", self.astra_batch)

    def test_astra_picks_xhigh(self):
        target, s_max, common, notes = et.pick_efforts(
            "gpt-6-astra", self.astra_batch, self.astra_scores)
        self.assertEqual(target, "xhigh")
        self.assertAlmostEqual(s_max, 130.72500000000002)
        self.assertEqual(common, ASTRA_ORDER)
        self.assertEqual(notes, [])

    def test_tie_range_10_picks_high(self):
        with patch.object(et, "TIE_RANGE", 10):
            target, _, _, _ = et.pick_efforts(
                "gpt-6-astra", self.astra_batch, self.astra_scores)
        self.assertEqual(target, "high")

    def test_622_models_pick_max(self):
        batch = fixture_batch("fixture-20261118-sol62")
        for model in ("gpt-6.2-sol", "gpt-6.2-astra"):
            target, _, common, _ = et.pick_efforts(
                model, batch, model_scores(model, batch))
            # sol: xhigh 148.9 within 5 of max 149.8 and cheaper -> xhigh
            expected = "xhigh" if model == "gpt-6.2-sol" else "max"
            self.assertEqual(target, expected)
            self.assertEqual(common, ASTRA_ORDER)

    def test_missing_effort_off_table_still_selects(self):
        scores = dict(self.astra_scores)
        scores["xhigh"] = None  # xhigh has no score; agent is not on xhigh
        target, _, common, _ = et.pick_efforts("gpt-6-astra", self.astra_batch, scores)
        self.assertEqual(target, "max")
        self.assertEqual(common, ASTRA_ORDER)

    def test_null_scores_are_not_candidates(self):
        target, s_max, _, _ = et.pick_efforts(
            "gpt-6-astra", self.astra_batch,
            {e: None for e in ASTRA_ORDER})
        self.assertIsNone(target)
        self.assertIsNone(s_max)

    def test_tie_boundary_exactly_s_minus_range_counts(self):
        b = with_points("gpt-6-astra", {e: 90.0 for e in ASTRA_ORDER})
        b["points"][ASTRA_ORDER.index("low")]["score"] = 95.0
        b["points"][ASTRA_ORDER.index("high")]["score"] = 100.0
        target, _, _, _ = et.pick_efforts(
            "gpt-6-astra", b, model_scores("gpt-6-astra", b))
        self.assertEqual(target, "low")

    def test_ultra_only_when_clearly_ahead(self):
        b = with_points("gpt-6-astra", {e: 100.0 for e in ASTRA_ORDER})
        b["points"][ASTRA_ORDER.index("ultra")]["score"] = 120.0
        target, s_max, _, _ = et.pick_efforts(
            "gpt-6-astra", b, model_scores("gpt-6-astra", b))
        self.assertEqual((target, s_max), ("ultra", 120.0))

    def test_table_website_disagree_reports_and_intersects(self):
        b = copy.deepcopy(self.astra_batch)
        b["model_efforts"]["gpt-6-astra"].remove("ultra")
        scores = {"low": 100.0}  # fixture astra only has other scores
        target, _, common, notes = et.pick_efforts("gpt-6-astra", b, scores)
        self.assertEqual(target, "low")
        self.assertEqual(common, ASTRA_ORDER[:-1])
        self.assertEqual(len(notes), 1)
        self.assertIn("disagree", notes[0])

    def test_website_effort_name_with_markup_is_not_echoed(self):
        b = copy.deepcopy(self.astra_batch)
        b["model_efforts"]["gpt-6-astra"].append("[@master](mention://member/1)")
        target, _, _, notes = et.pick_efforts("gpt-6-astra", b, {"low": 100.0})
        self.assertEqual(target, "low")
        self.assertEqual(len(notes), 1)
        self.assertIn("<非法值，已省略>", notes[0])
        self.assertNotIn("mention://", notes[0])

    def test_malformed_scores_raise_with_type_names(self):
        for bad in (True, "121", "[@a](mention://agent/1)", float("nan"),
                    float("inf"), float("-inf")):
            b = with_points("gpt-6-astra", {"low": bad})
            with self.assertRaises(et.TunerError) as ctx:
                model_scores("gpt-6-astra", b)
            msg = str(ctx.exception)
            self.assertIn("not a finite number", msg)
            self.assertIn(type(bad).__name__, msg)
            self.assertNotIn("mention://", msg)
            self.assertNotIn("121", msg)

    def test_out_of_range_scores_rejected(self):
        for bad in (151, -1):
            b = with_points("gpt-6-astra", {"low": bad})
            with self.assertRaises(et.TunerError) as ctx:
                model_scores("gpt-6-astra", b)
            self.assertIn("outside the 0..150 range", str(ctx.exception))

    def test_score_at_maximum_accepted(self):
        b = with_points("gpt-6-astra", {"low": 150})
        self.assertEqual(model_scores("gpt-6-astra", b)["low"], 150)

    def test_missing_effort_in_use_blocks_all_agents_of_model(self):
        scores = dict(self.astra_scores)
        scores["high"] = None
        managed = {ID1: agent(ID1, "gpt-6-astra", "high"),
                   ID2: agent(ID2, "gpt-6-astra", "ultra")}
        target = et.pick_efforts("gpt-6-astra", self.astra_batch, scores)[0]
        changes, anomalies = et.plan_changes(
            managed, {"gpt-6-astra": target}, {"gpt-6-astra": scores})
        self.assertEqual(changes, [])  # one blocked agent freezes the whole model
        # missing-effort note + frozen-agent list, both under one alert reason
        self.assertEqual([reason for reason, _ in anomalies], ["frozen:gpt-6-astra"] * 2)
        self.assertIn("current effort high missing", anomalies[0][1])
        self.assertIn(ID1, anomalies[0][1])
        self.assertIn(ID1, anomalies[1][1])
        self.assertIn(ID2, anomalies[1][1])


class Astra63ScopeTests(unittest.TestCase):
    """gpt-6.3-astra: `persistent` ignored; codex vs the same model via omp (OL-1767)."""

    def setUp(self):
        self.batch = fixture_batch("fixture-20261118-astra63")

    def pick(self, model, batch=None):
        batch = self.batch if batch is None else batch
        return et.pick_efforts(model, batch, model_scores("gpt-6.3-astra", batch))

    def test_persistent_is_never_picked_counted_or_reported(self):
        # the site's persistent 150.0 leads xhigh/ultra 137.4 by 12.6: ignored
        self.assertEqual(self.pick("gpt-6.3-astra")[:3], ("xhigh", 137.4, et.EFFORT_ORDER))
        self.assertEqual(self.pick(OMP_A63)[:3], ("xhigh", 137.4, et.EFFORT_ORDER[:5]))
        self.assertEqual((self.pick("gpt-6.3-astra")[3], self.pick(OMP_A63)[3]), ([], []))
        key = self.batch["compatibility_key"]
        for model in ("gpt-6.3-astra", OMP_A63):   # the 7-day peak skips it as well
            self.assertEqual(degrade_peak(model, load(), key, NOW), (137.4, "2026-11-18"))

    def test_malformed_persistent_point_does_not_block(self):
        b = copy.deepcopy(self.batch)
        b["points"].append(point("gpt-6.3-astra", "persistent", True))   # bool and duplicate
        self.assertEqual(self.pick("gpt-6.3-astra", b)[:2], ("xhigh", 137.4))

    def test_omp_rung_missing_on_site_is_still_a_disagreement(self):
        b = copy.deepcopy(self.batch)
        b["model_efforts"]["gpt-6.3-astra"].remove("max")
        target, _, common, notes = self.pick(OMP_A63, b)
        self.assertEqual((target, common, len(notes)), ("xhigh", et.EFFORT_ORDER[:4], 1))
        self.assertIn("disagree", notes[0])


class DuplicatePointTests(unittest.TestCase):
    def test_duplicate_model_effort_point_raises(self):
        b = with_points("gpt-6-astra", {"low": 100.0})
        b["points"].append(point("gpt-6-astra", "low", 101.0))
        with self.assertRaises(et.TunerError) as ctx:
            model_scores("gpt-6-astra", b)
        self.assertIn("duplicate point", str(ctx.exception))
        self.assertNotIn("100", str(ctx.exception))


class DegradeTests(unittest.TestCase):
    def batches(self, *items):
        # payload wrapper: degrade_peak now walks the raw batches list itself
        return {"batches": [batch for completed, batch in items]}

    def best_batch(self, scores, completed="2026-11-17T00:00:00Z",
                   compat="k", model="gpt-6-astra"):
        batch = with_points(model, scores, compat=compat, completed=completed)
        return completed, batch

    def test_threshold_boundary(self):
        s = {e: 100.0 for e in ASTRA_ORDER}
        old = self.best_batch({e: 110.0 for e in ASTRA_ORDER})
        batches = self.batches(old)
        self.assertIsNotNone(
            degrade_alert("gpt-6-astra", batches, "k", 100.0, NOW))  # exactly -10
        self.assertIsNone(
            degrade_alert("gpt-6-astra", batches, "k", 100.1, NOW))  # above threshold

    def test_same_compatibility_key_only(self):
        # a high score under another judge/rubric key must not mask degradation
        other = self.best_batch({e: 150.0 for e in ASTRA_ORDER},
                                compat="other")
        same = self.best_batch({e: 130.0 for e in ASTRA_ORDER}, compat="k")
        peak, day = degrade_peak("gpt-6-astra", self.batches(other, same), "k", NOW)
        self.assertEqual((peak, day), (130.0, "2026-11-17"))

    def test_missing_compatibility_key_never_alerts(self):
        same = self.best_batch({e: 130.0 for e in ASTRA_ORDER}, compat="")
        self.assertEqual(degrade_peak("gpt-6-astra", self.batches(same), "", NOW),
                         (None, None))

    def test_peak_per_utc_day_across_batches(self):
        first = self.best_batch({e: 100.0 for e in ASTRA_ORDER},
                                completed="2026-11-16T01:00:00Z")
        second = self.best_batch({e: 120.0 for e in ASTRA_ORDER},
                                 completed="2026-11-16T23:00:00Z")
        peak, day = degrade_peak("gpt-6-astra", self.batches(first, second), "k", NOW)
        self.assertEqual((peak, day), (120.0, "2026-11-16"))

    def test_window_is_seven_days(self):
        inside = self.best_batch({e: 140.0 for e in ASTRA_ORDER},
                                 completed="2026-11-13T00:00:00Z")  # today-6
        outside = self.best_batch({e: 150.0 for e in ASTRA_ORDER},
                                  completed="2026-11-12T23:59:59Z")  # today-7
        future = self.best_batch({e: 150.0 for e in ASTRA_ORDER},
                                 completed="2026-11-20T00:00:00Z")
        peak, _ = degrade_peak("gpt-6-astra",
                                  self.batches(inside, outside, future), "k", NOW)
        self.assertEqual(peak, 140.0)

    def test_historical_non_150_batch_excluded_from_peak(self):
        good = self.best_batch({e: 130.0 for e in ASTRA_ORDER})
        bad = self.best_batch({e: 150.0 for e in ASTRA_ORDER})
        bad[1]["score_max"] = 100
        peak, _ = degrade_peak("gpt-6-astra", self.batches(good, bad), "k", NOW)
        self.assertEqual(peak, 130.0)

    def test_historical_bool_score_max_batch_excluded_from_peak(self):
        good = self.best_batch({e: 130.0 for e in ASTRA_ORDER})
        bad = self.best_batch({e: 150.0 for e in ASTRA_ORDER})
        bad[1]["score_max"] = True
        peak, _ = degrade_peak("gpt-6-astra", self.batches(good, bad), "k", NOW)
        self.assertEqual(peak, 130.0)

    def test_compatibility_key_must_be_non_empty_string(self):
        same = self.best_batch({e: 130.0 for e in ASTRA_ORDER})
        for key in (None, 123, ""):
            self.assertEqual(
                degrade_peak("gpt-6-astra", self.batches(same), key, NOW),
                (None, None))

    def test_historical_non_string_key_batch_skipped(self):
        usable = self.best_batch({e: 130.0 for e in ASTRA_ORDER})
        tampered = self.best_batch({e: 150.0 for e in ASTRA_ORDER})
        tampered[1]["compatibility_key"] = 42
        peak, _ = degrade_peak("gpt-6-astra",
                                  self.batches(usable, tampered), "k", NOW)
        self.assertEqual(peak, 130.0)

    def test_out_of_range_history_scores_excluded_from_peak(self):
        good = self.best_batch({e: 130.0 for e in ASTRA_ORDER})
        for bad_score in (151.0, -1.0):
            bad = self.best_batch({e: bad_score for e in ASTRA_ORDER})
            peak, _ = degrade_peak("gpt-6-astra",
                                      self.batches(good, bad), "k", NOW)
            self.assertEqual(peak, 130.0)

    def test_malformed_history_points_are_skipped(self):
        good = with_points("gpt-6-astra", {"low": 90.0, "ultra": 100.0},
                           completed="2026-11-17T00:00:00Z")
        good["points"] += [
            {"model": "gpt-6-astra", "effort": "low", "score": "abc"},
            {"model": "gpt-6-astra", "effort": "medium", "score": True},
            {"model": "gpt-6-astra", "effort": "high", "score": float("nan")},
            "not-a-point"]
        batches = self.batches(("2026-11-17T00:00:00Z", good))
        self.assertEqual(degrade_peak("gpt-6-astra", batches, "k", NOW),
                         (100.0, "2026-11-17"))

    def test_effort_not_common_does_not_count(self):
        b = with_points("gpt-6-astra", {"ultra": 150.0})
        b["model_efforts"]["gpt-6-astra"] = ["low"]
        batches = self.batches(("2026-11-17T00:00:00Z", b))
        self.assertEqual(degrade_peak("gpt-6-astra", batches, "k", NOW),
                         (None, None))


class FetchTests(unittest.TestCase):
    def test_success_first_attempt(self):
        calls = []

        def fake_get(url, timeout=None):
            calls.append((url, timeout))
            return load()

        with patch.object(et.time, "monotonic", side_effect=itertools.count()):
            payload = et.fetch_trends(deadline=1000, http_get=fake_get)
        self.assertEqual(payload["schema"], et.TRENDS_SCHEMA)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], et.TRENDS_URL)

    def test_one_retry_after_failure(self):
        calls = []

        def fake_get(url, timeout=None):
            calls.append(url)
            if len(calls) == 1:
                raise OSError("524")
            return load()

        with patch.object(et.time, "monotonic", side_effect=itertools.count()):
            payload = et.fetch_trends(deadline=100, http_get=fake_get)
        self.assertEqual(len(calls), 2)
        self.assertEqual(payload["schema"], et.TRENDS_SCHEMA)

    def test_both_attempts_fail(self):
        with patch.object(et, "http_get_json", side_effect=OSError("524")), \
             patch.object(et.time, "monotonic", side_effect=itertools.count()):
            with self.assertRaises(et.TunerError) as ctx:
                et.fetch_trends(deadline=100)
        self.assertIn("抓取失败", str(ctx.exception))
        self.assertEqual(ctx.exception.reason, "fetch")

    def test_no_request_when_budget_exhausted(self):
        def fail(url, timeout=None):
            raise AssertionError("no request expected")

        with patch.object(et.time, "monotonic", return_value=1001):
            with self.assertRaises(et.TunerError):
                et.fetch_trends(deadline=1000, http_get=fail)

    def test_timeout_capped_by_deadline(self):
        seen = []

        def fake_get(url, timeout=None):
            seen.append(timeout)
            return load()

        with patch.object(et.time, "monotonic", return_value=1000):
            et.fetch_trends(deadline=1001, http_get=fake_get)
        self.assertEqual(seen, [1])

    def test_wrong_schema_rejected_and_sanitized(self):
        bad = load()
        bad["schema"] = "[@all](mention://all/all)"
        with patch.object(et.time, "monotonic", side_effect=itertools.count()), \
             self.assertRaises(et.TunerError) as ctx:
            et.fetch_trends(deadline=1000,
                            http_get=lambda url, timeout=None: bad)
        self.assertNotIn("mention://", str(ctx.exception))
        self.assertIn("schema", str(ctx.exception))
        self.assertEqual(ctx.exception.reason, "payload:schema")

    def test_wrong_score_max_rejected(self):
        for bad_value in (100, True, "150", None):
            bad = load()
            bad["score_max"] = bad_value
            with patch.object(et.time, "monotonic", side_effect=itertools.count()), \
                 self.assertRaises(et.TunerError):
                et.fetch_trends(deadline=1000,
                                http_get=lambda url, timeout=None, b=bad: b)

    def test_score_max_float_150_accepted(self):
        payload = load()
        payload["score_max"] = 150.0
        with patch.object(et.time, "monotonic", side_effect=itertools.count()):
            self.assertEqual(
                et.fetch_trends(deadline=1000,
                                http_get=lambda url, timeout=None: payload),
                payload)

    def test_batches_must_be_a_list(self):
        for bad_batches in ({}, None, "batches"):
            bad = load()
            bad["batches"] = bad_batches
            with patch.object(et.time, "monotonic", side_effect=itertools.count()), \
                 self.assertRaises(et.TunerError) as ctx:
                et.fetch_trends(deadline=1000,
                                http_get=lambda url, timeout=None, b=bad: b)
            self.assertIn("batches 不是列表", str(ctx.exception))

    def test_batch_elements_must_be_dicts(self):
        bad = load()
        bad["batches"].append("not-a-batch")
        with patch.object(et.time, "monotonic", side_effect=itertools.count()), \
             self.assertRaises(et.TunerError) as ctx:
            et.fetch_trends(deadline=1000,
                            http_get=lambda url, timeout=None, b=bad: b)
        self.assertIn("非对象元素", str(ctx.exception))
        self.assertIn("str", str(ctx.exception))

    def test_non_dict_payload_types(self):
        for bad in ("not-a-dict", []):
            with patch.object(et.time, "monotonic", side_effect=itertools.count()), \
                 self.assertRaises(et.TunerError) as ctx:
                et.fetch_trends(deadline=1000,
                                http_get=lambda url, timeout=None, b=bad: b)
            self.assertIn(type(bad).__name__, str(ctx.exception))


class StatusSectionTests(unittest.TestCase):
    """The `## 最新状态` section: located line by line (OL-1794), editor-safe (OL-1814)."""

    def test_section_spans_heading_to_next_heading(self):
        self.assertEqual(et.status_section(description(ID2)),
                         [et.STATUS_HEADING, "", "> 等待脚本改造合入并完成首次刷新。"])
        # blank lines before the next heading stay outside; no next heading is fine
        self.assertEqual(et.status_section("## 最新状态\n\n> x\n\n\n## 运行机制\n\n- rule"),
                         [et.STATUS_HEADING, "", "> x"])
        self.assertEqual(et.status_section("## 最新状态\n\n> x\n"),
                         [et.STATUS_HEADING, "", "> x"])

    def test_missing_or_duplicated_heading_is_none(self):
        for desc in ("no heading", NO_SECTION, DESC + "\n\n## 最新状态\n\ndup",
                     "## 最新状态（旧）\n"):
            self.assertIsNone(et.status_section(desc), desc)

    def test_marker_round_trip(self):
        lines = et.render_status(NOW, [], [], [], {}, {}, "abc123def4567890")
        self.assertEqual(lines[0], et.STATUS_HEADING)
        self.assertEqual(et.state_fingerprint(lines), "abc123def4567890")
        self.assertIsNone(et.state_fingerprint(et.status_section(description(ID2))))
        # plain splitting plus hex checking: only 16 lowercase hex digits count
        for bad in ("abc123def456789", "abc123def45678901", "ABC123DEF4567890",
                    "abc123def456789g"):
            self.assertIsNone(et.state_fingerprint([et.STATE_PREFIX + bad + et.STATE_SUFFIX]), bad)

    def test_section_survives_the_editor_round_trip(self):
        # OL-1814: the editor emptied the HTML comment marker and escaped the params line
        fp = et.fingerprint(["fetch"])
        lines = et.render_status(NOW, [], [("fetch", "down")], [], {}, {}, fp)
        saved = editor_saves("\n".join(lines)).splitlines()
        self.assertEqual(et.state_fingerprint(saved), fp)
        self.assertEqual(et.substantive(saved), et.substantive(lines))

    def test_substantive_ignores_marker_time_and_blank_lines(self):
        quiet = et.render_status(NOW, [], [], [], {}, {}, "fp-1")
        later = et.render_status(NOW + datetime.timedelta(hours=6), [], [], [], {}, {}, "fp-2")
        self.assertEqual(et.substantive(quiet), et.substantive(later))
        self.assertEqual(et.substantive(quiet), et.substantive(quiet + ["", " "]))
        alerting = et.render_status(NOW, [], [("fetch", "down")], [], {}, {}, "fp-1")
        self.assertNotEqual(et.substantive(quiet), et.substantive(alerting))

    def test_fingerprint_depends_on_the_reason_set_only(self):
        self.assertEqual(et.fingerprint(["b:1", "a:2", "a:2"]), et.fingerprint(["a:2", "b:1"]))
        self.assertNotEqual(et.fingerprint(["a"]), et.fingerprint(["b"]))


class StatusRenderTests(unittest.TestCase):
    def render(self, applied=(), issues=(), alerts=(), model_lines=None, managed=None):
        return "\n".join(et.render_status(NOW, list(applied), list(issues), list(alerts),
                                          model_lines or {}, managed or {}, "fp0"))

    def test_status_shows_summary_scores_peak_and_levels(self):
        managed = {ID1: agent(ID1, "gpt-6-astra", "max", name="A"),
                   ID2: agent(ID2, OMP_A63, "high", name="B", runtime="rt-omp")}
        line = "gpt-6-astra（批次 2026-11-17）：low 96.4 → xhigh；7 天峰值 130.7（2026-11-17）"
        body = self.render(applied=[(ID1, "A", "max", "xhigh")], managed=managed,
                           model_lines={"gpt-6-astra": line})
        self.assertIn(et.STATE_PREFIX + "fp0" + et.STATE_SUFFIX, body)
        self.assertIn(et.REFRESHED_PREFIX + "2026-11-19T03:00:00Z", body)
        self.assertIn("结论：换档 1", body)
        self.assertIn("- %s (A): max → xhigh" % ID1, body)
        self.assertIn("- " + line, body)
        # the effort written this round already is the agent's current level
        self.assertIn("- gpt-6-astra：A（%s）xhigh" % ID1, body)
        self.assertIn("- openai-codex/gpt-6.3-astra：B（%s）high" % ID2, body)
        self.assertIn("params: `tie_range=5 freshness=72h future=24h "
                      "degrade_threshold=10 window=7d`", body)

    def test_anomalies_and_degrade_sections(self):
        body = self.render(issues=[("stale:m", "m is stale")],
                           alerts=[("degrade:m", "degrade: m down 12")])
        self.assertIn("结论：异常 1、整体降智 1", body)
        self.assertIn("**异常**\n- m is stale", body)
        self.assertIn("**整体降智，换档没用，要不要换模型由 Master 决定**\n- degrade: m down 12", body)

    def test_quiet_round(self):
        body = self.render()
        self.assertIn("结论：一切正常，本轮无换档", body)
        for absent in ("**异常**", "**整体降智", "峰值", "（%s）" % ID1):
            self.assertNotIn(absent, body)

    def test_model_line_without_scores_or_peak(self):
        line = et.model_line("gpt-6-astra", None, {"low": None, "high": 90.5},
                             ["low", "high"], "2026-11-17", (None, None))
        self.assertEqual(line, "gpt-6-astra（批次 2026-11-17）：low missing · high 90.5 → 本轮不动；7 天峰值 —")

    def test_alert_lists_anomalies_and_degrade(self):
        body = et.render_alert([("fetch", "抓取失败")], [("degrade:m", "degrade: m down 12")])
        self.assertIn("详见正文「最新状态」", body)
        self.assertIn("**异常**\n- 抓取失败", body)
        self.assertIn("- degrade: m down 12", body)
        self.assertNotIn("**异常**", et.render_alert([], [("degrade:m", "degrade: m down 12")]))


class CliPathTests(unittest.TestCase):
    def run_child(self, env_value):
        env = dict(os.environ)
        if env_value is None:
            env.pop("MULTICA_CLI_PATH", None)
        else:
            env["MULTICA_CLI_PATH"] = env_value
        out = subprocess.run(
            [sys.executable, "-c", "import effort_tuner as e; print(e.MULTICA)"],
            cwd=str(Path(__file__).parent), env=env,
            capture_output=True, text=True, check=True)
        return out.stdout.strip()

    def test_multica_cli_path_env_wins(self):
        self.assertEqual(self.run_child("/opt/fake/multica"), "/opt/fake/multica")

    def test_multica_falls_back_to_path(self):
        self.assertEqual(self.run_child(None), "multica")


# ---- end-to-end round tests with a fake multica and fake HTTP ----


class FakeMultica:
    """Records multica calls; serves runtime/agent/issue data from fixtures."""

    def __init__(self, agents, issue=None, update_fails=(), get_fails=(), readback=None,
                 edit_fails=False, list_fails=False):
        self.agents = agents
        self.issue = issue if issue is not None else {"description": DESC}
        self.update_fails = set(update_fails)
        self.get_fails = set(get_fails)
        self.readback = dict(readback or {})   # agent_id -> value returned by get
        self.edit_fails = edit_fails           # edit-description refuses the write
        self.list_fails = list_fails           # runtime list fails
        self.comments = []
        self.edits = []    # (old, new) description edits that landed
        self.calls = []
        self.applied = {}   # agent_id -> thinking_level after a successful update

    def __call__(self, args):
        self.calls.append(args)
        head = args[0]
        if head == "runtime":
            if self.list_fails:
                raise et.TunerError("multica runtime list failed: 500")
            return [{"id": "rt-codex", "provider": "codex"},
                    {"id": "rt-omp", "provider": "omp"}]
        if head == "agent" and args[1] == "list":
            return self.agents
        if head == "agent" and args[1] == "get":
            if args[2] in self.get_fails:
                raise et.TunerError("multica agent get failed: 500")
            return {"thinking_level": self.readback.get(args[2], self.applied.get(args[2]))}
        if head == "agent" and args[1] == "update":
            if args[2] in self.update_fails:
                raise et.TunerError("multica agent update failed: 403 denied")
            i = args.index("--thinking-level")
            self.applied[args[2]] = args[i + 1]
            return {}
        if head == "issue" and args[1] == "get":
            return self.issue
        if head == "issue" and args[1] == "edit-description":
            if self.edit_fails:
                raise et.TunerError("edit issue description: nothing was written because "
                                    "--old does not match the description exactly once")
            old, new = args[args.index("--old") + 1], args[args.index("--new") + 1]
            if self.issue["description"].count(old) != 1:
                raise AssertionError("--old must match the description exactly once")
            # stored as the collaborative editor saves it (OL-1814)
            self.issue["description"] = self.issue["description"].replace(
                old, editor_saves(new))
            self.edits.append((old, new))
            return {"description_revision": len(self.edits)}
        if head == "issue" and args[1] == "comment":
            i = args.index("--content-file")
            with open(args[i + 1], encoding="utf-8") as fh:
                self.comments.append(fh.read())
            return {}
        raise AssertionError("unexpected call: %r" % (args,))


class FakeHTTP:
    """Callable fake HTTP: serves the trends payload, optionally failing first."""

    def __init__(self, payload=None, failures=0):
        self.payload = load() if payload is None else payload
        self.failures = failures
        self.calls = []

    def __call__(self, url, timeout=None):
        self.calls.append(url)
        if len(self.calls) <= self.failures:
            raise OSError("524")
        return self.payload


class RoundTests(unittest.TestCase):
    MENTION_RE = re.compile(
        r"\[@?(.+?)\]\(mention://(member|agent|squad|issue|all)/([0-9a-fA-F-]+|all)\)")

    def run_round(self, fake_multica, http, dry_run=False, now=NOW):
        old = os.getcwd()
        out = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(out):
            os.chdir(tmp)
            try:
                code = et.run_round("OL-1793", dry_run=dry_run,
                                    multica=fake_multica, http_get=http, now=now)
                leftover = (Path(tmp) / "effort-tuner-comment.md").exists()
            finally:
                os.chdir(old)
        return code, leftover, out.getvalue()

    def run_with_budget(self, fake_multica, http, dry_run=False, now=NOW):
        with patch.object(et, "FETCH_BUDGET_S", 600), \
             patch.object(et.time, "monotonic", side_effect=itertools.count()):
            return self.run_round(fake_multica, http, dry_run=dry_run, now=now)

    def astra_payload(self, mutate):
        payload = load()
        mutate(payload)
        return payload

    def test_baseline_refreshes_the_status_in_place_without_comment(self):
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        http = FakeHTTP()
        code, leftover, _ = self.run_with_budget(m, http)
        self.assertEqual((code, leftover), (0, False))
        updates = [c for c in m.calls if c[:2] == ["agent", "update"]]
        self.assertEqual(updates,
                         [["agent", "update", ID1, "--thinking-level", "xhigh"]])
        # exactly the `## 最新状态` section is replaced, by its own text; the
        # rest of the description, exclude block included, stays as it was
        old, new = m.edits[0]
        self.assertEqual([c for c in m.calls if c[:2] == ["issue", "edit-description"]],
                         [["issue", "edit-description", "OL-1793", "--old", old, "--new", new]])
        self.assertEqual(old, "## 最新状态\n\n> 等待脚本改造合入并完成首次刷新。")
        self.assertTrue(new.startswith(et.STATUS_HEADING + "\n\n" + et.STATE_PREFIX), new)
        self.assertIn("- %s (one): max → xhigh" % ID1, new)
        self.assertIn("- gpt-6-astra（批次 2026-11-17）：low 96.4 · medium 117.9 · high 120.9 · "
                      "xhigh 130.7 · max 130.5 · ultra 130.5 → xhigh；7 天峰值 130.7（2026-11-17）", new)
        self.assertIn("- gpt-6-astra：one（%s）xhigh" % ID1, new)
        after = m.issue["description"]
        self.assertTrue(after.startswith("rules\n\n" + new + "\n\n## 不调档名单\n\n"), after)
        self.assertIn("```effort-tuner-exclude\n%s\n```\n\n## 维护说明\n\n- see README" % ID2, after)
        self.assertEqual(m.comments, [])   # nothing anomalous: nothing to alert
        self.assertEqual(http.calls, [et.TRENDS_URL])  # one static GET

    def test_new_62_agent_is_tuned(self):
        m = FakeMultica([agent(ID1, "gpt-6.2-astra", "low", name="new")])
        code, _, _ = self.run_with_budget(m, FakeHTTP())
        self.assertEqual(code, 0)
        updates = [c for c in m.calls if c[:2] == ["agent", "update"]]
        self.assertEqual(updates,
                         [["agent", "update", ID1, "--thinking-level", "max"]])

    def test_omp_openai_codex_agent_is_tuned_its_own_way(self):
        # OL-1767: one site model, two scopes; ID2 is excluded via DESC
        def ultra_leads(payload):   # a codex-only rung 7.6 ahead: omp must not take it
            batch = next(b for b in payload["batches"] if b["id"] == "fixture-20261118-astra63")
            for p in batch["points"]:
                if p["effort"] == "ultra":
                    p["score"] = 145.0
        m = FakeMultica([agent(ID1, "gpt-6.3-astra", "high", name="codex"),
                         agent(ID2, OMP_A63, "low", runtime="rt-omp", name="excluded"),
                         agent(ID3, OMP_A63, "high", runtime="rt-omp", name="omp"),
                         agent(ID4, "kimi-code/k3.1-pro", "max", runtime="rt-omp", name="kimi")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(ultra_leads)))
        self.assertEqual(code, 0)
        updates = [c for c in m.calls if c[:2] == ["agent", "update"]]
        self.assertEqual([(c[2], c[4]) for c in updates], [(ID1, "ultra"), (ID3, "xhigh")])
        new = m.edits[-1][1]
        codex = next(l for l in new.splitlines() if l.startswith("- gpt-6.3-astra（"))
        omp = next(l for l in new.splitlines() if l.startswith("- openai-codex/gpt-6.3-astra（"))
        self.assertIn("ultra 145.0 → ultra", codex)
        self.assertIn("max 127.5 → xhigh", omp)   # a codex-only rung never reaches omp
        self.assertNotIn("ultra", omp)
        for text in ("persistent", "整体降智", ID2, ID4, "disagree", "skipped"):
            self.assertNotIn(text, new)
        self.assertEqual(m.comments, [])

    def test_dry_run_prints_without_writing_anything(self):
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, leftover, out = self.run_with_budget(m, FakeHTTP(), dry_run=True)
        self.assertEqual((code, leftover), (0, False))
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertFalse(any(c[:2] in (["issue", "edit-description"], ["issue", "comment"])
                             for c in m.calls))
        self.assertIn("dry-run: would set %s (one) thinking_level max → xhigh" % ID1, out)
        self.assertIn("dry-run: would refresh the status section in place", out)
        self.assertIn("- gpt-6-astra：one（%s）xhigh" % ID1, out)
        self.assertIn("no alert (nothing to alert)", out)

    def test_quiet_round_writes_once_then_skips(self):
        m = FakeMultica([agent(ID1, "gpt-6-astra", "xhigh", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP())
        self.assertEqual(code, 0)
        self.assertEqual(len(m.edits), 1)     # the first result lands in the status section
        self.run_with_budget(m, FakeHTTP(), now=NOW + datetime.timedelta(hours=6))
        self.assertEqual(len(m.edits), 1)     # same result six hours later: write skipped
        self.assertEqual(m.comments, [])

    def test_fetch_failure_changes_nothing_and_alerts_once(self):
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        for _ in range(2):
            code, _, _ = self.run_with_budget(m, FakeHTTP(failures=2))
            self.assertEqual(code, 0)
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertEqual(len(m.edits), 1)     # the anomaly itself is in the status section
        self.assertEqual(len(m.comments), 1)  # same reason next round: no second alert
        self.assertIn("抓取失败", m.comments[0])
        self.assertIn("本轮未改任何 agent", m.comments[0])

    def test_network_failure_then_contract_change_alerts_again(self):
        # a network failure and a data contract violation are different
        # reasons; the message text (schema value) is not part of the reason
        def schema(version):
            return self.astra_payload(lambda p: p.update({"schema": version}))
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        self.run_with_budget(m, FakeHTTP(failures=2))
        self.run_with_budget(m, FakeHTTP(schema("v2")))
        self.run_with_budget(m, FakeHTTP(schema("v3")))
        self.assertEqual(len(m.comments), 2)   # fetch, then the contract change
        self.assertIn("抓取失败", m.comments[0])
        self.assertIn("schema", m.comments[1])
        self.assertEqual(len(m.edits), 3)      # the status section follows the text

    def test_alert_fires_again_when_the_reason_changes(self):
        def drop_ultra(p):
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            b["model_efforts"]["gpt-6-astra"].remove("ultra")
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        self.run_with_budget(m, FakeHTTP(failures=2))                      # reason: fetch
        self.run_with_budget(m, FakeHTTP(self.astra_payload(drop_ultra)))  # reason: table:gpt-6-astra
        self.assertEqual(len(m.comments), 2)
        self.assertIn("抓取失败", m.comments[0])
        self.assertIn("disagree", m.comments[1])
        self.assertNotIn("抓取失败", m.comments[1])

    def test_missing_status_section_is_reported_and_not_written(self):
        for desc in (NO_SECTION, DESC + "\n\n## 最新状态\n\nduplicate"):
            m = FakeMultica([agent(ID1, "gpt-6-astra", "xhigh", name="one")],
                            issue={"description": desc})
            code, _, _ = self.run_with_budget(m, FakeHTTP())
            self.assertEqual(code, 0)
            self.assertFalse(any(c[:2] == ["issue", "edit-description"] for c in m.calls))
            self.assertEqual(len(m.comments), 1)
            self.assertIn("最新状态", m.comments[0])

    def test_edit_conflict_keeps_the_round_and_alerts(self):
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")], edit_fails=True)
        code, leftover, _ = self.run_with_budget(m, FakeHTTP())
        self.assertEqual((code, leftover), (0, False))
        # the round's own work stands; only the status write is reported as failed
        self.assertEqual([c[2] for c in m.calls if c[:2] == ["agent", "update"]], [ID1])
        self.assertEqual(len(m.comments), 1)
        self.assertIn("状态区写回失败", m.comments[0])
        self.assertIn("--old does not match", m.comments[0])

    def test_degrade_alerts_once_and_lands_in_the_status(self):
        # a real round with a same-key history peak 20 points above the latest
        # batch: the degrade branch must reach the alert and the status section
        def degraded(p):
            p["batches"] = [
                with_points("gpt-6-astra", {e: 140.0 for e in ASTRA_ORDER},
                            completed="2026-11-17T00:00:00Z"),
                with_points("gpt-6-astra", {e: 120.0 for e in ASTRA_ORDER},
                            completed="2026-11-18T00:00:00Z")]
        m = FakeMultica([agent(ID1, "gpt-6-astra", "low", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(degraded)))
        self.assertEqual(code, 0)
        alert = ("degrade: gpt-6-astra best 120.0 vs 7-day peak 140.0 on 2026-11-17 "
                 "(down 20.0 pts)")
        self.assertEqual(len(m.comments), 1)
        self.assertIn("**整体降智，换档没用，要不要换模型由 Master 决定**\n- " + alert,
                      m.comments[0])
        status = m.edits[0][1]
        self.assertIn("结论：整体降智 1", status)
        self.assertIn("- " + alert, status)
        self.assertIn("7 天峰值 140.0（2026-11-17）", status)
        # still degraded six hours later: no second alert, no second write
        later = NOW + datetime.timedelta(hours=6)
        self.run_with_budget(m, FakeHTTP(self.astra_payload(degraded)), now=later)
        self.assertEqual((len(m.comments), len(m.edits)), (1, 1))

    def test_agent_list_failure_is_recorded_and_alerted(self):
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")], list_fails=True)
        http = FakeHTTP()
        code, _, _ = self.run_with_budget(m, http)
        self.assertEqual(code, 0)
        self.assertEqual(http.calls, [])      # nothing fetched, nothing changed
        self.assertEqual(len(m.edits), 1)     # the anomaly still reaches the status section
        self.assertIn("runtime list failed", m.comments[0])
        self.assertIn("本轮未改任何 agent", m.comments[0])

    def test_schema_mismatch_changes_nothing_and_reports(self):
        payload = self.astra_payload(lambda p: p.update({"schema": "v2"}))
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(payload))
        self.assertEqual(code, 0)
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertIn("schema", m.comments[0])

    def test_stale_batch_blocks_model_and_reports(self):
        def stale(p):
            for b in p["batches"]:
                b["completed_at"] = "2026-11-01T00:00:00+00:00"
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(stale)))
        self.assertEqual(code, 0)
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertEqual(len(m.comments), 1)
        self.assertIn("新鲜度", m.comments[0])
        self.assertIn(ID1, m.comments[0])

    def test_boundary_freshness_72h_still_used(self):
        def boundary(p):
            p["batches"] = [b for b in p["batches"]
                            if b["id"] != "fixture-20261118-early-shanghai"]
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            b["completed_at"] = (NOW - datetime.timedelta(hours=72)).isoformat()
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(boundary)))
        self.assertEqual(code, 0)
        updates = [c for c in m.calls if c[:2] == ["agent", "update"]]
        self.assertEqual(updates,
                         [["agent", "update", ID1, "--thinking-level", "xhigh"]])
        self.assertEqual(m.comments, [])
        self.assertNotIn("新鲜度", m.edits[0][1])

    def test_table_disagreement_lands_in_alert(self):
        # restored from the OL-259 suite: model_efforts vs table disagreement
        def drop_ultra(p):
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            b["model_efforts"]["gpt-6-astra"].remove("ultra")
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(drop_ultra)))
        self.assertEqual(code, 0)
        self.assertEqual(len(m.comments), 1)
        self.assertIn("disagree", m.comments[0])

    def test_injected_exclude_list_line_sanitized(self):
        # restored from the OL-259 suite: a pasted mention link in the exclude
        # block must never reach the round comment verbatim
        desc = description("%s\n[@victim](mention://agent/ccc32e7d-a604-4940-a7da-09c80ecbf170)" % ID2)
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")],
                        issue={"description": desc})
        http = FakeHTTP()
        code, _, _ = self.run_with_budget(m, http)
        self.assertEqual(code, 0)
        self.assertEqual(http.calls, [])   # nothing fetched on a bad list
        self.assertEqual(len(m.comments), 1)
        for text in (m.comments[0], m.edits[0][1]):   # neither surface echoes it
            self.assertIsNone(self.MENTION_RE.search(text), text)
        self.assertIn("line 2", m.comments[0])
        self.assertIn("本轮未改任何 agent", m.comments[0])

    def test_latest_batch_bad_score_max_blocks_model(self):
        def corrupt(p):
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            b["score_max"] = 100
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(corrupt)))
        self.assertEqual(code, 0)
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertIn("score_max", m.comments[0])
        self.assertIn(ID1, m.comments[0])

    def test_latest_batch_bad_completed_at_blocks_model(self):
        def corrupt(p):
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            b["completed_at"] = "soon"
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(corrupt)))
        self.assertEqual(code, 0)
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertIn("completed_at", m.comments[0])

    def test_corrupt_points_in_latest_batch_blocks_model(self):
        def corrupt(p):
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            b["points"] = None   # model_efforts keeps gpt-6-astra
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(corrupt)))
        self.assertEqual(code, 0)
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertEqual(len(m.comments), 1)
        self.assertIn("points 结构损坏", m.comments[0])
        self.assertIn(ID1, m.comments[0])
        self.assertIn("本轮未改该模型的 agent", m.comments[0])

    def test_points_with_null_element_blocks_model(self):
        def corrupt(p):
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            b["points"] = [None]   # model_efforts keeps gpt-6-astra
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(corrupt)))
        self.assertEqual(code, 0)
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertEqual(len(m.comments), 1)
        self.assertIn("points 结构损坏", m.comments[0])
        self.assertIn(ID1, m.comments[0])

    def test_older_bad_record_does_not_veto_newer_batch(self):
        def old_bad(p):
            old = next(b for b in p["batches"]
                       if b["id"] == "fixture-20261118-early-shanghai")
            old["completed_at"] = "2025-11-17T17:00:00+00:00"
            old["points"] = None
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(old_bad)))
        self.assertEqual(code, 0)
        updates = [c for c in m.calls if c[:2] == ["agent", "update"]]
        self.assertEqual(updates,
                         [["agent", "update", ID1, "--thinking-level", "xhigh"]])
        self.assertEqual(m.comments, [])
        self.assertIn("max → xhigh", m.edits[0][1])
        self.assertNotIn("结构损坏", m.edits[0][1])

    def test_score_above_maximum_blocks_model(self):
        def corrupt(p):
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            for pt in b["points"]:
                if pt["model"] == "gpt-6-astra" and pt["effort"] == "low":
                    pt["score"] = 151.0   # would otherwise win and pick low
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(corrupt)))
        self.assertEqual(code, 0)
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertEqual(len(m.comments), 1)
        self.assertIn("outside the 0..150 range", m.comments[0])
        self.assertIn(ID1, m.comments[0])

    def test_future_batch_blocks_model(self):
        def future(p):
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            b["completed_at"] = (NOW + datetime.timedelta(days=30)).isoformat()
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(future)))
        self.assertEqual(code, 0)
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertEqual(len(m.comments), 1)
        self.assertIn("晚于当前时间", m.comments[0])
        self.assertIn(ID1, m.comments[0])

    def test_boundary_future_24h_still_used(self):
        def boundary(p):
            p["batches"] = [b for b in p["batches"]
                            if b["id"] != "fixture-20261118-early-shanghai"]
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            b["completed_at"] = (NOW + datetime.timedelta(hours=24)).isoformat()
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(boundary)))
        self.assertEqual(code, 0)
        updates = [c for c in m.calls if c[:2] == ["agent", "update"]]
        self.assertEqual(updates,
                         [["agent", "update", ID1, "--thinking-level", "xhigh"]])
        self.assertEqual(m.comments, [])
        self.assertNotIn("晚于当前时间", m.edits[0][1])

    def test_current_effort_missing_blocks_model(self):
        def remove_xhigh(p):
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            b["points"] = [pt for pt in b["points"]
                           if not (pt["model"] == "gpt-6-astra"
                                   and pt["effort"] == "xhigh")]
        m = FakeMultica([agent(ID1, "gpt-6-astra", "xhigh", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(remove_xhigh)))
        self.assertEqual(code, 0)
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertIn("current effort xhigh missing", m.comments[0])
        self.assertIn("本轮未改该模型的 agent", m.comments[0])

    def test_no_batch_contains_model_reports_agents(self):
        payload = {"schema": et.TRENDS_SCHEMA, "score_max": 150,
                   "batches": [fixture_batch("fixture-20261118-sol62")]}
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(payload))
        self.assertEqual(code, 0)
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertIn("没有包含该模型的有效批次", m.comments[0])
        self.assertIn(ID1, m.comments[0])

    def test_invalid_exclude_list_changes_nothing_and_reports(self):
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max")],
                        issue={"description": "## 最新状态\n\n> placeholder\n\nno block at all"})
        http = FakeHTTP()
        code, _, _ = self.run_with_budget(m, http)
        self.assertEqual(code, 0)
        self.assertEqual(http.calls, [])
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertEqual(len(m.comments), 1)
        self.assertIn("本轮未改任何 agent", m.comments[0])

    def test_excluded_agent_not_written_and_not_reported(self):
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one"),
                         agent(ID2, "gpt-6-astra", "low", name="excluded")])
        code, _, _ = self.run_with_budget(m, FakeHTTP())
        self.assertFalse(any(ID2 in c for c in m.calls if c[:2] == ["agent", "update"]))
        self.assertNotIn(ID2, m.edits[0][1])

    def test_skipped_agent_lands_in_comment(self):
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one"),
                         agent(ID3, "", "", name="empty-model")])
        code, _, _ = self.run_with_budget(m, FakeHTTP())
        self.assertIn("skipped", m.comments[0])
        self.assertIn("model is empty", m.comments[0])
        self.assertIn(ID3, m.comments[0])

    def test_write_error_continues_and_reports(self):
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one"),
                         agent(ID3, "gpt-6-astra", "medium", name="two")],
                        update_fails={ID3})
        code, _, _ = self.run_with_budget(m, FakeHTTP())
        self.assertEqual(code, 0)
        updates = [c for c in m.calls if c[:2] == ["agent", "update"]]
        self.assertEqual(len(updates), 2)          # both agents attempted
        self.assertIn("- %s (one): max → xhigh" % ID1, m.edits[0][1])   # applied one listed
        self.assertIn("失败", m.comments[0])
        self.assertIn(ID3, m.comments[0])
        self.assertNotIn(ID1, m.comments[0])       # only the failure is an anomaly

    def test_readback_mismatch_continues_and_reports(self):
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")],
                        readback={ID1: "max"})  # did not stick
        code, _, _ = self.run_with_budget(m, FakeHTTP())
        self.assertEqual(code, 0)
        self.assertIn("回读为 max", m.comments[0])

    def test_readback_get_failure_says_cannot_confirm(self):
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")],
                        get_fails={ID1})
        self.run_with_budget(m, FakeHTTP())
        self.assertIn("无法确认是否生效", m.comments[0])

    def test_injected_score_string_sanitized(self):
        def poison(p):
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            for pt in b["points"]:
                if pt["model"] == "gpt-6-astra" and pt["effort"] == "low":
                    pt["score"] = "[@victim](mention://agent/deadbeef)"
        m = FakeMultica([agent(ID1, "gpt-6-astra", "max", name="one")])
        self.run_with_budget(m, FakeHTTP(self.astra_payload(poison)))
        self.assertEqual(len(m.comments), 1)
        self.assertIsNone(self.MENTION_RE.search(m.comments[0]), m.comments[0])
        self.assertIn("not a finite number", m.comments[0])
        self.assertIn("str", m.comments[0])

    def test_no_target_for_model_alerts_nothing(self):
        def null_scores(p):
            b = next(b for b in p["batches"]
                     if b["id"] == "fixture-20261117-astra")
            for pt in b["points"]:
                pt["score"] = None
        m = FakeMultica([agent(ID1, "gpt-6-astra", "", name="one")])
        code, _, _ = self.run_with_budget(m, FakeHTTP(self.astra_payload(null_scores)))
        self.assertEqual(code, 0)
        self.assertEqual(m.comments, [])
        self.assertFalse(any(c[:2] == ["agent", "update"] for c in m.calls))
        self.assertIn("→ 本轮不动；7 天峰值 —", m.edits[0][1])


class MainTests(unittest.TestCase):
    def test_main_returns_1_on_tuner_error(self):
        with patch.object(et, "run_round", side_effect=et.TunerError("boom")):
            code = et.main(["--tracking-issue", "OL-1793"])
        self.assertEqual(code, 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
