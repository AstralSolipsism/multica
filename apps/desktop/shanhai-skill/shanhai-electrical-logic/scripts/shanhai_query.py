#!/usr/bin/env python3
"""Standalone ShanHai electrical evidence query and deterministic SVG renderer."""
from __future__ import annotations

import argparse
import contextlib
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


def _alarm(args):
    dc = resolve_root("dc", args.dc_root, args.cache_dir)
    drawing = resolve_root("drawing", args.drawing_root, args.cache_dir)

    def call():
        sys.path.insert(0, str(dc))
        try:
            from ghcx_decoded.tools.alarm_tracer import trace_one
            return trace_one(args.host, args.query or args.text, depth=args.depth, verbose=False, data_root=str(dc), drawing_root=str(drawing), record_review=False)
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


def _walk_keys(value, keys):
    if isinstance(value, dict):
        for key, item in value.items():
            if key in keys:
                if isinstance(item, list):
                    for sub in item:
                        if isinstance(sub, dict):
                            yield from _walk_keys(sub, keys)
                        else:
                            yield sub
                elif not isinstance(item, dict):
                    yield item
            yield from _walk_keys(item, keys)
    elif isinstance(value, list):
        for item in value:
            yield from _walk_keys(item, keys)


def telemetry(action, data):
    sheets = _unique(_walk_keys(data, {"sheet_id", "page"}))
    terminals = _unique(_walk_keys(data, {"local_terminal", "remote_terminal", "board_pin"}))
    if action == "alarm-trace":
        targets = _unique([data.get("host"), *(chain.get("signal") for chain in data.get("chains", []))])
        summary = f"{len(data.get('chains', []))} chain(s) · {len(data.get('event_hits', []))} event hit(s) · {data.get('chains', [{}])[0].get('drawing_status', 'PENDING') if data.get('chains') else 'PENDING'}"
    elif action in {"circuit-logic", "drawing-logic"}:
        targets = [data.get("query", "")]
        summary = f"{data.get('total', 0)} circuit(s) · {data.get('returned', 0)} returned"
    elif action == "breaker-diag":
        targets = _unique([data.get("record"), data.get("bay")])
        summary = f"{data.get('process', {}).get('verdict', 'unknown')} · {data.get('det', {}).get('overall', 'unknown')} · {len(data.get('restrike_summary', []))} restrike evidence"
    else:
        targets = [data.get("query", "")]
        total = data.get("total", len(data.get("rows", [])) if isinstance(data, dict) else 0)
        summary = f"Station evidence · {total} result(s)"
    return {"action": action, "targets": targets, "sheets": sheets[:40], "terminals": terminals[:60], "summary": summary}


def _esc(value):
    return html.escape(str(value if value is not None else "pending"), quote=True)


def _text(x, y, value, size=14, cls="label", anchor="start"):
    return f'<text x="{x}" y="{y}" font-size="{size}" class="{cls}" text-anchor="{anchor}">{_esc(value)}</text>'


def _wrapped(x, y, value, width=95, size=13, cls="label", max_lines=3):
    value = str(value or "pending")
    lines = textwrap.wrap(value, width=width, break_on_hyphens=False)[:max_lines]
    return "".join(_text(x, y + i * (size + 5), line, size, cls) for i, line in enumerate(lines))


def _node(x, y, w, h, label, detail, question, accent="blue"):
    question = _esc(question)
    points = f"{x+8},{y} {x+w},{y} {x+w},{y+h-8} {x+w-8},{y+h} {x},{y+h} {x},{y+8}"
    return (f'<g class="shanhai-node {accent}" data-question="{question}" role="button" tabindex="0" aria-label="{question}">'
            f'<polygon points="{points}"/><path d="M{x} {y+18}V{y}H{x+18}M{x+w-18} {y+h}H{x+w}V{y+h-18}" class="bracket"/>'
            + _text(x + 12, y + 24, label, 14, "node-title") + _wrapped(x + 12, y + 44, detail, max(14, int(w / 13)), 11, "node-detail", 2) + "</g>")


def _arrow(x1, y1, x2, y2, cls="flow"):
    return f'<path d="M{x1} {y1}L{x2} {y2}" class="{cls}"/><path d="M{x2-7} {y2-4}L{x2} {y2}L{x2-7} {y2+4}" class="{cls}"/>'


