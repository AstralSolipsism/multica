---
name: shanhai-electrical-logic
description: Query real DC-knowledge, Drawing_Recognition and ProjectDC evidence for control-protection alarms, GHCX logic, schematic circuits and breaker COMTRADE diagnosis; emit deterministic interactive industrial SVG/HTML.
---

# 山海电气逻辑与实证查询

Use this skill for control-protection alarms, GHCX/vterm analysis, schematic terminals/fuses/plates, and breaker COMTRADE/health questions. **Always run the script through the ppt-master agent's native `run_command` first.** Do not replace it with MCP, invented terminal/sheet IDs, reconstructed waveforms, or remembered engine output.

```bash
python3 <skill_dir>/scripts/shanhai_query.py <action> [query] [options]
```

The script works from any cwd, uses no MCP, and lazily imports the checked-out engines. Its first stdout line is always one telemetry envelope:

```text
[SHANHAI-ENGINE:<DC-KNOWLEDGE|DRAWING-KB|PROJECT-DC>] {"action":...,"targets":...,"sheets":...,"terminals":...,"summary":...}
```

Structured UTF-8 JSON evidence follows. With `--emit-html`, a self-contained ` ```html title="..." ` fence follows the JSON. Paste that fence **verbatim** into the presentation; do not alter its SVG, script, colors, questions, or `fill-comment` protocol. Engine chatter goes to stderr, so stdout remains machine-readable. Failures have the same telemetry header, structured error JSON, and nonzero status.

Use professional 山海 engineering language. Distinguish observed evidence from pending matching. Never call yourself “产品经理”.

## Actions

### Three visual investigations

- `alarm-trace [alarm text]`: trace one SER alarm through GHCX, board, cabinet terminal, cable/core, and field terminal. Options: `--host S2DCC`, `--text <canonical alarm>`, `--depth 32`. A positional alarm overrides `--text`. Header: `DC-KNOWLEDGE`; its path also loads `Drawing_Recognition`.
- `circuit-logic [query]`: query schematic electrical circuits or a named regulation table. Options: `--sheet 73084-042`, positional query, `--table <table>`, `--section electrical_circuits`, `--filter <case-insensitive evidence filter>`, `--limit 50`, `--offset 0`. `--table breaker_plates` routes the positional query to `query_cabinet_wiring_and_scd`; otherwise the query/`--sheet` selects `get_schematic_circuit_logic`. The default drawing source is the DC repository's built-in `drawing_contracts`; an explicit `--drawing-root`/`DRAWING_RECOGNITION_ROOT` overrides it without forcing another checkout. Full records are restored only from each row's own `sheet_id`, `kind`, and original `index`; the SVG follows every returned edge and never inserts bypass wires or borrows a coil from another record. A table query with both a positional query and `--filter` intersects them before pagination; a single condition preserves Station's `total`/`next_offset`. Breaker-plate rows preserve their query, table/row source and clickable questions. Header: `DRAWING-KB`.
- `breaker-diag`: load and analyze a real COMTRADE record. Options: `--record n5021|puer581|mawo283|hechi` (default `n5021` when `--cfg` is absent), `--cfg <explicit CFG>`, `--bay <bay>`, `--i-channels 9,10,11`, `--u-channels 1,2,3`, `--ct-ratio 2500`, `--win-ms 80`, `--seg 0`. `--record` and `--cfg` are mutually exclusive. An explicit CFG never resolves through the registered record map: identity comes from `cfg_path.stem` plus the file's own station/recorder ID, and default CT ratios always come from its selected current channels. Mapping priority is explicit channels, a matching complete group for exact/canonical `--bay`, then independently unique current and voltage A/B/C groups in the file (including a bus PT group in another bay). The output bay is the validated `--bay`, otherwise it comes from the first selected current channel, station, recorder ID, or CFG filename. Multiple or incomplete candidates fail with the candidate bays and channel tuples. Output identity, station, rec ID, channels, mapping source, and ratios are preserved. Direct detector times are shifted once onto the record-global waveform axis using the actual segment start; process/sequence output remains whole-record. Output includes actual downsampled time/current arrays and min/max envelope samples, never synthesized sine waves. Upstream restrike evidence is flattened from `det.phases[*].evidence`; there is no assumed upstream `restrikes` field. Header: `PROJECT-DC`.

Append `--emit-html` to any of these three actions for interactive SVG/HTML. Click, Enter, or Space on cabinets, terminals, sheets, contacts/plates, and breaker panels posts a question to the desktop comment composer.

### Six direct Station methods

These call `ghcx_decoded.mcp_server.data.Station` directly, then close it. They use only the DC repository's own `drawing_contracts`; a separate Drawing_Recognition checkout is not required. Header: `DC-KNOWLEDGE`.

- `resolve-station-entity <query>` → `resolve_station_entity(query, limit, offset)`.
- `trace-end-to-end-chain <query>` → `trace_end_to_end_chain(query=..., limit=3, offset=0, section='summary')`.
- `inspect-ghcx-logic-and-vterm <query>` → `inspect_ghcx_logic_and_vterm(query=..., section='blocks', depth=1, limit=5, offset=0)`.
- `get-schematic-circuit-logic <query>` → `get_schematic_circuit_logic(query, filter='', section=..., limit=..., offset=...)`. Uses `--sheet` if query is omitted.
- `query-equipment-protection-matrix <query>` → `query_equipment_protection_matrix(query, limit=..., offset=...)`.
- `query-cabinet-wiring-and-scd <query>` → `query_cabinet_wiring_and_scd(query=..., table='all', limit=..., offset=...)`; select another table with `--table`.

Relevant common options are `--filter`, `--section`, `--limit`, and `--offset`. These actions return evidence JSON, not a visual fence.

### Raw drawing logic

`drawing-logic` reads `board_index.json` by default and returns the selected sheet/section with row-level file/index evidence. Use `--sheet`, `--section`, `--filter`, `--limit`, and `--offset`. Alternatively, `--input <path>` reads a standalone pure-logic JSON or a board index. `--emit-html` renders the same actual circuit evidence as `circuit-logic`.

## Repository roots and checkout

Explicit flags win over environment variables:

| Repository | Flag | Environment |
|---|---|---|
| DC-knowledge | `--dc-root` | `DC_KNOWLEDGE_ROOT` |
| Drawing_Recognition | `--drawing-root` | `DRAWING_RECOGNITION_ROOT` |
| ProjectDC | `--project-root` | `PROJECT_DC_ROOT` |
| checkout cache | `--cache-dir` | `SHANHAI_CACHE_DIR` |

Otherwise the script locates existing cwd/ancestor, adjacent `.scratch-*`, script-relative, and cache checkouts. If absent, it invokes the single executable named by `MULTICA_CLI_PATH` as argv (never `shlex.split` or a shell) with `repo checkout https://github.com/AstralSolipsism/<Repo>`, uses the checkout directory returned by the CLI, then falls back to `gh repo clone AstralSolipsism/<Repo> <cache>/<Repo> -- --depth 1`. The default cache is `.shanhai-cache` inside the current task working directory, not a user-home directory rejected by the daemon.

