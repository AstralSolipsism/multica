#!/usr/bin/env python3
"""Standalone ShanHai electrical evidence query and deterministic SVG renderer."""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import html
import io
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import textwrap

DEFAULT_ALARM = "极2汇流母线直流电压(UDL_BUS)测量装置 SF6压力低0.3MPa告警 出现"
REPOS = {
    "dc": ("DC-knowledge", "DC_KNOWLEDGE_ROOT", "ghcx_decoded/mcp_server/data.py"),
    "drawing": ("Drawing_Recognition", "DRAWING_RECOGNITION_ROOT", "schematic_logic/pure_logic/board_index.json"),
    "project": ("ProjectDC", "PROJECT_DC_ROOT", "engine/comtrade_reader.py"),
}
ENGINES = {
    "alarm-trace": "DC-KNOWLEDGE",
    "circuit-logic": "DRAWING-KB",
    "drawing-logic": "DRAWING-KB",
    "breaker-diag": "PROJECT-DC",
}
DIRECT = {
    "resolve-station-entity",
    "trace-end-to-end-chain",
    "inspect-ghcx-logic-and-vterm",
    "get-schematic-circuit-logic",
    "query-equipment-protection-matrix",
    "query-cabinet-wiring-and-scd",
}
for _action in DIRECT:
    ENGINES[_action] = "DC-KNOWLEDGE"
RECORDS = {
    "n5021": {"cfg": "tests/fixtures/wav/n5021/n5021.cfg", "rec_id": "10958#", "bay": "500kV第二串N5021", "i": (9, 10, 11), "u": (1, 2, 3), "ct": 2500.0, "win": 80.0},
    "puer581": {"cfg": "tests/fixtures/wav/puer581/puer581.cfg", "rec_id": "=10FX62+S3 ACF3交流故障录波", "bay": "", "i": (13, 14, 15), "u": (1, 2, 3), "ct": None, "win": 80.0},
    "mawo283": {"cfg": "tests/fixtures/wav/mawo283/mawo283.cfg", "rec_id": "2#继电小室5#交流故障录波屏", "bay": "", "i": (47, 48, 49), "u": (1, 2, 3), "ct": None, "win": 160.0},
    "hechi": {"cfg": "tests/fixtures/wav/hechi/ZH5X51_RCD_2318_20260621_213653_508_F.CFG", "rec_id": "51小室录波装置(11768)", "bay": "500kV河柳甲线5023", "i": (45, 46, 47), "u": (1, 2, 3), "ct": None, "win": 80.0},
}


def normalize(value):
    """Convert NumPy/engine values to strict, deterministic JSON values."""
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("non-finite number in engine evidence")
        return value
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, dict):
        return {str(key): normalize(item) for key, item in value.items()}
    if hasattr(value, "tolist"):
        return normalize(value.tolist())
    if hasattr(value, "item"):
        return normalize(value.item())
    if isinstance(value, (list, tuple)):
        return [normalize(item) for item in value]
    raise TypeError(f"unsupported engine value: {type(value).__name__}")


def _root_candidates(kind, cache):
    repo, _, _ = REPOS[kind]
    seen = set()
    starts = [Path.cwd(), *Path.cwd().parents, Path(__file__).resolve(), *Path(__file__).resolve().parents]
    for start in starts:
        base = start if start.is_dir() else start.parent
        candidates = [base / repo, base / ".scratch-ol1610" / repo, cache / repo]
        try:
            candidates.extend(path / repo for path in sorted(base.glob(".scratch-*")) if path.is_dir())
        except OSError:
            pass
        for candidate in candidates:
            key = str(candidate)
            if key not in seen:
                seen.add(key)
                yield candidate


def _valid_root(kind, path):
    marker = REPOS[kind][2]
    return path.is_dir() and (path / marker).is_file()


def _checkout(kind, cache):
    repo = REPOS[kind][0]
    cache.mkdir(parents=True, exist_ok=True)
    destination = cache / repo
    url = f"https://github.com/AstralSolipsism/{repo}"
    cli = os.environ.get("MULTICA_CLI_PATH", "").strip()
    errors = []
    if cli:
        try:
            proc = subprocess.run([cli, "repo", "checkout", url], cwd=cache, capture_output=True, text=True)
            if proc.stdout:
                sys.stderr.write(proc.stdout)
            if proc.stderr:
                sys.stderr.write(proc.stderr)
            lines = proc.stdout.splitlines()
            returned = lines[0].strip() if lines else ""
            checkout = Path(returned).expanduser() if returned else destination
            if not checkout.is_absolute():
                checkout = cache / checkout
            if proc.returncode == 0 and _valid_root(kind, checkout):
                return checkout.resolve()
            errors.append(f"multica repo checkout exited {proc.returncode} without a valid returned checkout")
        except OSError as exc:
            errors.append(str(exc))
    if not _valid_root(kind, destination):
        try:
            proc = subprocess.run(["gh", "repo", "clone", f"AstralSolipsism/{repo}", str(destination), "--", "--depth", "1"], capture_output=True, text=True)
            if proc.stdout:
                sys.stderr.write(proc.stdout)
            if proc.stderr:
                sys.stderr.write(proc.stderr)
            if proc.returncode:
                errors.append(f"gh repo clone exited {proc.returncode}")
        except OSError as exc:
            errors.append(str(exc))
    if not _valid_root(kind, destination):
        detail = "; ".join(errors) or "MULTICA_CLI_PATH was not set"
        raise RuntimeError(f"cannot locate {repo}; set {REPOS[kind][1]} or --{kind}-root ({detail})")
    return destination.resolve()


def resolve_root(kind, explicit=None, cache_dir=None, checkout=True):
    repo, env_name, _ = REPOS[kind]
    chosen = explicit or os.environ.get(env_name)
    cache = Path(cache_dir or os.environ.get("SHANHAI_CACHE_DIR", Path.cwd() / ".shanhai-cache")).expanduser()
    if chosen:
        path = Path(chosen).expanduser().resolve()
        if not _valid_root(kind, path):
            raise RuntimeError(f"{path} is not a valid {repo} checkout (missing {REPOS[kind][2]})")
        return path
    for candidate in _root_candidates(kind, cache):
        if _valid_root(kind, candidate):
            return candidate.resolve()
    if checkout:
        return _checkout(kind, cache)
    raise RuntimeError(f"cannot locate {repo}; set {env_name}")


class _CapturedStdout(io.StringIO):
    def reconfigure(self, *args, **kwargs):
        # Some engines configure their stdout encoding before emitting diagnostics.
        return None


def _captured(call):
    stream = _CapturedStdout()
    try:
        with contextlib.redirect_stdout(stream):
            return call()
    finally:
        if stream.getvalue():
            sys.stderr.write(stream.getvalue())


@contextlib.contextmanager
def _station(dc_root, drawing_root):
    sys.path.insert(0, str(dc_root))
    try:
        from ghcx_decoded.mcp_server.data import Station
        station = Station(str(dc_root), str(drawing_root))
        try:
            yield station
        finally:
            station.close()
    finally:
        sys.path.pop(0)