def _document(title, svg):
    # The only HTML bridge is the desktop fill-comment protocol.
    return (f'<div class="shanhai-electrical"><style>'
            '.shanhai-electrical{background:#F6F9FE;color:#0F2D6B;font-family:Arial,"Microsoft YaHei",sans-serif;padding:8px;}'
            '.shanhai-electrical svg{display:block;width:100%;height:auto;background:#F6F9FE;background-image:linear-gradient(rgba(20,68,158,.08) 1px,transparent 1px),linear-gradient(90deg,rgba(20,68,158,.08) 1px,transparent 1px);background-size:24px 24px;}'
            '.shanhai-electrical .frame{fill:none;stroke:#14449E;stroke-width:1.5}'
            '.shanhai-electrical .flow{fill:none;stroke:#2368F0;stroke-width:2}.shanhai-electrical .alarm-line{fill:none;stroke:#E08600;stroke-width:2}'
            '.shanhai-electrical .danger{fill:none;stroke:#C43D4B;stroke-width:2}.shanhai-electrical .label{fill:#0F2D6B}'
            '.shanhai-electrical .title{fill:#0F2D6B;font-weight:700}.shanhai-electrical .muted{fill:#55709D}'
            '.shanhai-electrical .node-title{fill:#0F2D6B;font-weight:700}.shanhai-electrical .node-detail{fill:#14449E}'
            '.shanhai-electrical .shanhai-node{cursor:pointer;outline:none}.shanhai-electrical .shanhai-node polygon{fill:#fff;stroke:#2368F0;stroke-width:1.5}'
            '.shanhai-electrical .shanhai-node.amber polygon{stroke:#E08600}.shanhai-electrical .shanhai-node:hover polygon,.shanhai-electrical .shanhai-node:focus polygon,.shanhai-electrical .shanhai-node.selected polygon{fill:#DDF3FF;stroke:#1BA3E8;stroke-width:3}'
            '.shanhai-electrical .bracket{fill:none;stroke:#5CD0FF;stroke-width:2}.shanhai-electrical .wave{fill:none;stroke:#2368F0;stroke-width:1.4}'
            '</style>' + svg + '<script>(function(){const root=document.currentScript.parentElement;'
            "function activate(node){root.querySelectorAll('[data-question]').forEach(function(item){item.classList.remove('selected');});node.classList.add('selected');const question=node.getAttribute('data-question');parent.postMessage({__multicaHtmlBlock:1,type:'fill-comment',content:question},'*');}"
            "root.addEventListener('click',function(event){const node=event.target.closest('[data-question]');if(node){activate(node);}});"
            "root.addEventListener('keydown',function(event){const node=event.target.closest('[data-question]');if(node&&(event.key==='Enter'||event.key===' ')){event.preventDefault();activate(node);}});"
            '})();</script></div>')