## ProjectDC dependency preflight

ProjectDC transitively requires **NumPy + PyWavelets**; sequence analysis additionally requires **SciPy + matplotlib**. Run its pre-provisioned environment when the system Python lacks them, for example:

```bash
/path/to/projectdc-venv/bin/python <skill_dir>/scripts/shanhai_query.py breaker-diag --record n5021 --project-root /path/to/ProjectDC --emit-html
```

A missing dependency produces an actionable error. Never fake numerical results or substitute a different diagnosis algorithm.

## Evidence and pending semantics

- `EXACT_MATCH` means the software channel is tied to a reviewed drawing terminal. A/B screen arrays are separate physical matches; preserve both. `PENDING`, missing terminals, `possible_condition`, or `trace_truncated` are limitations to state, not facts to fill in.
- GHCX chain text and page names are evidence. If OR/threshold blocks are absent from a returned chain, the visual marks them pending rather than claiming they fired.
- Circuit labels, loop numbers, contacts, expressions, nodes, edges, `human_story`, sheet number, drawing number, and cabinet tag come from returned records. Generic `+KM/701`, fuse, NO/NC, plate, and coil notation is explicitly a drawing legend; it never overrides actual sheet bus/terminal values.
- Breaker phase `off_ms`, evidence `t_ms`, secondary `amp`, `pulse_width_ms`, CT ratio, computed primary amperes, process verdict, action times, rule lineage, and actual sample envelopes remain separate evidence fields.

## Verified real examples

```bash
# SF6: S2DCC; EVENTS2_6.ghcx / EVENTIN_3.ghcx; DBI -H2.12 X1:10 input 9;
# =20BL00+CI1 -X212:13, common -X212:1 / 701;
# =22B04-R5-W351 core 2 -> =22B04-R5.J:X:4 (A screen; preserve B separately).
python3 <skill_dir>/scripts/shanhai_query.py alarm-trace --emit-html

# 73084-042: 500kV站用变风冷控制箱回路图六,
# drawing 40-BA07271Z-D02054-041, cabinet =20T10.CO.
# Records include PWR-501 and actual NO/NC conditional branches; 32 total.
python3 <skill_dir>/scripts/shanhai_query.py circuit-logic --sheet 73084-042 --filter DI-01 --emit-html

# Breaker plates use the same positional query through to the matching regulation rows.
python3 <skill_dir>/scripts/shanhai_query.py circuit-logic 空开 --table breaker_plates --emit-html

# Raw standalone pure logic is also accepted.
python3 <skill_dir>/scripts/shanhai_query.py drawing-logic \
  --input /path/to/73084-042_pure_logic.json --sheet 73084-042 --emit-html

# n5021: global off 120.4 ms; A/B/C off 120.4/117.2/122.6 ms.
# B restrike: 127.0 ms, 0.9879 A secondary × 2500 ≈ 2470 A primary,
# strong pulse, width 0.8 ms. Process verdict 单次分闸; action 139.8 ms.
python3 <skill_dir>/scripts/shanhai_query.py breaker-diag --record n5021 --emit-html
```

Always use the newly returned values in the response; the examples document known evidence, not a license to skip the query.
