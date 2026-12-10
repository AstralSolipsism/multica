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
import shlex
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
    "n5021": {"cfg": "tests/fixtures/wav/n5021/n5021.cfg", "bay": "500kV第二串N5021", "i": (9, 10, 11), "u": (1, 2, 3), "ct": 2500.0, "win": 80.0},
    "puer581": {"cfg": "tests/fixtures/wav/puer581/puer581.cfg", "bay": "", "i": (13, 14, 15), "u": (1, 2, 3), "ct": None, "win": 80.0},
    "mawo283": {"cfg": "tests/fixtures/wav/mawo283/mawo283.cfg", "bay": "", "i": (47, 48, 49), "u": (1, 2, 3), "ct": None, "win": 160.0},
    "hechi": {"cfg": "tests/fixtures/wav/hechi/ZH5X51_RCD_2318_20260621_213653_508_F.CFG", "bay": "500kV河柳甲线5023", "i": (45, 46, 47), "u": (1, 2, 3), "ct": None, "win": 80.0},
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
            proc = subprocess.run([*shlex.split(cli), "repo", "checkout", url], cwd=cache, capture_output=True, text=True)
            if proc.stdout:
                sys.stderr.write(proc.stdout)
            if proc.stderr:
                sys.stderr.write(proc.stderr)
            if proc.returncode and not _valid_root(kind, destination):
                errors.append(f"multica repo checkout exited {proc.returncode}")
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
    cache = Path(cache_dir or os.environ.get("SHANHAI_CACHE_DIR", Path.home() / ".cache" / "multica" / "shanhai")).expanduser()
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
    drawing = resolve_root("drawing", args.drawing_root, args.cache_dir)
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
    if not path.is_file():
        return {}
    with path.open(encoding="utf-8") as stream:
        return json.load(stream)


def _circuit(args):
    dc = resolve_root("dc", args.dc_root, args.cache_dir)
    drawing = resolve_root("drawing", args.drawing_root, args.cache_dir)

    def call():
        with _station(dc, drawing) as station:
            return station.get_schematic_circuit_logic(args.sheet, filter=args.filter, section=args.section, limit=args.limit, offset=args.offset)

    result = _captured(call)
    pure = _pure_logic(drawing, args.sheet)
    if pure.get("drawing_metadata"):
        result["drawing_metadata"] = pure["drawing_metadata"]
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
    if args.filter:
        needle = args.filter.casefold()
        records = [row for row in records if needle in json.dumps(row, ensure_ascii=False, sort_keys=True).casefold()]
    total = len(records)
    selected = records[args.offset:args.offset + args.limit]
    rows = [{"sheet_id": source.get("drawing_metadata", {}).get("sheet_id", args.sheet), "kind": section, "index": args.offset + i, "record": row, "evidence": {"file": evidence_file, "section": section, "index": args.offset + i}} for i, row in enumerate(selected)]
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