def render_alarm(data):
    chains = data.get("branches") or data.get("chains") or []
    hits = data.get("event_hits") or []
    if not chains:
        return _document("alarm", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 220" role="img" aria-label="告警溯源待核">'
                         + _text(38, 42, "山海 · 控制保护告警物理追溯", 22, "title")
                         + _node(38, 70, 1124, 100, "告警溯源 · PENDING", "请先返回该告警的 SER/GHCX 链；当前没有可绘制的事件、逻辑或物理端子证据。", "请补充该告警的 SER、GHCX 与物理端子证据")
                         + "</svg>")
    parts = [_text(38, 42, "山海 · 控制保护告警物理追溯", 22, "title")]
    cursor = 65
    for chain in chains:
        signal = chain.get("signal", "")
        hit = next((item for item in hits if item.get("signal") == signal), hits[0] if len(chains) == 1 and hits else {})
        physical = chain.get("physical") or {}
        raw_terminals = chain.get("hardware_terminals") or []
        if isinstance(raw_terminals, dict):
            terminals = [item for value in raw_terminals.values() for item in (value if isinstance(value, list) else [value])]
        else:
            terminals = raw_terminals

        parts += [_node(38, cursor, 1124, 65, "01  SER / 事件代码", f"{data.get('host', '主机待核')} · {hit.get('signal', signal or '事件待核')} · {data.get('alarm', hit.get('status', '告警文本待核'))}", f"请核对 {data.get('host', '')} 告警 {hit.get('signal', signal)} 的SER与事件代码映射"),
                  _arrow(600, cursor + 65, 600, cursor + 83)]
        logic_types = _unique(edge.get("type", "") for edge in chain.get("logic_edges", []))
        logic_pages = _unique(edge.get("child", {}).get("page", "") for edge in chain.get("logic_edges", []))
        logic_detail = " · ".join(logic_types) if logic_types else "逻辑块待核"
        if not any(str(kind).lower() in {"or", "threshold"} for kind in logic_types):
            logic_detail += " · OR/threshold: 待核（本链未命中）"
        parts += [_node(38, cursor + 85, 1124, 78, "02  GHCX 逻辑 / 位解包", logic_detail, f"请展开 {hit.get('page', '待核图页')} 的 {signal or '待核信号'} GHCX逻辑与Enable条件"),
                  _text(58, cursor + 151, "真实页: " + (" · ".join(_unique([hit.get("page", ""), *logic_pages])) or "待核"), 11, "muted"),
                  _arrow(600, cursor + 163, 600, cursor + 181)]

        physical_parts = []
        if physical.get("cabinet_abbr"):
            physical_parts.append(str(physical["cabinet_abbr"]))
        if physical.get("rack") is not None:
            physical_parts.append(f"机箱 {physical['rack']}")
        if physical.get("board") is not None:
            physical_parts.append(f"板卡 {physical['board']}")
        input_no = physical.get("input_no", chain.get("bit", "待核"))
        physical_parts.extend([f"开入 {input_no}", (chain.get("io_rx") or {}).get("com_way", "链路待核")])
        board_detail = " · ".join(physical_parts) if physical else "软件开入位置待核；不得由软件板号推导图纸针脚"
        board_question = f"请核对 {signal or '该告警'} 的软件开入位置与图纸通道对应关系；软件位置不替代 board_tag/board_pin"
        parts.append(_node(38, cursor + 183, 1124, 68, "03  软件开入位置" + ("" if physical else " · PENDING"), board_detail, board_question, "amber"))
        if physical and terminals:
            parts.append(_arrow(600, cursor + 251, 600, cursor + 271))
        if not terminals:
            conflicts = " · ".join(str(item) for item in chain.get("conflict_warnings", [])) or "无冲突记录"
            pending_detail = f"{chain.get('drawing_status', 'PENDING')} · {conflicts} · hardware_terminals 为空"
            parts.append(_node(38, cursor + 275, 1124, 108, "04  图纸端子证据 · PENDING", pending_detail, f"请补充信号 {signal or '待核'} 的图纸板卡引脚、柜内端子、电缆和远端端子证据；当前 hardware_terminals 为空，不能绘制物理接线"))
            cursor += 275 + 150 + 25
            continue

        for index, terminal in enumerate(terminals):
            y = cursor + 275 + index * 150
            common_rows = terminal.get("common_supply_terminal") or []
            common = "；".join(f"{row.get('local_terminal', '待核')} / {row.get('loop_no', '待核')} / {row.get('sheet_id', '待核')}" for row in common_rows) or "公共电源端子待核"
            match = terminal.get("match_type", chain.get("drawing_status", "PENDING"))
            cabinet = terminal.get("cabinet_tag", "屏柜待核")
            local = terminal.get("local_terminal", "端子待核")
            cable = terminal.get("external_cable_id", "电缆待核")
            core = terminal.get("core_no", "待核")
            remote = terminal.get("remote_terminal", "现场端子待核")
            board = f"{terminal.get('board_tag', '板卡待核')}:{terminal.get('board_pin', '针脚待核')}"
            board_detail = f"{terminal.get('sheet_id', '图号待核')} · {cabinet} · {board} · 图纸通道 {terminal.get('channel_no', '待核')} · {terminal.get('match_basis', '匹配依据待核')}"
            parts += [_node(38, y, 230, 108, f"04  图纸板卡 / 屏柜 · {match}", board_detail, f"请核对图纸 {terminal.get('sheet_id', '待核')} 中 {cabinet} 的 {board}（通道 {terminal.get('channel_no', '待核')}）与软件开入的对应关系；匹配依据为 {match}/{terminal.get('match_basis', '待核')}", "amber"),
                      _arrow(268, y + 54, 292, y + 54),
                      _node(294, y, 280, 108, "04B  柜内端子 / 公共电源端子", f"{local} · loop {terminal.get('loop_no', '待核')} · common {common}", f"请说明 {cabinet} 的信号端子 {local} 及各公共电源端子的接线；不得由其他电缆或回路补全"),
                      _arrow(574, y + 54, 598, y + 54),
                      _node(600, y, 250, 108, "05  电缆 / 线芯", f"{cable} · core {core} · sheet {terminal.get('sheet_id', '待核')}", f"请追踪电缆 {cable} 第{core}芯从 {local} 到 {terminal.get('remote_panel', '远端屏柜待核')} {remote} 的两侧端子"),
                      _arrow(850, y + 54, 874, y + 54),
                      _node(876, y, 286, 108, "06  远端屏柜 / 现场端子", f"{terminal.get('remote_panel', '屏柜待核')} · {remote} · {terminal.get('signal_name', '信号待核')}", f"请核实 {terminal.get('remote_panel', '')} {remote} 是否属于 {terminal.get('signal_name', '待核')} 的现场回路")]
        cursor += 275 + 150 * len(terminals) + 25
    height = cursor + 55
    opening = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 {height}" role="img" aria-label="SER到物理端子证据链">',
               f'<path d="M20 50V20H50M1150 20H1180V50M20 {height-50}V{height-20}H50M1150 {height-20}H1180V{height-50}" class="frame"/>']
    return _document("alarm", "".join([*opening, *parts, "</svg>"]))