def _station_action(action, args):
    dc = resolve_root("dc", args.dc_root, args.cache_dir)
    drawing = dc / "drawing_contracts"
    query = args.query or (args.sheet if action == "get-schematic-circuit-logic" else "")

    def call():
        with _station(dc, drawing) as station:
            if action == "resolve-station-entity":
                return station.resolve_station_entity(query, args.limit, args.offset)
            if action == "trace-end-to-end-chain":
                return station.trace_end_to_end_chain(query=query, limit=3, offset=0, section="summary")
            if action == "inspect-ghcx-logic-and-vterm":
                return station.inspect_ghcx_logic_and_vterm(query=query, section="blocks", depth=1, limit=5, offset=0)
            if action == "get-schematic-circuit-logic":
                return station.get_schematic_circuit_logic(query, filter=args.filter, section=args.section, limit=args.limit, offset=args.offset)
            if action == "query-equipment-protection-matrix":
                return station.query_equipment_protection_matrix(query, limit=args.limit, offset=args.offset)
            if action == "query-cabinet-wiring-and-scd":
                return station.query_cabinet_wiring_and_scd(query=query, table=args.table, limit=args.limit, offset=args.offset)
            raise ValueError(f"unsupported Station action: {action}")

    return _captured(call)


def _alarm_scd_lookup(dc, drawing, result):
    query = str(result.get("event") or "").strip()
    if not query:
        return {"query": "", "table": "scd", "total": 0, "returned": 0, "rows": []}
    with _station(dc, drawing) as station:
        matches = station.query_cabinet_wiring_and_scd(query=query, table="scd", limit=3, offset=0)
    return {"query": query, "table": "scd", "total": matches.get("total", 0), "returned": matches.get("returned", 0), "rows": matches.get("rows", [])}


def _alarm(args):
    dc = resolve_root("dc", args.dc_root, args.cache_dir)
    drawing = resolve_root("drawing", args.drawing_root, args.cache_dir)

    def call():
        sys.path.insert(0, str(dc))
        try:
            from ghcx_decoded.tools.alarm_tracer import trace_one
            result = trace_one(args.host, args.query or args.text, depth=args.depth, verbose=False, data_root=str(dc), drawing_root=str(drawing), record_review=False)
            if result.get("ok"):
                result["scd_search"] = _alarm_scd_lookup(dc, drawing, result)
            return result
        finally:
            sys.path.pop(0)

    return _captured(call)


def _pure_logic(drawing, sheet):
    path = drawing / "schematic_logic" / "pure_logic" / f"{sheet}_pure_logic.json"
    if path.is_file():
        with path.open(encoding="utf-8") as stream:
            return json.load(stream)
    index_path = drawing / "schematic_logic" / "pure_logic" / "board_index.json"
    if index_path.is_file():
        with index_path.open(encoding="utf-8") as stream:
            index = json.load(stream)
        return index.get("sheets", {}).get(sheet, {})
    return {}


def _table_result(station, args):
    query = args.query or args.filter
    if not (args.query and args.filter):
        return station.query_cabinet_wiring_and_scd(query=query, table=args.table, limit=args.limit, offset=args.offset)

    rows = []
    offset = 0
    while True:
        result = station.query_cabinet_wiring_and_scd(query=args.query, table=args.table, limit=50, offset=offset)
        rows.extend(result.get("rows", []))
        offset = result.get("next_offset")
        if offset is None:
            break

    needle = args.filter.casefold()
    rows = [row for row in rows if needle in json.dumps(row.get("record", row), ensure_ascii=False, sort_keys=True).casefold()]
    total = len(rows)
    selected = rows[args.offset:args.offset + args.limit]
    next_offset = args.offset + len(selected) if args.offset + len(selected) < total else None
    result.update(total=total, limit=args.limit, offset=args.offset, returned=len(selected), next_offset=next_offset, rows=selected, truncated=next_offset is not None)
    return result


def _circuit(args):
    dc = resolve_root("dc", args.dc_root, args.cache_dir)
    external_drawing = args.drawing_root or os.environ.get("DRAWING_RECOGNITION_ROOT")
    drawing = resolve_root("drawing", external_drawing, args.cache_dir) if external_drawing else dc / "drawing_contracts"

    def call():
        with _station(dc, drawing) as station:
            if args.table != "all":
                return _table_result(station, args)
            result = station.get_schematic_circuit_logic(args.query or args.sheet, filter=args.filter, section=args.section, limit=args.limit, offset=args.offset)
            result_rows = result.get("rows", [])
            sheet_sources = {}

            def source_for(sheet_id):
                if sheet_id not in sheet_sources:
                    sheet_sources[sheet_id] = (_pure_logic(drawing, sheet_id) if external_drawing else {}) or station.sheets.get(sheet_id, {})
                return sheet_sources[sheet_id]

            first_row = next(iter(result_rows), {})
            first_sheet_id = first_row.get("sheet_id") or args.query or args.sheet
            sheet = source_for(first_sheet_id)
            if sheet.get("drawing_metadata"):
                result["drawing_metadata"] = sheet["drawing_metadata"]
            for row in result_rows:
                sheet_id = row.get("sheet_id")
                index = row.get("index")
                kind = row.get("kind") or args.section
                records = source_for(sheet_id).get(kind)
                if isinstance(records, list) and isinstance(index, int) and 0 <= index < len(records):
                    row["record"] = records[index]
                    row["record_complete"] = True
            return result

    result = _captured(call)
    if args.table != "all":
        result["query"] = args.query or args.filter
    return result


def _drawing(args):
    if args.input:
        path = Path(args.input).expanduser().resolve()
        with path.open(encoding="utf-8") as stream:
            source = json.load(stream)
        if "sheets" in source:
            if args.sheet not in source["sheets"]:
                raise ValueError(f"sheet {args.sheet!r} is absent from {path}")
            source = source["sheets"][args.sheet]
        evidence_file = str(path)
    else:
        drawing = resolve_root("drawing", args.drawing_root, args.cache_dir)
        path = drawing / "schematic_logic" / "pure_logic" / "board_index.json"
        with path.open(encoding="utf-8") as stream:
            index = json.load(stream)
        if args.sheet not in index.get("sheets", {}):
            raise ValueError(f"sheet {args.sheet!r} is absent from {path}")
        source = index["sheets"][args.sheet]
        evidence_file = "schematic_logic/pure_logic/board_index.json"
    section = args.section
    records = source.get(section, [])
    if not isinstance(records, list):
        raise ValueError(f"section {section!r} is not a list")
    indexed_records = list(enumerate(records))
    if args.filter:
        needle = args.filter.casefold()
        indexed_records = [(index, row) for index, row in indexed_records if needle in json.dumps(row, ensure_ascii=False, sort_keys=True).casefold()]
    total = len(indexed_records)
    selected = indexed_records[args.offset:args.offset + args.limit]
    rows = [{"sheet_id": source.get("drawing_metadata", {}).get("sheet_id", args.sheet), "kind": section, "index": original_index, "record": row, "evidence": {"file": evidence_file, "section": section, "index": original_index}} for original_index, row in selected]
    return {
        "schema_version": source.get("schema_version", "1.0"),
        "drawing_metadata": source.get("drawing_metadata", {}),
        "total": total,
        "limit": args.limit,
        "offset": args.offset,
        "returned": len(rows),
        "next_offset": args.offset + len(rows) if args.offset + len(rows) < total else None,
        "rows": rows,
        "query": args.sheet,
        "truncated": args.offset + len(rows) < total,
    }