def _breaker(args):
    root = resolve_root("project", args.project_root, args.cache_dir)
    spec = RECORDS[args.record]
    cfg_path = Path(args.cfg).expanduser().resolve() if args.cfg else root / spec["cfg"]
    if not cfg_path.is_file():
        raise RuntimeError(f"COMTRADE cfg not found: {cfg_path}")
    i_channels = _channels(args.i_channels, spec["i"])
    u_channels = _channels(args.u_channels, spec["u"])
    ratio = args.ct_ratio if args.ct_ratio is not None else spec["ct"]
    ratios = None
    win_ms = args.win_ms if args.win_ms is not None else spec["win"]
    bay = args.bay if args.bay is not None else spec["bay"]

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
            if ratio is None:
                ratios = {}
                for phase, channel in zip("ABC", i_channels):
                    analog = next(item for item in cfg["analogs"] if item["an"] == channel)
                    primary, secondary = float(analog.get("primary", 1)), float(analog.get("secondary", 1))
                    value = primary / secondary if secondary else 1.0
                    ratios[phase] = value if value > 1 else 1.0
            else:
                ratios = dict.fromkeys("ABC", ratio)
            loaded = load_analog(cfg, channels=[*i_channels, *u_channels], seg=args.seg)
            if not loaded:
                raise RuntimeError(f"COMTRADE segment {args.seg} has no samples")
            i3 = dict(zip("ABC", (loaded["data"][channel] for channel in i_channels)))
            u3 = dict(zip("ABC", (loaded["data"][channel] for channel in u_channels)))
            det = analyze_record(i3, u3, fs=loaded["rate"], win_ms=win_ms)
            process = reconstruct(cfg, bay)
            sequence = analyze_sequence(cfg, bay, ich=dict(zip("ABC", i_channels)), uch=dict(zip("ABC", u_channels)), ratios=ratios)
            t = loaded["t"]
            data = loaded["data"]
            stride = max(1, len(t) // 1200)
            restrikes = []
            for phase in "ABC":
                for evidence in det.get("phases", {}).get(phase, {}).get("evidence", []):
                    restrikes.append({**evidence, "phase": phase, "ct_ratio": ratios[phase], "primary_amp_A": evidence.get("amp", 0) * ratios[phase]})
            return {
                "record": args.record,
                "cfg": str(cfg_path),
                "bay": bay,
                "det": det,
                "process": process,
                "sequence": sequence,
                "restrike_summary": restrikes,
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
    chains = data.get("chains") or [{}]
    chain = chains[0]
    hits = data.get("event_hits") or [{}]
    hit = hits[0]
    physical = chain.get("physical") or {}
    raw_terminals = chain.get("hardware_terminals") or []
    if isinstance(raw_terminals, dict):
        terminals = [item for value in raw_terminals.values() for item in (value if isinstance(value, list) else [value])]
    else:
        terminals = raw_terminals
    if not terminals:
        terminals = [{"match_type": "PENDING", "cabinet_tag": "图纸匹配待定", "local_terminal": "pending", "remote_terminal": "pending"}]
    height = 425 + 150 * len(terminals)
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 {height}" role="img" aria-label="SER到物理端子证据链">',
             f'<path d="M20 50V20H50M1150 20H1180V50M20 {height-50}V{height-20}H50M1150 {height-20}H1180V{height-50}" class="frame"/>',
             _text(38, 42, "山海 · 控制保护告警物理追溯", 22, "title"),
             _node(38, 65, 1124, 65, "01  SER / 事件代码", f"{data.get('host', '')} · {hit.get('signal', chain.get('signal', 'pending'))} · {data.get('alarm', hit.get('status', ''))}", f"请核对 {data.get('host', '')} 告警 {hit.get('signal', chain.get('signal', ''))} 的SER与事件代码映射"),
             _arrow(600, 130, 600, 148)]
    logic_types = _unique(edge.get("type", "") for edge in chain.get("logic_edges", []))
    logic_pages = _unique(edge.get("child", {}).get("page", "") for edge in chain.get("logic_edges", []))
    logic_detail = " · ".join(logic_types) + (" · OR/threshold: pending（本链未命中）" if not any(str(kind).lower() in {"or", "threshold"} for kind in logic_types) else "")
    parts += [_node(38, 150, 1124, 78, "02  GHCX 逻辑 / 位解包", logic_detail, f"请展开 {hit.get('page', '')} 的 {chain.get('signal', '')} GHCX逻辑与Enable条件"),
              _text(58, 216, "真实页: " + " · ".join(_unique([hit.get("page", ""), *logic_pages])), 11, "muted"), _arrow(600, 228, 600, 246),
              _node(38, 248, 1124, 68, "03  物理板卡 / 开入", f"{physical.get('cabinet_abbr', 'pending')} {physical.get('rack', 'pending')}号机箱 -H2.{physical.get('board', 'pending')} X1:10 · input {physical.get('input_no', chain.get('bit', 'pending'))} · {(chain.get('io_rx') or {}).get('com_way', 'pending')}", f"请定位 {physical.get('cabinet_abbr', '')} -H2.{physical.get('board', '')} 板卡开入{physical.get('input_no', '')}的图纸端子", "amber"), _arrow(600, 316, 600, 336)]
    for index, terminal in enumerate(terminals):
        y = 340 + index * 150
        common = (terminal.get("common_supply_terminal") or [{}])[0]
        match = terminal.get("match_type", chain.get("drawing_status", "PENDING"))
        cabinet = terminal.get("cabinet_tag", "pending")
        local = terminal.get("local_terminal", "pending")
        cable = terminal.get("external_cable_id", "pending")
        core = terminal.get("core_no", "pending")
        remote = terminal.get("remote_terminal", "pending")
        parts += [_node(38, y, 230, 108, f"04A/B  屏柜 · {match}", cabinet, f"请打开屏柜 {cabinet} 的板卡接线图 {terminal.get('sheet_id', '')}", "amber"),
                  _arrow(268, y + 54, 292, y + 54),
                  _node(294, y, 280, 108, "04  柜内端子 / 701公共端", f"{local} · loop {terminal.get('loop_no', 'pending')} · common {common.get('local_terminal', 'pending')} / {common.get('loop_no', 'pending')}", f"请解释 {cabinet} {local} 与公共端 {common.get('local_terminal', '')} 的接线"),
                  _arrow(574, y + 54, 598, y + 54),
                  _node(600, y, 250, 108, "05  电缆 / 线芯", f"{cable} · core {core} · sheet {terminal.get('sheet_id', 'pending')}", f"请追踪电缆 {cable} 第{core}芯的两侧端子"),
                  _arrow(850, y + 54, 874, y + 54),
                  _node(876, y, 286, 108, "05  现场端子", remote, f"请核实现场 {remote} 的SF6压力低告警回路")]
    parts.append("</svg>")
    return _document("alarm", "".join(parts))


def _contact(x, y, label, kind, question):
    slash = '<path d="M-10 12L12 -14" class="flow"/>' if kind == "NC" else ""
    return (f'<g class="shanhai-node" transform="translate({x} {y})" data-question="{_esc(question)}" role="button" tabindex="0" aria-label="{_esc(question)}">'
            f'<path d="M-58 0H-18M18 0H58M-18 8L18 -8" class="flow"/>{slash}'
            + _text(0, -24, label, 12, "node-title", "middle") + _text(0, 30, kind, 11, "muted", "middle") + "</g>")


def render_circuit(data):
    rows = data.get("rows") or []
    records = [row.get("record", {}) for row in rows]
    selected = next((record for record in records if " OR " in str(record.get("logic_expression", "")) and "NC" in str(record.get("logic_expression", ""))), records[0] if records else {})
    coil_record = next((record for record in records if str(record.get("id", "")).startswith("DO-")), {})
    metadata = data.get("drawing_metadata") or {}
    expression = selected.get("logic_expression", selected.get("trigger_condition", "pending"))
    branches = str(expression).split(":=", 1)[-1].split(" OR ")[:3]
    nodes = selected.get("nodes") or []
    positive = next((str(node).split(":", 1)[1] for node in nodes if str(node).startswith("BUS:") and str(node).endswith("+")), "DC+")
    negative = next((str(node).split(":", 1)[1] for node in nodes if str(node).startswith("BUS:") and str(node).endswith("-")), "DC-")
    output = next((str(node) for node in nodes if re.search(r"AZ:I\d", str(node))), selected.get("plc_port", "output"))
    sheet = data.get("query", metadata.get("sheet_id", "pending"))
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 780" role="img" aria-label="图纸电气回路逻辑">',
             _text(38, 40, metadata.get("title", f"图纸 {sheet} 电气回路"), 22, "title"),
             _text(38, 66, f"{sheet} · {metadata.get('drawing_no', 'drawing pending')} · {metadata.get('cabinet_tag', 'cabinet pending')}", 13, "muted"),
             _node(900, 24, 260, 58, "图纸证据 / SHEET", f"{sheet} · {data.get('returned', 0)}/{data.get('total', 0)} circuits", f"请打开图纸 {sheet} 并核对回路 {selected.get('id', '')}"),
             _text(70, 112, f"+KM / 701 标准图例 · 本页实际母线 {positive} / {negative}（仅以记录为准）", 13, "muted"),
             f'<path d="M100 145V520M1100 145V520" class="flow"/>',
             _text(100, 136, f"+KM · {positive}", 13, "node-title", "middle"), _text(1100, 136, f"-KM · {negative}", 13, "node-title", "middle"),
             f'<path d="M100 160H138L146 150L154 170L162 150L170 170L178 160H190" class="flow"/>', _text(140, 194, "FUSE / 标准熔断器图例", 10, "muted", "middle")]
    for index, branch in enumerate(branches):
        y = 220 + index * 85
        labels = re.findall(r"-[A-Za-z0-9]+\([^)]*\)", branch)
        if not labels:
            labels = [branch.strip()]
        parts.append(f'<path d="M100 {y}H230M1000 {y}H1100" class="flow"/>')
        positions = [390] if len(labels) == 1 else [330, 590]
        for pos, label in zip(positions, labels[:2]):
            kind = "NC" if "NC" in label else "NO" if "NO" in label else "条件"
            parts.append(_contact(pos, y, label, kind, f"请解释图纸 {sheet} 回路 {selected.get('id', '')} 中触点 {label} 的导通条件"))
        parts += [f'<path d="M230 {y}H1000" class="flow"/>', _text(170, y - 12, f"BRANCH {index + 1}", 10, "muted")]
    parts += [_node(900, 190, 180, 72, "PLC / 压板输出", output, f"请核对 {sheet} 的 {output} 回路号与压板接线"),
              _text(60, 450, "CONDITION → COIL / OUTPUT", 13, "node-title")]
    coil_expr = coil_record.get("logic_expression", "线圈输出: pending")
    coil_labels = re.findall(r"-[A-Za-z0-9]+\([^)]*\)", coil_expr)
    coil = coil_labels[0] if coil_labels else coil_record.get("id", "pending")
    parts += [f'<path d="M100 490H360M440 490H1100" class="flow"/><path d="M360 462L440 462L452 518L372 518Z" fill="#fff" stroke="#2368F0" stroke-width="2"/>',
              _text(405, 495, coil, 12, "node-title", "middle"),
              _node(820, 462, 240, 58, "COIL / OUTPUT", coil_record.get("name", coil), f"请说明线圈 {coil} 得电后的设备动作", "amber"),
              _wrapped(48, 566, "导通表达式 · " + str(expression), 112, 13, "label", 2),
              _wrapped(48, 620, "导电路径 · " + str(selected.get("conduction_path_description", "pending")), 112, 12, "muted", 3),
              _wrapped(48, 690, "human_story · " + str(selected.get("human_story", selected.get("conduction_path_description", "pending"))), 112, 12, "label", 3),
              "</svg>"]
    return _document("circuit", "".join(parts))