def _contact(x, y, label, kind, question):
    slash = '<path d="M-10 12L12 -14" class="flow"/>' if kind == "NC" else ""
    return (f'<g class="shanhai-node" transform="translate({x} {y})" data-question="{_esc(question)}" role="button" tabindex="0" aria-label="{_esc(question)}">'
            f'<path d="M-58 0H-18M18 0H58M-18 8L18 -8" class="flow"/>{slash}'
            + _text(0, -24, label, 12, "node-title", "middle") + _text(0, 30, kind, 11, "muted", "middle") + "</g>")


def _circuit_edge(x1, x2, y, edge, sheet, circuit_id):
    source = str(edge.get("from", "待核"))
    target = str(edge.get("to", "待核"))
    via = str(edge.get("via", "待核"))
    attributes = f'data-from="{_esc(source)}" data-to="{_esc(target)}" data-via="{_esc(via)}"'
    middle = (x1 + x2) / 2
    upper = via.upper()
    kind = "NC" if "_NC_" in upper else "NO" if "_NO_" in upper else ""
    question = f"请解释图纸 {sheet} 回路 {circuit_id} 中 {source} 到 {target} 经 {via} 的导通条件"
    if kind:
        source_pin = source.split(":", 1)[-1]
        target_pin = target.split(":", 1)[-1]
        device = source.split(":", 1)[0]
        label = f"{device}({source_pin}-{target_pin} {kind})"
        return (f'<g class="evidence-edge" {attributes} data-contact="{kind}">'
                f'<path d="M{x1} {y}H{middle-58}M{middle+58} {y}H{x2}" class="flow"/>'
                + _contact(middle, y, label, kind, question) + "</g>")
    if "_COIL" in upper:
        source_pin = source.split(":", 1)[-1]
        target_pin = target.split(":", 1)[-1]
        device = source.split(":", 1)[0]
        label = f"{device}({source_pin}-{target_pin})"
        return (f'<g class="shanhai-node evidence-edge" {attributes} data-question="{_esc(question)}" role="button" tabindex="0" aria-label="{_esc(question)}">'
                f'<path d="M{x1} {y}H{middle-42}M{middle+42} {y}H{x2}" class="flow"/>'
                f'<path d="M{middle-42} {y-28}H{middle+34}L{middle+42} {y+28}H{middle-34}Z" fill="#fff" stroke="#2368F0" stroke-width="2"/>'
                + _text(middle, y + 5, label, 11, "node-title", "middle") + "</g>")
    return (f'<g class="evidence-edge" {attributes}>'
            f'<path d="M{x1} {y}H{x2}" class="flow"/>'
            + _text(middle, y - 10, via, 10, "muted", "middle") + "</g>")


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
    targets, plc = _circuit_targets(selected, edges, sinks)
    branch_paths = _edge_paths(nodes, edges, roots, targets)
    return_paths = _edge_paths(nodes, edges, targets, set(sinks)) if targets != set(sinks) else []
    remaining = _remaining_circuit_edges(edges, branch_paths, return_paths)
    return branch_paths, return_paths, remaining, next(iter(targets), plc or "")