def _channels(value, fallback):
    if not value:
        return fallback
    channels = tuple(int(part.strip()) for part in value.split(","))
    if len(channels) != 3:
        raise ValueError("channel options must contain exactly A,B,C channel numbers")
    return channels


def _envelope(t, values, buckets=450):
    count = len(values)
    if not count:
        return {"t_us": [], "current": []}
    buckets = min(buckets, max(1, count // 2))
    times, currents = [], []
    for bucket in range(buckets):
        lo = bucket * count // buckets
        hi = max(lo + 1, (bucket + 1) * count // buckets)
        lo_i = min(range(lo, hi), key=lambda i: values[i])
        hi_i = max(range(lo, hi), key=lambda i: values[i])
        for index in sorted({lo_i, hi_i}):
            times.append(t[index])
            currents.append(values[index])
    return {"t_us": times, "current": currents}


def _bay_channel_groups(cfg, kind):
    from digital_gate import bay_key
    from sequence_analyzer import _bay_channels
    groups = []
    bays = sorted({bay_key(analog["id"]) for analog in cfg["analogs"] if bay_key(analog["id"])})
    for bay in bays:
        channels = _bay_channels(cfg, bay, kind)
        groups.append((bay, tuple(channels.get(phase) for phase in "ABC")))
    return groups


def _registered_mapping(args, cfg):
    record = args.record or "n5021"
    spec = RECORDS[record]
    return {
        "record": record,
        "bay": args.bay or spec.get("bay") or cfg.get("station") or cfg.get("rec_id") or Path(cfg["path"]).stem,
        "i_channels": _channels(args.i_channels, spec.get("i")),
        "u_channels": _channels(args.u_channels, spec.get("u")),
        "ratio": args.ct_ratio if args.ct_ratio is not None else spec.get("ct"),
        "win_ms": args.win_ms if args.win_ms is not None else spec.get("win", 80.0),
        "mapping_source": "registered",
    }


def _complete_groups(groups):
    return [(name, channels) for name, channels in groups if all(channel is not None for channel in channels)]


def _external_bay(args, current_groups, voltage_groups):
    bay = args.bay
    candidates = sorted({name for name, _ in [*current_groups, *voltage_groups]})
    if bay and candidates and bay not in candidates:
        from digital_gate import bay_key
        canonical = bay_key(bay)
        if canonical in candidates:
            return canonical
        raise RuntimeError(f"bay {bay!r} does not match CFG bay_key values; candidates: {' | '.join(candidates)}")
    if bay:
        return bay
    return None


def _select_unit_channels(explicit, bay, groups):
    if explicit:
        return explicit
    complete = _complete_groups(groups)
    if bay:
        selected = dict(complete).get(bay)
        if selected:
            return selected
    return complete[0][1] if len(complete) == 1 else None


def _mapping_error(cfg, current_groups, voltage_groups):
    current = [f"I:{name}={channels}" for name, channels in current_groups]
    voltage = [f"U:{name}={channels}" for name, channels in voltage_groups]
    evidence = " | ".join(current + voltage) or "no complete A/B/C group"
    raise RuntimeError(f"cannot resolve a unique A/B/C mapping from {cfg.get('path', 'selected CFG')}; pass --bay or explicit channels; candidates: {evidence}")


def _bay_from_current(cfg, i_channels):
    if not i_channels:
        return None
    from digital_gate import bay_key
    analog = next((item for item in cfg["analogs"] if item["an"] == i_channels[0]), None)
    return bay_key(analog["id"]) if analog else None


def _external_channels(args, cfg_path, cfg):
    current_groups = _bay_channel_groups(cfg, "A")
    voltage_groups = _bay_channel_groups(cfg, "V")
    validated_bay = _external_bay(args, current_groups, voltage_groups)
    i_channels = _select_unit_channels(_channels(args.i_channels, None), validated_bay, current_groups)
    u_channels = _select_unit_channels(_channels(args.u_channels, None), validated_bay, voltage_groups)
    bay = validated_bay or _bay_from_current(cfg, i_channels) or cfg.get("station") or cfg.get("rec_id") or cfg_path.stem
    known_channels = {analog["an"] for analog in cfg["analogs"]}
    unknown = [channel for channel in (*i_channels, *u_channels) if channel not in known_channels] if i_channels and u_channels else []
    if unknown:
        raise RuntimeError(f"channels {unknown} are absent from {cfg.get('path', 'selected CFG')}; available analog channels: {sorted(known_channels)}")
    if not i_channels or not u_channels or any(channel is None for channel in (*i_channels, *u_channels)):
        _mapping_error(cfg, current_groups, voltage_groups)
    return bay, i_channels, u_channels


def _mapping_ratios(args, cfg_path, cfg, i_channels, ratio):
    if ratio is not None:
        return dict.fromkeys("ABC", ratio)
    ratios = {}
    for phase, channel in zip("ABC", i_channels):
        analog = next((item for item in cfg["analogs"] if item["an"] == channel), None)
        if analog is None:
            raise RuntimeError(f"current channel {channel} is absent from {cfg_path.name}; pass --i-channels matching this file")
        primary, secondary = float(analog["primary"]), float(analog["secondary"])
        value = primary / secondary if secondary > 0 else 0.0
        if not math.isfinite(value) or value <= 0:
            raise RuntimeError(f"cannot derive a positive CT ratio for phase {phase} from {cfg_path.name}; pass --ct-ratio")
        ratios[phase] = value
    return ratios


def _resolve_breaker_mapping(args, cfg_path, cfg):
    if args.cfg:
        record, mapping_source = cfg_path.stem, "cfg"
        bay, i_channels, u_channels = _external_channels(args, cfg_path, cfg)
        ratio, win_ms = args.ct_ratio, args.win_ms if args.win_ms is not None else 80.0
    else:
        registered = _registered_mapping(args, cfg)
        record, bay = registered["record"], registered["bay"]
        i_channels, u_channels = registered["i_channels"], registered["u_channels"]
        ratio, win_ms = registered["ratio"], registered["win_ms"]
        mapping_source = registered["mapping_source"]
    return {
        "record": record,
        "bay": bay,
        "i_channels": i_channels,
        "u_channels": u_channels,
        "ratios": _mapping_ratios(args, cfg_path, cfg, i_channels, ratio),
        "win_ms": win_ms,
        "mapping_source": mapping_source,
    }


RECORDING_TIME_KEYS = {"off_ms", "global_off_ms", "t_ms", "t0_ms", "t1_ms", "onset_ms", "peak_ms"}


def _recording_times(value, offset_ms):
    if offset_ms == 0:
        return value
    if isinstance(value, dict):
        return {key: item + offset_ms if key in RECORDING_TIME_KEYS and isinstance(item, (int, float)) else _recording_times(item, offset_ms) for key, item in value.items()}
    if isinstance(value, list):
        return [_recording_times(item, offset_ms) for item in value]
    return value


def _breaker(args):
    root = resolve_root("project", args.project_root, args.cache_dir)
    if args.cfg and args.record:
        raise ValueError("--record and --cfg are mutually exclusive; use the file's own identity or explicit manual mapping options")
    if args.cfg:
        cfg_path = Path(args.cfg).expanduser().resolve()
        record = None
    else:
        record = args.record or "n5021"
        cfg_path = (root / RECORDS[record]["cfg"]).resolve()
    if not cfg_path.is_file():
        raise RuntimeError(f"COMTRADE cfg not found: {cfg_path}")

    def call():
        sys.path.insert(0, str(root / "engine"))
        try:
            try:
                from comtrade_reader import load_analog, load_cfg
                from process_reconstruct import reconstruct
                from restrike_detector import analyze_record
                from sequence_analyzer import analyze_sequence
            except ImportError as exc:
                raise RuntimeError("ProjectDC dependencies missing; use its Python environment with NumPy, PyWavelets, SciPy and matplotlib installed") from exc
            cfg = load_cfg(str(cfg_path))
            mapping = _resolve_breaker_mapping(args, cfg_path, cfg)
            resolved_record = mapping["record"]
            bay = mapping["bay"]
            i_channels = mapping["i_channels"]
            u_channels = mapping["u_channels"]
            ratios = mapping["ratios"]
            win_ms = mapping["win_ms"]
            mapping_source = mapping["mapping_source"]
            loaded = load_analog(cfg, channels=[*i_channels, *u_channels], seg=args.seg)
            if not loaded:
                raise RuntimeError(f"COMTRADE segment {args.seg} has no samples")
            i3 = dict(zip("ABC", (loaded["data"][channel] for channel in i_channels)))
            u3 = dict(zip("ABC", (loaded["data"][channel] for channel in u_channels)))
            t = loaded["t"]
            segment_start_ms = float(t[0]) / 1000 if len(t) else 0.0
            det = _recording_times(analyze_record(i3, u3, fs=loaded["rate"], win_ms=win_ms), segment_start_ms)
            process = reconstruct(cfg, bay)
            sequence = analyze_sequence(cfg, bay, ich=dict(zip("ABC", i_channels)), uch=dict(zip("ABC", u_channels)), ratios=ratios)
            data = loaded["data"]
            stride = max(1, len(t) // 1200)
            restrikes = []
            for phase in "ABC":
                for evidence in det.get("phases", {}).get(phase, {}).get("evidence", []):
                    amp = evidence.get("amp")
                    restrikes.append({**evidence, "phase": phase, "ct_ratio": ratios[phase], "primary_amp_A": amp * ratios[phase] if amp is not None else None})
            return {
                "record": resolved_record,
                "cfg": str(cfg_path),
                "station": cfg.get("station", ""),
                "rec_id": cfg.get("rec_id", ""),
                "mapping_source": mapping_source,
                "bay": bay,
                "det": det,
                "process": process,
                "process_scope": "whole_record",
                "sequence": sequence,
                "restrike_summary": restrikes,
                "i_channels": dict(zip("ABC", i_channels)),
                "u_channels": dict(zip("ABC", u_channels)),
                "ct_ratios": ratios,
                "time_origin": "recording",
                "seg": args.seg,
                "segment_start_ms": segment_start_ms,
                "segment_start_us": t[0] if len(t) else None,
                "segment_end_us": t[-1] if len(t) else None,
                "rate": loaded["rate"],
                "sample_count": len(t),
                "t_us": t[::stride],
                "channels": {str(channel): data[channel][::stride] for channel in [*i_channels, *u_channels]},
                "waveforms": {phase: _envelope(t, data[channel]) for phase, channel in zip("ABC", i_channels)},
            }
        finally:
            sys.path.pop(0)

    return _captured(call)


def _unique(values):
    return sorted({str(value) for value in values if value not in (None, "")})


def _esc(value):
    return html.escape(str(value if value is not None else "pending"), quote=True)


def _text(x, y, value, size=14, cls="label", anchor="start"):
    return f'<text x="{x}" y="{y}" font-size="{size}" class="{cls}" text-anchor="{anchor}">{_esc(value)}</text>'


def _wrapped(x, y, value, width=95, size=13, cls="label", max_lines=3):
    value = str(value or "pending")
    lines = textwrap.wrap(value, width=width, break_on_hyphens=False, break_long_words=False)[:max_lines]
    return "".join(_text(x, y + i * (size + 5), line, size, cls) for i, line in enumerate(lines))


def _source_text(value, detail=None):
    full = "出处溯源  /  " + (detail or value)
    text = "出处溯源  /  " + value
    size = 11
    if len(text) > 125:
        text = text[:58] + " … " + text[-52:]
        size = 10
    return (f'<g><desc>{_esc(full)}</desc><rect x="8" y="198" width="1184" height="18" fill="#F6F9FE" opacity=".94"/>'
            + _text(18, 212, text, size, "source") + "</g>")


def _node(x, y, w, h, label, detail, accent="blue"):
    points = f"{x+8},{y} {x+w},{y} {x+w},{y+h-8} {x+w-8},{y+h} {x},{y+h} {x},{y+8}"
    width = max(12, int((w - 20) / 12))
    return (f'<g class="node {accent}"><polygon points="{points}"/>'
            + _text(x + 10, y + 20, label, 12, "node-title")
            + _wrapped(x + 10, y + 40, detail, width, 11, "node-detail", 4) + "</g>")


def _arrow(x1, y1, x2, y2, cls="flow"):
    return f'<path d="M{x1} {y1}L{x2} {y2}" class="{cls}"/><path d="M{x2-7} {y2-4}L{x2} {y2}L{x2-7} {y2+4}" class="{cls}"/>'


def _document(action, data, body, source, aria, source_detail=None):
    payload = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    uid = "sh" + hashlib.sha256((action + payload).encode("utf-8")).hexdigest()[:12]
    defs = (f'<defs><linearGradient id="{uid}-surface" x1="0" y1="0" x2="1" y2="1">'
            '<stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#EAF3F8"/></linearGradient>'
            f'<pattern id="{uid}-hatch" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(35)">'
            '<rect width="10" height="10" fill="#DCE8EF"/><path d="M0 0V10" stroke="#A8BECC" stroke-width="3"/></pattern>'
            f'<filter id="{uid}-shadow" x="-10%" y="-20%" width="120%" height="140%">'
            '<feDropShadow dx="0" dy="2" stdDeviation="2" flood-color="#071C3C" flood-opacity=".14"/></filter></defs>')
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 220" preserveAspectRatio="xMidYMid meet" role="img" aria-label="{_esc(aria)}">'
           + defs + f'<rect width="1200" height="194" fill="url(#{uid}-surface)"/>'
           + body + f'<path d="M0 194H1200V220H0Z" fill="url(#{uid}-hatch)"/>'
           + _source_text(source, source_detail) + "</svg>")
    return ('<div class="shanhai-electrical"><style>'
            'html,body{margin:0;padding:0}'
            '.shanhai-electrical{background:#F6F9FE;color:#0F2D6B;font-family:Arial,"Microsoft YaHei",sans-serif;padding:0;}'
            '.shanhai-electrical svg{display:block;width:100%;height:auto;max-height:220px}'
            '.shanhai-electrical .title{fill:#0F2D6B;font-weight:700}.shanhai-electrical .label{fill:#14284F}'
            '.shanhai-electrical .muted{fill:#5A6E92}.shanhai-electrical .source{fill:#0F2D6B;font-weight:700}.shanhai-electrical .inverse{fill:#FFFFFF;font-weight:700}'
            '.shanhai-electrical .node{filter:drop-shadow(0 2px 2px rgba(15,45,107,.14))}'
            '.shanhai-electrical .node polygon{fill:#FFFFFF;stroke:#9DB6D6;stroke-width:1.3}'
            '.shanhai-electrical .node.blue polygon{stroke:#2368F0}.shanhai-electrical .node.amber polygon{stroke:#E08600}'
            '.shanhai-electrical .node.blue .node-title{fill:#14449E}'
            '.shanhai-electrical .node-title{fill:#0F2D6B;font-weight:700}.shanhai-electrical .node-detail{fill:#14284F}'
            '.shanhai-electrical .flow{fill:none;stroke:#1BA3E8;stroke-width:2}.shanhai-electrical .inactive{fill:none;stroke:#9DB6D6;stroke-width:1.5}'
            '.shanhai-electrical .danger{fill:none;stroke:#D64545;stroke-width:1.5}.shanhai-electrical .alarm-line{fill:none;stroke:#E08600;stroke-width:1.5}'
            '.shanhai-electrical .wave{fill:none;stroke:#0C8896;stroke-width:1.5}.shanhai-electrical .frame{fill:none;stroke:#5CD0FF;stroke-width:1}'
            '</style>' + svg + '</div>')


def _alarm_terminals(chain):
    terminals = chain.get("hardware_terminals") or []
    if isinstance(terminals, dict):
        return [item for value in terminals.values() for item in (value if isinstance(value, list) else [value])]
    return terminals


def _alarm_terminal_evidence(terminal, chain):
    values = [terminal.get(key) for key in ("sheet_id", "board_tag", "board_pin", "cabinet_tag", "local_terminal", "loop_no", "external_cable_id")]
    values += [f"core {terminal['core_no']}" if terminal.get("core_no") is not None else None,
               f"→ {terminal['remote_terminal']}" if terminal.get("remote_terminal") else None,
               terminal.get("match_type") or chain.get("drawing_status")]
    fields = [" · ".join(str(value) for value in values if value not in (None, ""))]
    for common in terminal.get("common_supply_terminal") or []:
        fields.append(f"公共 {common.get('local_terminal', '待核')}/{common.get('loop_no', '待核')}" + (f" → {common['remote_terminal']}" if common.get("remote_terminal") else ""))
    return fields


def _alarm_chain_evidence(chain):
    fields = [chain.get("signal") or "信号待核"]
    logic = _unique(edge.get("type") for edge in chain.get("logic_edges", []))
    if logic:
        fields.append(" / ".join(logic))
    physical = chain.get("physical") or {}
    if physical:
        fields.append(f"{physical.get('cabinet_abbr', '板位待核')} 开入 {physical.get('input_no', chain.get('bit', '待核'))}")
    for terminal in _alarm_terminals(chain):
        fields.extend(_alarm_terminal_evidence(terminal, chain))
    return " | ".join(str(field) for field in fields if field)


def _alarm_threshold(chain):
    for edge in chain.get("logic_edges", []):
        label = str(edge.get("type", ""))
        if label.upper() == "OR" or "threshold" in label.lower():
            return label
    return "待核"


def _alarm_scd_node(data, chain):
    search = data.get("scd_search") or chain.get("scd_search")
    if search:
        total = search.get("total", 0)
        detail = f"{total} 候选 · 精确映射待核"
        return ("SCD scd", detail)
    scd = chain.get("scd") or data.get("scd") or {}
    dataset = scd.get("dataset") or chain.get("dataset") or data.get("dataset")
    table = scd.get("table") or chain.get("virtual_terminal_table") or data.get("virtual_terminal_table")
    if not (dataset or table):
        return None
    return ("SCD dataset/table", f"{dataset or 'dataset 待核'} · {table or 'virtual_terminal_table 待核'}")


def _alarm_drawing_nodes(chain):
    terminals = _alarm_terminals(chain)
    terminal = terminals[0] if terminals else {}
    drawing = f"{terminal.get('sheet_id', '待核')} · {terminal.get('board_tag', '板卡待核')}:{terminal.get('board_pin', '针脚待核')} · {terminal.get('local_terminal', '端子待核')}"
    if chain and not terminals:
        drawing = f"{chain.get('drawing_status', 'PENDING')} · hardware_terminals 为空"
    landing = f"{terminal.get('external_cable_id', '电缆待核')} / {terminal.get('core_no', '线芯待核')} → {terminal.get('remote_terminal') or chain.get('destination') or '现场落点待核'}"
    return [("图纸 sheet", drawing), ("现场 / 落点", landing)]


def _alarm_nodes(data, chain, hit):
    pages = _unique([hit.get("page"), *(edge.get("child", {}).get("page") for edge in chain.get("logic_edges", []) if edge.get("type") in {"Enable", "Unpack32"})])
    page_names = [page.rsplit("/", 1)[-1] for page in pages]
    signal = hit.get("signal") or chain.get("signal") or "待核"
    nodes = [("GHCX host", f"{data.get('host') or '待核'} · {signal} · {' · '.join(page_names) or '.ghcx 待核'}")]
    scd_node = _alarm_scd_node(data, chain)
    if scd_node:
        nodes.append(scd_node)
    physical = chain.get("physical") or {}
    logic = _unique(edge.get("type") for edge in chain.get("logic_edges", []) if edge.get("type") in {"Enable", "Unpack32"})
    if physical or logic:
        detail = f"{physical.get('cabinet_abbr', '板位待核')} 开入 {physical.get('input_no', chain.get('bit', '待核'))} · OR/threshold: {_alarm_threshold(chain)} · {' / '.join(logic) or '逻辑待核'}"
        nodes.append(("DC-KNOWLEDGE · 五步链路", detail))
    nodes.extend(_alarm_drawing_nodes(chain))
    return nodes[:5]


def _alarm_page_names(chains, hits):
    pages = _unique([
        *(item.get("page") for item in hits),
        *(edge.get("child", {}).get("page") for item in chains for edge in item.get("logic_edges", [])),
    ])
    return [page.rsplit("/", 1)[-1] for page in pages]


def _alarm_source(chains, hits, chain):
    page_names = _alarm_page_names(chains, hits)
    terminals = _alarm_terminals(chain)
    sheet = terminals[0].get("sheet_id", "待核") if terminals else "待核"
    return f"DC-knowledge · {' / '.join(page_names) or 'GHCX 待核'} · 图纸 {sheet} · {len(chains)} 链"


def _alarm_source_detail(chains, hits, chain):
    chain_evidence = [_alarm_chain_evidence(item) for item in chains]
    page_names = _alarm_page_names(chains, hits)
    return f"DC-knowledge · {' · '.join(page_names) or '待核'} · OR/threshold: {_alarm_threshold(chain)} · {' | '.join(chain_evidence) or '待核'}"


def render_alarm(data):
    chains = data.get("branches") or data.get("chains") or []
    chain = chains[0] if chains else {}
    hits = data.get("event_hits") or []
    hit = next((item for item in hits if item.get("signal") == chain.get("signal")), hits[0] if hits else {})
    nodes = _alarm_nodes(data, chain, hit)
    parts = [_text(20, 28, "告警证据链 · v3.1", 18, "title"),
             _text(1180, 27, f"{len(chains)} 链 / {len(hits)} 命中 · 缺证待核", 11, "muted", "end")]
    gap, width = 18, (1160 - 18 * (len(nodes) - 1)) / len(nodes)
    for index, (label, detail) in enumerate(nodes):
        x = 20 + index * (width + gap)
        parts.append(_node(x, 62, width, 104, f"{index + 1:02d}  {label}", detail, "blue" if index == 0 else ""))
        if index + 1 < len(nodes):
            parts.append(_arrow(x + width + 2, 114, x + width + gap - 2, 114))
    parts += [_text(20, 49, "[ SER命中 ] → [ 逻辑/SCD ] → [ 图纸端子 ] → [ 现场落点 ]", 11, "muted"),
              _text(20, 181, f"分段括注：{data.get('alarm') or hit.get('status') or '告警文本待核'}", 11, "label")]
    source = _alarm_source(chains, hits, chain)
    source_detail = _alarm_source_detail(chains, hits, chain)
    return _document("alarm-trace", data, "".join(parts), source, "告警GHCX到物理端子静态证据链", source_detail)


def _circuit_edge_label(edge):
    source, target, via = (str(edge.get(key, "待核")) for key in ("from", "to", "via"))
    upper = via.upper()
    kind = "NC" if "_NC_" in upper else "NO" if "_NO_" in upper else "COIL" if "_COIL" in upper else ""
    if not kind:
        return via
    pins = f"{source.split(':', 1)[-1]}-{target.split(':', 1)[-1]}"
    return f"{source.split(':', 1)[0]}({pins}{'' if kind == 'COIL' else f' {kind}'})"


def _circuit_edge(x1, x2, y, edge, active):
    via = str(edge.get("via", "待核"))
    kind = "NC" if "_NC_" in via.upper() else "NO" if "_NO_" in via.upper() else "COIL" if "_COIL" in via.upper() else ""
    cls = "flow" if active else "inactive"
    middle = (x1 + x2) / 2
    serial = via.upper().endswith("_SER")
    label = "AND" if serial else _circuit_edge_label(edge)
    parts = [f'<path d="M{x1:.1f} {y:.1f}H{x2:.1f}" class="{cls}"/>']
    if kind:
        parts += [f'<rect x="{middle-48:.1f}" y="{y-14:.1f}" width="96" height="28" style="fill:#FFFFFF" stroke="#1BA3E8" class="{cls}"/>',
                  _text(middle, y + 3, label, 10, "label", "middle")]
    else:
        parts.append(_text(middle, y - 5, label, 10, "node-title" if serial else "muted", "middle"))
    return "".join(parts)


def _edge_paths(nodes, edges, starts, goals):
    adjacency = {node: [] for node in nodes}
    for edge in edges:
        adjacency.setdefault(edge.get("from"), []).append(edge)
    paths = []
    seen_paths = set()

    def walk(node, visited, path):
        if node in goals and path:
            key = tuple(id(edge) for edge in path)
            if key not in seen_paths:
                seen_paths.add(key)
                paths.append(path)
            return
        for edge in adjacency.get(node, []):
            target = edge.get("to")
            if target in visited:
                continue
            yield from walk(target, {*visited, target}, [*path, edge])

    for start in starts:
        list(walk(start, {start}, []))
    return paths


def _circuit_targets(selected, edges, sinks):
    coil_edges = [edge for edge in edges if "_COIL" in str(edge.get("via", "")).upper()]
    plc = selected.get("plc_port")
    targets = {coil_edges[0].get("from")} if coil_edges else {plc} if plc else set(sinks)
    return targets, plc


def _remaining_circuit_edges(edges, branch_paths, return_paths):
    used = {id(edge) for path in [*branch_paths, *return_paths] for edge in path}
    return [edge for edge in edges if id(edge) not in used]


def _circuit_path_data(selected):
    nodes = selected.get("nodes") or []
    edges = selected.get("edges") or []
    outgoing = {edge.get("from") for edge in edges}
    incoming = {edge.get("to") for edge in edges}
    roots = [node for node in nodes if node not in incoming]
    sinks = [node for node in nodes if node not in outgoing]
    targets, _ = _circuit_targets(selected, edges, sinks)
    branch_paths = _edge_paths(nodes, edges, roots, targets)
    return_paths = _edge_paths(nodes, edges, targets, set(sinks)) if targets != set(sinks) else []
    remaining = _remaining_circuit_edges(edges, branch_paths, return_paths)
    return branch_paths, return_paths, remaining, next(iter(targets)) if len(targets) == 1 else ""


def _bus_label(nodes, suffix):
    return next((str(node).split(":", 1)[1] for node in nodes if str(node).startswith("BUS:") and str(node).endswith(suffix)), "待核")


def _plate_row(row):
    record = row.get("record", {})
    source = record.get("source") or row.get("reference") or {}
    cabinets = record.get("cabinets") or []
    cabinet = cabinets[0].get("name", cabinets[0].get("design_id", "屏柜待核")) if cabinets else record.get("cabinet_tag", "屏柜待核")
    values = " · ".join(str(value) for value in record.get("values") or [])
    return source, cabinet, values or json.dumps(record, ensure_ascii=False, sort_keys=True)


def _render_plates(data, rows):
    parts = [_text(20, 28, "压板 / 空开台账 · v3.1", 18, "title"),
             _text(1180, 27, f"breaker_plates · {data.get('returned', 0)}/{data.get('total', 0)} 条", 11, "muted", "end")]
    if not rows:
        parts.append(_node(20, 58, 1160, 104, "压板证据 · 待核", f"查询 {data.get('query', '')} 未命中记录；不补写压板或空开。", "amber"))
    for index, row in enumerate(rows[:3]):
        source, cabinet, values = _plate_row(row)
        y = 57 + index * 41
        parts += [f'<path d="M20 {y}H1180V{y+34}H20Z" fill="#FFFFFF" stroke="#8CA5B6"/>',
                  _text(30, y + 21, f"{source.get('table_id', row.get('table', '待核'))} / row {source.get('row', '待核')}", 11, "node-title"),
                  _text(220, y + 21, cabinet, 11, "muted"), _text(520, y + 21, values, 11, "label")]
    if len(rows) > 3:
        parts.append(_text(1180, 181, f"其余 {len(rows) - 3} 条见查询结果", 11, "muted", "end"))
    return _document("circuit-logic", data, "".join(parts), f"DC-knowledge · breaker_plates · {data.get('query') or '待核'}", "屏柜压板空开静态台账")


def _circuit_pending(data, detail):
    body = _text(20, 28, "二次回路 · 拓扑待核", 18, "title") + _node(20, 58, 1160, 104, "PENDING / 不猜测接线", detail, "amber")
    return _document("circuit-logic", data, body, f"图纸 {data.get('query') or '待核'}", "电气回路拓扑待核")


def _circuit_outputs(paths):
    return [str(path[-1].get("to") or "出口待核") for path in paths]


def _circuit_buses(nodes, top, bottom, shared):
    if not shared or not any(str(node).startswith("BUS:") for node in nodes):
        return []
    return [_text(38, 68, _bus_label(nodes, "+"), 11, "node-title", "middle"), _text(1155, 68, _bus_label(nodes, "-"), 11, "node-title", "middle"),
            f'<path d="M48 {top-18}V{bottom+12}" class="flow"/><path d="M1150 {top-18}V{bottom+12}" class="flow"/>']


def _circuit_header(data, selected, metadata, path_count):
    return [_text(20, 28, metadata.get("title", "二次回路"), 18, "title"),
            _text(1180, 27, f"{selected.get('id', '待核')} · {path_count} 支路", 11, "muted", "end"),
            _text(20, 49, f"{data.get('query') or metadata.get('sheet_id') or '待核'} · {metadata.get('drawing_no', '图号待核')} · {metadata.get('cabinet_tag', '屏柜待核')}", 11, "muted")]


def _circuit_common_output(selected, outputs, join_node, top, bottom, shared, show_or, with_return_bus):
    if not shared:
        return []
    plc = selected.get("plc_port")
    join = join_node or outputs[0]
    output = f"{plc} → {join}" if plc and join and plc != join else plc or join or selected.get("action_result") or "出口待核"
    parts = []
    if show_or:
        parts += [f'<rect x="858" y="{top-18}" width="58" height="{bottom-top+36}" fill="#E4F6F8" stroke="#1BA3E8"/>',
                  _text(887, (top + bottom) / 2, "OR", 14, "node-title", "middle"),
                  _arrow(916, (top + bottom) / 2, 924, (top + bottom) / 2)]
        x, width, wrap_width = 928, 174, 18
    else:
        x, width, wrap_width = 858, 244, 30
    parts += [f'<rect x="{x}" y="{top-18}" width="{width}" height="{bottom-top+36}" fill="#0F2D6B"/>',
              _wrapped(x + 12, top + 2, output, wrap_width, 11, "inverse", 3)]
    if with_return_bus:
        parts.append(_arrow(1102, (top + bottom) / 2, 1148, (top + bottom) / 2))
    return parts


def _circuit_return_note(return_paths, remaining):
    if not (return_paths or remaining):
        return []
    returns = " → ".join(_circuit_edge_label(edge) for edge in return_paths[0]) if return_paths else "待核"
    extra = f" · 其余返回 {len(return_paths) - 1}" if len(return_paths) > 1 else ""
    return [_text(20, 184, f"返回：{returns}{extra} · 其他实边 {len(remaining)}", 10, "muted")]


def _circuit_branches(paths, top, bottom, shared, outputs):
    step_y = (bottom - top) / max(1, len(paths) - 1)
    main_index = max(range(len(paths)), key=lambda index: len(paths[index]))
    parts = []
    for index, path in enumerate(paths):
        y = top + index * step_y
        cls = "flow" if index == main_index else "inactive"
        parts += [f'<path d="M48 {y}H63" class="{cls}"/>',
                  f'<rect x="63" y="{y-11:.1f}" width="22" height="22" fill="#0F2D6B"/>',
                  _text(74, y + 4, index + 1, 11, "inverse", "middle"),
                  f'<path d="M85 {y}H100" class="{cls}"/>']
        for edge_index, edge in enumerate(path):
            x1, x2 = 100 + edge_index * 730 / len(path), 100 + (edge_index + 1) * 730 / len(path)
            parts.append(_circuit_edge(x1, x2, y, edge, index == main_index))
        if shared:
            parts.append(_arrow(830, y, 854, y))
        else:
            parts += [_arrow(830, y, 900, y),
                      f'<rect x="912" y="{y-16:.1f}" width="190" height="32" fill="#0F2D6B"/>',
                      _wrapped(922, y - 4, outputs[index], 24, 10, "inverse", 2)]
    return parts


def _render_circuit_graph(data, selected, metadata):
    branch_paths, return_paths, remaining, join_node = _circuit_path_data(selected)
    if not branch_paths:
        return _circuit_pending(data, f"{selected.get('id', '记录待核')} · nodes/edges 无法形成出口路径")
    nodes = selected.get("nodes") or []
    outputs = _circuit_outputs(branch_paths)
    shared = len(set(outputs)) == 1
    show_or = shared and len(branch_paths) > 1
    with_return_bus = any(str(node).startswith("BUS:") for node in nodes)
    top, bottom = 78, 163
    parts = _circuit_header(data, selected, metadata, len(branch_paths))
    parts += _circuit_buses(nodes, top, bottom, shared)
    parts += _circuit_branches(branch_paths, top, bottom, shared, outputs)
    parts += _circuit_common_output(selected, outputs, join_node, top, bottom, shared, show_or, with_return_bus)
    parts += _circuit_return_note(return_paths, remaining)
    source = f"{data.get('query') or metadata.get('sheet_id') or '待核'} · {metadata.get('drawing_no') or '图号待核'} · {selected.get('id') or '待核'}"
    return _document("circuit-logic", data, "".join(parts), source, "真实nodes与edges驱动的二次回路")


def _circuit_record_pending(data, row):
    selected = row.get("record", {})
    omitted = row.get("detail_omitted", [])
    incomplete = any(str(item.get("path", "")).startswith(("/record/nodes", "/record/edges")) for item in omitted)
    if incomplete and not row.get("record_complete"):
        return _circuit_pending(data, "nodes/edges 被截断，未找到完整 pure_logic 记录")
    if selected.get("edges"):
        return None
    detail = selected.get("logic_expression") or selected.get("trigger_condition") or " · ".join(str(value) for value in selected.get("values") or []) or "待核"
    return _circuit_pending(data, f"{selected.get('id', '记录待核')} · {detail}")


def render_circuit(data):
    rows = data.get("rows") or []
    if any(row.get("table") == "breaker_plates" or row.get("record", {}).get("kind") == "breaker_plate" for row in rows):
        return _render_plates(data, rows)
    if not rows:
        return _circuit_pending(data, "当前查询没有返回回路记录")
    pending = _circuit_record_pending(data, rows[0])
    if pending:
        return pending
    return _render_circuit_graph(data, rows[0].get("record", {}), data.get("drawing_metadata") or {})


def _polyline(points):
    return " ".join(f"{x:.2f},{y:.2f}" for x, y in points)


def _breaker_display_window(data, phases, restrikes, waveforms):
    times = [value.get("off_ms") for value in phases.values() if value.get("off_ms") is not None]
    pulse_times = [event.get("t_ms") for event in restrikes if event.get("t_ms") is not None]
    waveform_times = [float(t) / 1000 for wave in waveforms.values() for t in wave.get("t_us", [])]
    seg_min = data.get("segment_start_us")
    seg_max = data.get("segment_end_us")
    seg_min = float(seg_min) / 1000 if seg_min is not None else min(waveform_times or [0])
    seg_max = float(seg_max) / 1000 if seg_max is not None else max(waveform_times or [seg_min + 1])
    markers = [*times, *pulse_times]
    if markers:
        raw_min = max(seg_min, min(markers) - 70)
        raw_max = min(seg_max, max(markers) * 1.45)
    else:
        raw_min, raw_max = seg_min, seg_max
    x_min, x_max = max(seg_min, raw_min), min(seg_max, raw_max)
    return x_min, x_max if x_max > x_min else x_min + 1


def _render_breaker_lane(phase, info, wave, x_min, x_max, y0, restrikes):
    raw_t, raw_i = wave.get("t_us", []), wave.get("current", [])
    amplitude = max([abs(float(value)) for value in raw_i] + [0.001])
    points = []
    for time, current in zip(raw_t, raw_i):
        ms = float(time) / 1000
        if x_min <= ms <= x_max:
            points.append((205 + (ms - x_min) / (x_max - x_min) * 710, y0 - float(current) / amplitude * 12))
    off = info.get("off_ms")
    parts = [_text(24, y0 + 4, f"{phase} 相", 13, "node-title"), _text(68, y0 + 4, info.get("verdict", "待核"), 10, "muted"),
             f'<path d="M205 {y0}H915" class="frame" opacity=".35"/>']
    if points:
        parts.append(f'<polyline points="{_polyline(points)}" class="wave"/>')
    if off is not None:
        parts.append(_text(930, y0 + 4, f"off {off:.1f}ms", 11, "label"))
    for event in [item for item in restrikes if item.get("phase") == phase and item.get("t_ms") is not None]:
        x = 205 + (event["t_ms"] - x_min) / (x_max - x_min) * 710
        primary = event.get("primary_amp_A")
        detail = f"{event['t_ms']:.1f}ms / {primary:.0f}A" if primary is not None else f"{event['t_ms']:.1f}ms"
        parts += [f'<path d="M{x:.2f} {y0-15}V{y0+15}" class="danger"/>', _text(min(x + 4, 820), y0 - 16, detail, 9, "label")]
    return parts


def _breaker_restrikes(data, phases):
    restrikes = data.get("restrike_summary")
    if restrikes is not None:
        return restrikes
    restrikes = []
    ratios = (data.get("sequence", {}).get("per_action", [{}])[0].get("analysis", {}).get("wear", {}).get("phases", {}))
    for phase, info in phases.items():
        ratio = ratios.get(phase, {}).get("ratio")
        for evidence in info.get("evidence", []):
            amp = evidence.get("amp")
            primary = amp * ratio if amp is not None and ratio is not None else None
            restrikes.append({**evidence, "phase": phase, "primary_amp_A": primary, "ct_ratio": ratio})
    return restrikes


def _breaker_waveforms(data):
    waveforms = data.get("waveforms")
    if waveforms:
        return waveforms
    waveforms = {}
    channels = data.get("channels") or {}
    current_channels = (data.get("i_channels") or {})
    for phase in "ABC":
        channel = current_channels.get(phase)
        if channel is not None and str(channel) in channels:
            waveforms[phase] = _envelope(data.get("t_us", []), channels[str(channel)])
    return waveforms


def _breaker_header(data, det, process):
    return [_text(20, 28, f"断路器诊断 · {data.get('record') or data.get('bay') or 'COMTRADE'}", 18, "title"),
            _text(1180, 27, f"{process.get('verdict', '待核')} · {det.get('overall', '待核')}", 11, "node-title", "end"),
            _text(20, 48, f"{data.get('bay', '间隔待核')} · 实际录波包络（二次A） · 采样段 {data.get('seg', 0)}", 11, "muted")]


def _breaker_summary(data, det, process, times, restrikes):
    parts = []
    if len(times) >= 2:
        parts.append(_text(1180, 181, f"同期性差 {max(times)-min(times):.1f}ms", 11, "label", "end"))
    pulse = next((event.get("pulse_width_ms") for event in restrikes if event.get("pulse_width_ms") is not None), "待核")
    parts.append(_text(20, 181, f"全记录：{process.get('timeline_text', '待核')} · 全局熄弧 {det.get('global_off_ms', '待核')}ms · 重击穿脉宽 {pulse}ms", 11, "label"))
    return parts


def render_breaker(data):
    det, phases = data.get("det") or {}, (data.get("det") or {}).get("phases") or {}
    process = data.get("process") or {}
    restrikes = _breaker_restrikes(data, phases)
    waveforms = _breaker_waveforms(data)
    times = [value.get("off_ms") for value in phases.values() if value.get("off_ms") is not None]
    x_min, x_max = _breaker_display_window(data, phases, restrikes, waveforms)
    parts = _breaker_header(data, det, process)
    for lane, phase in enumerate("ABC"):
        parts += _render_breaker_lane(phase, phases.get(phase, {}), waveforms.get(phase, {}), x_min, x_max, 83 + lane * 39, restrikes)
    parts += _breaker_summary(data, det, process, times, restrikes)
    source = f"ProjectDC · {data.get('cfg') or data.get('record') or 'COMTRADE'} · I {data.get('i_channels') or '待核'}"
    return _document("breaker-diag", data, "".join(parts), source, "断路器真实COMTRADE分闸与重击穿诊断")


def render_html(action, data):
    if action == "alarm-trace":
        return render_alarm(data)
    if action in {"circuit-logic", "drawing-logic"}:
        return render_circuit(data)
    if action == "breaker-diag":
        return render_breaker(data)
    raise ValueError(f"{action} has no visual renderer")


def dispatch(args):
    if args.action in DIRECT:
        return _station_action(args.action, args)
    if args.action == "alarm-trace":
        return _alarm(args)
    if args.action == "circuit-logic":
        return _circuit(args)
    if args.action == "drawing-logic":
        return _drawing(args)
    if args.action == "breaker-diag":
        return _breaker(args)
    raise ValueError(f"unknown action {args.action}")


def format_output(action, data, emit_html=False):
    normalized = normalize(data)
    if emit_html:
        title = {"alarm-trace": "山海告警物理链", "circuit-logic": "山海图纸回路", "drawing-logic": "山海图纸回路", "breaker-diag": "山海断路器诊断"}.get(action, action)
        return f'```html title="{title}"\n{render_html(action, normalized)}\n```'
    return json.dumps(normalized, ensure_ascii=False, sort_keys=True, indent=2, allow_nan=False)


class _ArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError(message)


def parser():
    result = _ArgumentParser(description="Query real ShanHai electrical repositories without MCP")
    result.add_argument("action", choices=[*sorted(DIRECT), "alarm-trace", "circuit-logic", "drawing-logic", "breaker-diag"])
    result.add_argument("query", nargs="?", default="", help="Station query, or alarm text override")
    result.add_argument("--emit-html", action="store_true")
    result.add_argument("--dc-root")
    result.add_argument("--drawing-root")
    result.add_argument("--project-root")
    result.add_argument("--cache-dir")
    result.add_argument("--host", default="S2DCC")
    result.add_argument("--text", default=DEFAULT_ALARM)
    result.add_argument("--depth", type=int, default=32)
    result.add_argument("--sheet", default="73084-042")
    result.add_argument("--section", default="electrical_circuits")
    result.add_argument("--filter", default="")
    result.add_argument("--limit", type=int, default=50)
    result.add_argument("--offset", type=int, default=0)
    result.add_argument("--table", default="all")
    result.add_argument("--input", help="standalone pure-logic JSON for drawing-logic")
    result.add_argument("--record", choices=sorted(RECORDS), default=None)
    result.add_argument("--cfg")
    result.add_argument("--bay")
    result.add_argument("--i-channels", help="COMTRADE A,B,C current channel numbers")
    result.add_argument("--u-channels", help="COMTRADE A,B,C voltage channel numbers")
    result.add_argument("--ct-ratio", type=float)
    result.add_argument("--win-ms", type=float)
    result.add_argument("--seg", type=int, default=0)
    return result


def main(argv=None):
    arguments = sys.argv[1:] if argv is None else list(argv)
    action = next((value for value in arguments if value in ENGINES), "alarm-trace")
    try:
        args = parser().parse_args(arguments)
        action = args.action
        if args.limit < 0 or args.offset < 0 or args.depth < 1:
            raise ValueError("limit/offset must be nonnegative and depth must be positive")
        data = dispatch(args)
        sys.stdout.write(format_output(action, data, args.emit_html) + "\n")
        return 0
    except Exception as exc:
        error = {"ok": False, "error": {"type": type(exc).__name__, "message": str(exc)}}
        sys.stdout.write(json.dumps(error, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
        sys.stderr.write(f"{type(exc).__name__}: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