def _polyline(points):
    return " ".join(f"{x:.2f},{y:.2f}" for x, y in points)


def render_breaker(data):
    det = data.get("det") or {}
    phases = det.get("phases") or {}
    process = data.get("process") or {}
    actions = process.get("actions") or [{}]
    action = actions[0] if actions else {}
    restrikes = data.get("restrike_summary")
    if restrikes is None:
        restrikes = []
        ratios = (data.get("sequence", {}).get("per_action", [{}])[0].get("analysis", {}).get("wear", {}).get("phases", {}))
        for phase, info in phases.items():
            ratio = ratios.get(phase, {}).get("ratio", 1)
            for evidence in info.get("evidence", []):
                restrikes.append({**evidence, "phase": phase, "primary_amp_A": evidence.get("amp", 0) * ratio, "ct_ratio": ratio})
    waveforms = data.get("waveforms")
    if not waveforms:
        waveforms = {}
        channels = data.get("channels") or {}
        for phase, channel in zip("ABC", (9, 10, 11)):
            if str(channel) in channels:
                waveforms[phase] = _envelope(data.get("t_us", []), channels[str(channel)])
    times = [value.get("off_ms") for value in phases.values() if value.get("off_ms") is not None]
    pulse_times = [event.get("t_ms") for event in restrikes if event.get("t_ms") is not None]
    x_max = max([*(times or [100]), *(pulse_times or [100])]) * 1.45
    x_min = max(0, min(times or [0]) - 70)
    parts = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 790" role="img" aria-label="断路器分闸与重击穿诊断">',
             _text(38, 40, f"山海 · 断路器健康诊断 · {data.get('record', data.get('bay', 'COMTRADE'))}", 22, "title"),
             _node(820, 22, 340, 62, "BREAKER / COMTRADE", f"{data.get('bay', '')} · {process.get('verdict', 'pending')}", f"请分析 {data.get('bay', '')} 的分闸同期性与重击穿证据", "amber"),
             _text(50, 104, "实际录波包络（二次A）", 13, "muted")]
    for lane, phase in enumerate("ABC"):
        info = phases.get(phase, {})
        wave = waveforms.get(phase, {})
        raw_t = wave.get("t_us", [])
        raw_i = wave.get("current", [])
        y0 = 150 + lane * 140
        amplitude = max([abs(float(v)) for v in raw_i] + [0.001])
        points = []
        for t, current in zip(raw_t, raw_i):
            ms = float(t) / 1000
            if x_min <= ms <= x_max:
                x = 180 + (ms - x_min) / (x_max - x_min) * 820
                y = y0 + 48 - float(current) / amplitude * 40
                points.append((x, y))
        parts += [_text(55, y0 + 45, f"{phase} 相", 20, "title"), _text(55, y0 + 67, info.get("verdict", "pending"), 12, "muted"),
                  f'<path d="M180 {y0+48}H1000M180 {y0+8}H1000M180 {y0+88}H1000" class="frame" opacity=".18"/>']
        if points:
            parts.append(f'<polyline points="{_polyline(points)}" class="wave"/>')
        off = info.get("off_ms")
        if off is not None and x_min <= off <= x_max:
            x = 180 + (off - x_min) / (x_max - x_min) * 820
            parts += [f'<path d="M{x:.2f} {y0}V{y0+100}" class="alarm-line"/>', _text(x + 4, y0 + 14, f"off {off:.1f}ms", 11, "label")]
        for event in [event for event in restrikes if event.get("phase") == phase]:
            t_ms = event.get("t_ms", 0)
            x = 180 + (t_ms - x_min) / (x_max - x_min) * 820
            parts += [f'<path d="M{x:.2f} {y0}V{y0+100}" class="danger"/>',
                      _text(min(x + 5, 780), y0 + 96, f"{t_ms:.1f}ms · {event.get('primary_amp_A', 0):.0f}A · {event.get('pulse_width_ms', 0):.1f}ms", 11, "label")]
    if times:
        low, high = min(times), max(times)
        x1 = 180 + (low - x_min) / (x_max - x_min) * 820
        x2 = 180 + (high - x_min) / (x_max - x_min) * 820
        parts += [f'<path d="M{x1:.2f} 120H{x2:.2f}M{x1:.2f} 114V126M{x2:.2f} 114V126" class="danger"/>',
                  _text((x1 + x2) / 2, 116, f"同期性差 {high-low:.1f}ms", 11, "label", "middle")]
    criteria = det.get("classification", {}).get("thresholds", {})
    if not criteria:
        per_action = data.get("sequence", {}).get("per_action") or []
        if per_action:
            criteria = per_action[0].get("analysis", {}).get("classification", {}).get("thresholds", {})
    parts += [_node(40, 580, 350, 145, "过程判据 / VERDICT", f"{process.get('verdict', 'pending')} · {action.get('kind', '')} {action.get('t_ms', 'pending')}ms · {process.get('timeline_text', '')}", f"请解释本次动作 {action.get('t_ms', '')}ms 的判据与不同期性"),
              _node(425, 580, 350, 145, "重击穿 / RESTRIKE", f"{det.get('overall', 'pending')} · {len(restrikes)} 条相位证据 · strong pulse / width / primary current", "请列出各相重击穿的时间、一次电流与脉宽", "amber"),
              _node(810, 580, 350, 145, "CRITERIA / 定值血缘", f"SNR {criteria.get('snr_i', 'engine rule')} · amp ratio {criteria.get('amp_ratio_min', 'engine rule')} · {data.get('sequence', {}).get('lineage', {}).get('rule_version', 'engine rules')}", "请展示本次诊断采用的规则版本、阈值与样本血缘"),
              _wrapped(45, 758, f"序列动作: {process.get('timeline_text', 'pending')} · 全局熄弧 {det.get('global_off_ms', 'pending')}ms", 115, 12, "muted", 1), "</svg>"]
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
    result.add_argument("--record", choices=sorted(RECORDS), default="n5021")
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