def _circuit_lanes(branch_paths, return_paths, remaining):
    x_join = 760 if return_paths else 1100
    lanes = [{"label": f"BRANCH {index + 1}", "path": path, "start_x": 100, "end_x": x_join} for index, path in enumerate(branch_paths)]
    lanes += [{"label": "RETURN / OUTPUT", "path": path, "start_x": x_join, "end_x": 1100} for path in return_paths]
    if remaining:
        lanes.append({"label": "OTHER EVIDENCE EDGES", "path": remaining, "start_x": 100, "end_x": 1100})
    last_y = 210 + (len(lanes) - 1) * 130 if lanes else 210
    text_y = last_y + 180
    return lanes, x_join, last_y, text_y, text_y + 190


def _bus_label(nodes, suffix):
    return next((str(node).split(":", 1)[1] for node in nodes if str(node).startswith("BUS:") and str(node).endswith(suffix)), "")


def _build_circuit_layout(selected):
    branch_paths, return_paths, remaining, join_node = _circuit_path_data(selected)
    lanes, x_join, last_y, text_y, height = _circuit_lanes(branch_paths, return_paths, remaining)
    nodes = selected.get("nodes") or []
    return {
        "lanes": lanes,
        "branch_count": len(branch_paths),
        "return_count": len(return_paths),
        "has_return": bool(return_paths),
        "join_node": join_node,
        "x_join": x_join,
        "positive": _bus_label(nodes, "+"),
        "negative": _bus_label(nodes, "-"),
        "last_y": last_y,
        "text_y": text_y,
        "height": height,
    }


def _circuit_prose_lines(selected):
    expression = str(selected.get("logic_expression", selected.get("trigger_condition", "待核")))
    conduction = str(selected.get("conduction_path_description", selected.get("human_story", "待核")))
    story = str(selected.get("human_story", conduction))
    lines = [(0, "导通表达式 · " + expression, 13, "label", 2)]
    if conduction == story:
        lines.append((54, "导电路径 · " + conduction, 12, "muted", 3))
    else:
        lines.append((54, "导电路径 · " + conduction, 12, "muted", 3))
        lines.append((124, "回路说明 · " + story, 12, "label", 3))
    return lines


def _render_plate_schematic(data, rows):
    query = data.get("query", "空开")
    if not rows:
        return _document("circuit", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 260" role="img" aria-label="压板空开缺证">'
                         + _text(38, 40, "山海 · 屏柜压板 / 空开台账", 22, "title")
                         + _node(38, 90, 1124, 100, "压板证据 · PENDING", f"查询 {query} 未命中任何空开或压板记录。", f"请核对查询 {query} 的屏柜、表号与压板名称")
                         + "</svg>")
    height = 150 + 130 * len(rows)
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 {height}" role="img" aria-label="屏柜压板空开台账">',
             _text(38, 40, "山海 · 屏柜压板 / 空开台账", 22, "title"),
             _text(38, 66, f"查询 {query} · breaker_plates · {data.get('returned', 0)}/{data.get('total', 0)} 条命中记录", 13, "muted")]
    for index, row in enumerate(rows):
        record = row.get("record", {})
        source = record.get("source") or row.get("reference") or {}
        values = record.get("values") or []
        table_id = source.get("table_id", record.get("table_id", row.get("table", "待核")))
        table_title = source.get("table_title", record.get("context", "规程表待核"))
        cabinets = record.get("cabinets") or []
        cabinet = cabinets[0].get("name", cabinets[0].get("design_id", "屏柜待核")) if cabinets else record.get("cabinet_tag", "屏柜待核")
        row_no = source.get("row", "待核")
        detail = " · ".join(str(value) for value in values) or json.dumps(record, ensure_ascii=False, sort_keys=True)
        question = f"请核对查询 {query} 在屏柜 {cabinet} 的 {table_id}（{table_title}）第 {row_no} 行压板 {detail}：状态、图号依据与操作要求"
        parts.append(_node(38, 100 + index * 130, 1124, 104, f"{row.get('table', 'breaker_plates')} · {table_id} · row {row_no}", f"{table_title} · {cabinet} · {detail}", question, "amber"))
    parts.append("</svg>")
    return _document("circuit", "".join(parts))


def _circuit_pending(title, subtitle, detail, question, record=None):
    parts = [_text(38, 40, title, 22, "title"), _text(38, 66, subtitle, 13, "muted"),
             _node(38, 100, 1124, 100, "拓扑 · PENDING", detail, question)]
    if record is not None:
        parts.append(_wrapped(48, 250, "记录内容 · " + json.dumps(record, ensure_ascii=False, sort_keys=True), 112, 12, "muted", 8))
    parts.append("</svg>")
    return _document("circuit", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 520" role="img" aria-label="图纸电气回路拓扑待核">' + "".join(parts))


def _circuit_chrome(layout, plc):
    parts = []
    if layout["positive"]:
        parts += [f'<path d="M100 145V{layout["last_y"]}" class="flow"/>', _text(100, 136, layout["positive"], 13, "node-title", "middle")]
    if layout["negative"]:
        parts += [f'<path d="M1100 145V{layout["last_y"]}" class="flow"/>', _text(1100, 136, layout["negative"], 13, "node-title", "middle")]
    if plc:
        parts.append(_text(1100, 116, str(plc), 11, "muted", "middle"))
    if layout["has_return"]:
        first_branch_y = 210
        last_join_y = 210 + (layout["branch_count"] + layout["return_count"] - 1) * 130
        parts += [f'<path d="M{layout["x_join"]} {first_branch_y}V{last_join_y}" class="flow"/>',
                  _text(layout["x_join"], first_branch_y - 48, str(layout["join_node"]), 11, "muted", "middle")]
    return parts


def _render_circuit_lanes(lanes, x_join, sheet, circuit_id):
    parts = []
    for index, lane in enumerate(lanes):
        y = 210 + index * 130
        start_x, end_x = lane["start_x"], lane["end_x"]
        label = lane["label"]
        parts.append(f'<g data-lane="{_esc(label)}" data-start-x="{start_x}" data-end-x="{end_x}">')
        label_x = x_join if label == "RETURN / OUTPUT" else 116
        parts.append(_text(label_x, y - 48, label, 11, "muted", "end" if label == "RETURN / OUTPUT" else "start"))
        step = (end_x - start_x) / len(lane["path"])
        for edge_index, edge in enumerate(lane["path"]):
            parts.append(_circuit_edge(start_x + edge_index * step, start_x + (edge_index + 1) * step, y, edge, sheet, circuit_id))
        parts.append("</g>")
    return parts


def _render_circuit_graph(data, selected, metadata, layout=None):
    layout = layout or _build_circuit_layout(selected)
    sheet = data.get("query", metadata.get("sheet_id", "待核"))
    title = metadata.get("title", f"图纸 {sheet} 电气回路")
    subtitle = f"{sheet} · {metadata.get('drawing_no', 'drawing pending')} · {metadata.get('cabinet_tag', 'cabinet pending')}"
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 {layout["height"]}" role="img" aria-label="图纸电气回路逻辑">',
             _text(38, 40, title, 22, "title"), _text(38, 66, subtitle, 13, "muted"),
             _node(900, 24, 260, 72, "图纸证据 / SHEET", f"{sheet} · {data.get('returned', 0)}/{data.get('total', 0)} circuits · {selected.get('id', '待核')}", f"请打开图纸 {sheet} 并核对回路 {selected.get('id', '')}"),
             _text(70, 112, f"实际母线 {layout['positive'] or '待核'} / {layout['negative'] or '待核'} · 仅绘制记录 edges", 13, "muted")]
    parts += _circuit_chrome(layout, selected.get("plc_port"))
    parts += _render_circuit_lanes(layout["lanes"], layout["x_join"], sheet, selected.get("id", ""))
    for offset, text, size, css_class, max_lines in _circuit_prose_lines(selected):
        parts.append(_wrapped(48, layout["text_y"] + offset, text, 112, size, css_class, max_lines))
    parts.append("</svg>")
    return _document("circuit", "".join(parts))


def render_circuit(data):
    rows = data.get("rows") or []
    selected = rows[0].get("record", {}) if rows else {}
    metadata = data.get("drawing_metadata") or {}
    sheet = data.get("query", metadata.get("sheet_id", "待核"))
    title = metadata.get("title", f"图纸 {sheet} 电气回路")
    subtitle = f"{sheet} · {metadata.get('drawing_no', 'drawing pending')} · {metadata.get('cabinet_tag', 'cabinet pending')}"
    if not selected:
        return _circuit_pending(title, subtitle, "当前查询没有返回触点、回路或压板记录；不绘制猜测接线。", f"请补充图纸 {sheet} 的回路记录")
    if any(row.get("table") == "breaker_plates" or row.get("record", {}).get("kind") == "breaker_plate" for row in rows):
        return _render_plate_schematic(data, rows)

    expression = selected.get("logic_expression", selected.get("trigger_condition", "待核"))
    omitted = rows[0].get("detail_omitted", []) if rows else []
    incomplete_graph = any(str(item.get("path", "")).startswith(("/record/nodes", "/record/edges")) for item in omitted)
    if incomplete_graph and not rows[0].get("record_complete"):
        return _circuit_pending(title, subtitle, "引擎返回的 nodes/edges 被截断，且未找到完整 pure_logic 记录；不按残缺路径猜测接线。", f"请提供图纸 {sheet} 回路 {selected.get('id', '')} 的完整 pure_logic 记录")
    if not selected.get("edges"):
        detail = f"{selected.get('id', '记录待核')} · {expression} · {selected.get('action_result', '出口待核')}"
        return _circuit_pending(title, subtitle, detail, f"请补充图纸 {sheet} 回路 {selected.get('id', '')} 的 nodes/edges 拓扑证据", selected)

    layout = _build_circuit_layout(selected)
    if layout["branch_count"] == 0:
        detail = f"{selected.get('id', '记录待核')} · {expression} · 现有 nodes/edges 无法形成出口路径"
        return _circuit_pending(title, subtitle, detail, f"请核对图纸 {sheet} 回路 {selected.get('id', '')} 的原始接线", selected)

    return _render_circuit_graph(data, selected, metadata, layout)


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
    raw_t = wave.get("t_us", [])
    raw_i = wave.get("current", [])
    amplitude = max([abs(float(v)) for v in raw_i] + [0.001])
    points = []
    for t, current in zip(raw_t, raw_i):
        ms = float(t) / 1000
        if x_min <= ms <= x_max:
            x = 180 + (ms - x_min) / (x_max - x_min) * 820
            y = y0 + 48 - float(current) / amplitude * 40
            points.append((x, y))
    parts = [_text(55, y0 + 45, f"{phase} 相", 20, "title"), _text(55, y0 + 67, info.get("verdict", "pending"), 12, "muted"),
             f'<path d="M180 {y0+48}H1000M180 {y0+8}H1000M180 {y0+88}H1000" class="frame" opacity=".18"/>']
    if points:
        parts.append(f'<polyline points="{_polyline(points)}" class="wave"/>')
    off = info.get("off_ms")
    if off is not None and x_min <= off <= x_max:
        x = 180 + (off - x_min) / (x_max - x_min) * 820
        parts += [f'<path d="M{x:.2f} {y0}V{y0+100}" class="alarm-line"/>', _text(x + 4, y0 + 14, f"off {off:.1f}ms", 11, "label")]
    for event in [event for event in restrikes if event.get("phase") == phase]:
        t_ms = event.get("t_ms")
        if t_ms is None:
            continue
        x = 180 + (t_ms - x_min) / (x_max - x_min) * 820
        primary = event.get("primary_amp_A")
        primary_text = f"{primary:.0f}A" if primary is not None else "一次电流待核"
        width = event.get("pulse_width_ms")
        width_text = f"{width:.1f}ms" if width is not None else "脉宽待核"
        parts += [f'<path d="M{x:.2f} {y0}V{y0+100}" class="danger"/>',
                  _text(min(x + 5, 780), y0 + 96, f"{t_ms:.1f}ms · {primary_text} · {width_text}", 11, "label")]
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


def _breaker_panels(data, det, process, action, restrikes):
    criteria = det.get("classification", {}).get("thresholds", {})
    if not criteria:
        per_action = data.get("sequence", {}).get("per_action") or []
        if per_action:
            criteria = per_action[0].get("analysis", {}).get("classification", {}).get("thresholds", {})
    return [_node(40, 580, 350, 145, "过程判据 / VERDICT · 全记录", f"{process.get('verdict', 'pending')} · {action.get('kind', '')} {action.get('t_ms', 'pending')}ms · {process.get('timeline_text', '')}", f"请解释全记录动作 {action.get('t_ms', '')}ms 的判据与不同期性"),
            _node(425, 580, 350, 145, "重击穿 / RESTRIKE", f"{det.get('overall', 'pending')} · {len(restrikes)} 条相位证据 · strong pulse / width / primary current", "请列出各相重击穿的时间、一次电流与脉宽", "amber"),
            _node(810, 580, 350, 145, "CRITERIA / 定值血缘", f"SNR {criteria.get('snr_i', 'engine rule')} · amp ratio {criteria.get('amp_ratio_min', 'engine rule')} · {data.get('sequence', {}).get('lineage', {}).get('rule_version', 'engine rules')}", "请展示本次诊断采用的规则版本、阈值与样本血缘"),
            _wrapped(45, 758, f"序列动作: {process.get('timeline_text', 'pending')} · 全局熄弧 {det.get('global_off_ms', 'pending')}ms", 115, 12, "muted", 1), "</svg>"]


def render_breaker(data):
    det = data.get("det") or {}
    phases = det.get("phases") or {}
    process = data.get("process") or {}
    actions = process.get("actions") or [{}]
    action = actions[0] if actions else {}
    restrikes = _breaker_restrikes(data, phases)
    waveforms = _breaker_waveforms(data)
    times = [value.get("off_ms") for value in phases.values() if value.get("off_ms") is not None]
    x_min, x_max = _breaker_display_window(data, phases, restrikes, waveforms)
    parts = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 790" role="img" aria-label="断路器分闸与重击穿诊断">',
             _text(38, 40, f"山海 · 断路器健康诊断 · {data.get('record', data.get('bay', 'COMTRADE'))}", 22, "title"),
             _node(820, 22, 340, 62, "BREAKER / COMTRADE", f"{data.get('bay', '')} · {process.get('verdict', 'pending')}", f"请分析 {data.get('bay', '')} 的分闸同期性与重击穿证据", "amber"),
             _text(50, 104, "实际录波包络（二次A）", 13, "muted")]
    for lane, phase in enumerate("ABC"):
        parts += _render_breaker_lane(phase, phases.get(phase, {}), waveforms.get(phase, {}), x_min, x_max, 150 + lane * 140, restrikes)
    if len(times) >= 2:
        low, high = min(times), max(times)
        x1 = 180 + (low - x_min) / (x_max - x_min) * 820
        x2 = 180 + (high - x_min) / (x_max - x_min) * 820
        parts += [f'<path d="M{x1:.2f} 120H{x2:.2f}M{x1:.2f} 114V126M{x2:.2f} 114V126" class="danger"/>',
                  _text((x1 + x2) / 2, 116, f"同期性差 {high-low:.1f}ms", 11, "label", "middle")]
    parts += _breaker_panels(data, det, process, action, restrikes)
    return _document("breaker", "".join(parts))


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
    envelope = json.dumps(telemetry(action, normalized), ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    output = f"[SHANHAI-ENGINE:{ENGINES[action]}] {envelope}\n"
    output += json.dumps(normalized, ensure_ascii=False, sort_keys=True, indent=2, allow_nan=False)
    if emit_html:
        title = {"alarm-trace": "山海告警物理链", "circuit-logic": "山海图纸回路", "drawing-logic": "山海图纸回路", "breaker-diag": "山海断路器诊断"}.get(action, action)
        output += f'\n```html title="{title}"\n{render_html(action, normalized)}\n```'
    return output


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
        envelope = {"action": action, "targets": [], "sheets": [], "terminals": [], "summary": f"ERROR: {exc}"}
        sys.stdout.write(f"[SHANHAI-ENGINE:{ENGINES[action]}] " + json.dumps(envelope, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n")
        sys.stdout.write(json.dumps(error, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
        sys.stderr.write(f"{type(exc).__name__}: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
