import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import xml.etree.ElementTree as ET

HERE = Path(__file__).resolve()
SCRIPT = HERE.parent / "shanhai-electrical-logic" / "scripts" / "shanhai_query.py"
FIXTURES = HERE.parent / "fixtures"
spec = importlib.util.spec_from_file_location("shanhai_query", SCRIPT)
shanhai = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shanhai)


def fixture(name):
    with (FIXTURES / name).open(encoding="utf-8") as stream:
        return json.load(stream)


def svg_of(fragment):
    match = re.search(r"<svg\b[\s\S]*?</svg>", fragment)
    if not match:
        raise AssertionError("renderer did not produce SVG")
    return match.group(0)


class RendererTests(unittest.TestCase):
    def assert_visual_contract(self, fragment):
        svg = svg_of(fragment)
        ET.fromstring(svg)
        self.assertIn('viewBox="0 0 1200 220"', svg)
        self.assertIn("出处溯源", svg)
        for forbidden in (
            "data-question=", "role=\"button\"", "tabindex=", "<script",
            "postMessage", "fill-comment", "addEventListener", "cursor:pointer",
            "cursor: pointer", "event.key", "<iframe", " src=", " href=",
            "border-radius", "SHANHAI-ENGINE",
        ):
            self.assertNotIn(forbidden, fragment)
        self.assertNotRegex(svg, r"\brx=")
        for color in ("#F6F9FE", "#0F2D6B", "#14449E", "#2368F0", "#1BA3E8", "#5CD0FF", "#E08600"):
            self.assertIn(color, fragment)

    def test_definition_ids_are_content_namespaced(self):
        first = svg_of(shanhai.render_circuit(fixture("circuit.json")))
        changed = fixture("circuit.json")
        changed["rows"] = [changed["rows"][1]]
        second = svg_of(shanhai.render_circuit(changed))
        first_ids = set(re.findall(r'\bid="([^"]+)"', first))
        second_ids = set(re.findall(r'\bid="([^"]+)"', second))
        self.assertTrue(first_ids)
        self.assertTrue(second_ids)
        self.assertFalse(first_ids & second_ids)

    def test_alarm_renderer_preserves_real_physical_chain(self):
        data = fixture("alarm.json")
        fragment = shanhai.render_alarm(data)
        self.assert_visual_contract(fragment)
        for evidence in (
            "EVENTIN_3.ghcx", "Unpack32", "Enable", "OR/threshold: 待核",
            "DBI", "X1:10", "开入 9", "=20BL00+CI1", "-X212:13",
            "-X212:1", "701", "=22B04-R5-W351", "core 2", "=22B04-R5.J:X:4",
            "=20BL00+CI2", "EXACT_MATCH",
        ):
            self.assertIn(evidence, fragment)
        self.assertEqual(fragment, shanhai.render_alarm(data))

    def test_alarm_marks_multi_candidate_scd_as_pending(self):
        data = fixture("alarm.json")
        data["scd_search"] = {"query": "SF6压力低0.3MPa告警", "table": "scd", "total": 84, "rows": []}
        fragment = shanhai.render_alarm(data)
        self.assertIn("SCD scd", fragment)
        self.assertIn("84 候选", fragment)
        self.assertIn("精确映射待核", fragment)

    def test_alarm_renderer_uses_every_chain_and_never_invents_board_pins(self):
        data = fixture("alarm.json")
        second = json.loads(json.dumps(data["chains"][0]))
        second["signal"] = "EVENTS2_6_99"
        second["hardware_terminals"] = [dict(second["hardware_terminals"][0], board_pin="X9:9")]
        data["chains"].append(second)
        fragment = shanhai.render_alarm(data)
        self.assertIn("EVENTS2_6_99", fragment)
        self.assertIn("X9:9", fragment)

        empty = fixture("alarm.json")
        empty["chains"] = [{"physical": {}, "hardware_terminals": []}]
        fragment = shanhai.render_alarm(empty)
        self.assertIn("PENDING", fragment)
        self.assertIn("hardware_terminals", fragment)
        self.assertIn("为空", fragment)
        for fabricated in ("X1:10", "-H2.12", "=20BL00+CI1", "=22B04-R5.J:X:4"):
            self.assertNotIn(fabricated, fragment)

    def test_circuit_renderer_uses_actual_contacts_and_sheet_evidence(self):
        data = fixture("circuit.json")
        fragment = shanhai.render_circuit(data)
        self.assert_visual_contract(fragment)
        for evidence in (
            "73084-042", "500kV站用变风冷控制箱回路图六", "40-BA07271Z-D02054-041",
            "=20T10.CO", "-Q1(54-53 NC)", "-Q1(98-97 NO)", "-K6(34-33 NO)",
            "-KM1(62-61 NC)", "301+", "301-", "AZ:I0.0", "303", "3 支路",
        ):
            self.assertIn(evidence, fragment)
        self.assertNotIn("-KC1", fragment)
        self.assertNotIn("AZ:Q0.0", fragment)
        self.assertNotIn("human_story", fragment)
        self.assertEqual(fragment, shanhai.render_circuit(data))

    def test_circuit_or_requires_a_shared_join(self):
        cases = [
            ([('A', 'B')], 0),
            ([('A', 'B'), ('C', 'D')], 0),
            ([('A', 'B'), ('C', 'B')], 1),
        ]
        for pairs, expected_or in cases:
            with self.subTest(pairs=pairs):
                nodes = list(dict.fromkeys(node for pair in pairs for node in pair))
                edges = [{"from": source, "to": target, "via": f"{source}-{target}"} for source, target in pairs]
                fragment = shanhai.render_circuit({"rows": [{"record": {"id": "JOIN", "nodes": nodes, "edges": edges}}]})
                self.assertEqual(fragment.count(">OR</text>"), expected_or)
                if len({target for _, target in pairs}) > 1:
                    self.assertIn(">B</text>", fragment)
                    self.assertIn(">D</text>", fragment)

    def test_circuit_renderer_keeps_coil_and_output_in_the_same_record(self):
        data = fixture("circuit.json")
        data["rows"] = [data["rows"][1]]
        fragment = shanhai.render_circuit(data)
        for evidence in ("AZ:Q0.0", "-KC1(14-13)", "402", "401+", "401-"):
            self.assertIn(evidence, fragment)
        self.assertNotIn("AZ:I0.0", fragment)
        self.assertNotIn("-K6", fragment)

    def test_circuit_renderer_empty_or_unmapped_evidence_stays_pending(self):
        empty = shanhai.render_circuit({"rows": []})
        self.assertIn("拓扑待核", empty)
        self.assertIn("PENDING", empty)
        self.assertNotIn("FUSE", empty)
        self.assertNotIn("data-contact=", empty)
        unmapped = shanhai.render_circuit({"rows": [{"record": {"id": "PLATE-1", "kind": "unmapped_record", "values": ["QF1", "1#DC220V总电源"]}}]})
        self.assertIn("拓扑待核", unmapped)
        self.assertIn("PLATE-1", unmapped)
        self.assertIn("QF1", unmapped)
        self.assertNotIn("data-contact=", unmapped)

    def test_breaker_plate_query_renders_matching_rows_statically(self):
        data = {
            "query": "空开",
            "total": 1,
            "returned": 1,
            "rows": [{
                "table": "breaker_plates",
                "record": {
                    "kind": "breaker_plate",
                    "source": {"table_id": "表5-3-1", "table_title": "表5-3-1 测试压板表", "row": 3},
                    "cabinets": [{"name": "极1低端换流器换流阀控制屏一", "design_id": "=21U21+VBE1"}],
                    "values": ["QF1", "1#DC220V总电源", "直流空开", "合闸"],
                },
            }],
        }
        fragment = shanhai.render_circuit(data)
        self.assert_visual_contract(fragment)
        for evidence in ("空开", "breaker_plates", "表5-3-1", "QF1", "1#DC220V总电源", "合闸"):
            self.assertIn(evidence, fragment)
        self.assertNotIn("73084-042", fragment)
        self.assertNotIn("PWR-501", fragment)

    def test_breaker_renderer_uses_real_samples_and_n5021_evidence(self):
        data = fixture("breaker.json")
        data["record"] = "n5021"
        fragment = shanhai.render_breaker(data)
        self.assert_visual_contract(fragment)
        for evidence in (
            "off 120.4ms", "off 117.2ms", "off 122.6ms", "127.0ms",
            "2470A", "0.8ms", "同期性差 5.4ms", "单次分闸", "139.8ms",
            "重击穿/重燃", "polyline", "实际录波包络",
        ):
            self.assertIn(evidence, fragment)
        self.assertNotIn("<path id=\"synthetic", fragment)
        self.assertEqual(fragment, shanhai.render_breaker(data))

    def test_all_three_fences_contain_only_one_static_block(self):
        cases = (
            ("alarm-trace", fixture("alarm.json")),
            ("circuit-logic", fixture("circuit.json")),
            ("breaker-diag", fixture("breaker.json")),
        )
        for action, data in cases:
            with self.subTest(action=action):
                output = shanhai.format_output(action, data, emit_html=True)
                self.assertTrue(output.startswith('```html title="'))
                self.assertTrue(output.endswith("```"))
                self.assertEqual(output.count("```"), 2)
                self.assert_visual_contract(output)
                self.assertIsInstance(json.loads(shanhai.format_output(action, data)), dict)


class CliAndSchemaTests(unittest.TestCase):
    def test_json_normalization_rejects_nan_and_unpacks_array_scalars(self):
        class Scalar:
            def item(self):
                return 117.2

        class Array:
            def tolist(self):
                return [Scalar(), 127.0]

        normalized = shanhai.normalize({"phase": Array()})
        self.assertEqual(normalized, {"phase": [117.2, 127.0]})
        encoded = json.dumps(normalized, allow_nan=False)
        self.assertEqual(encoded, '{"phase": [117.2, 127.0]}')
        with self.assertRaisesRegex(ValueError, "non-finite"):
            shanhai.normalize(float("nan"))

    def test_error_is_one_clean_json_document(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            status = shanhai.main(["alarm-trace", "--dc-root", "/definitely/missing"])
        self.assertEqual(status, 1)
        payload = json.loads(stdout.getvalue())
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["error"]["type"], "RuntimeError")
        self.assertNotIn("SHANHAI-ENGINE", stdout.getvalue())
        self.assertIn("RuntimeError", stderr.getvalue())

    def test_parse_error_is_structured_json(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            status = shanhai.main(["breaker-diag", "--seg", "not-a-number"])
        self.assertEqual(status, 1)
        payload = json.loads(stdout.getvalue())
        self.assertFalse(payload["ok"])
        self.assertIn("not-a-number", payload["error"]["message"])

    def test_auto_root_resolution_finds_cwd_checkout_without_network(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            marker = root / "checkout" / "DC-knowledge" / "ghcx_decoded" / "mcp_server" / "data.py"
            marker.parent.mkdir(parents=True)
            marker.write_text("# test marker\n", encoding="utf-8")
            with mock.patch.object(shanhai.Path, "cwd", return_value=root / "checkout"):
                resolved = shanhai.resolve_root("dc", cache_dir=root / "empty-cache", checkout=False)
            self.assertEqual(resolved, root / "checkout" / "DC-knowledge")

    def test_standalone_and_board_index_drawing_inputs(self):
        pure_path = FIXTURES / "73084-042_pure_logic.json"
        with tempfile.TemporaryDirectory() as temporary:
            board_path = Path(temporary) / "board_index.json"
            board_path.write_text(json.dumps({"sheets": {"73084-042": fixture("73084-042_pure_logic.json")}}), encoding="utf-8")
            for input_path in (pure_path, board_path):
                with self.subTest(input=input_path.name):
                    args = shanhai.parser().parse_args(["drawing-logic", "--drawing-root", str(FIXTURES), "--input", str(input_path), "--limit", "1"])
                    result = shanhai.dispatch(args)
                    self.assertEqual(result["total"], 3)
                    self.assertEqual(result["returned"], 1)
                    self.assertEqual(result["rows"][0]["record"]["id"], "PWR-501")
                    self.assertEqual(result["drawing_metadata"]["cabinet_tag"], "=20T10.CO")
    def test_default_cache_stays_inside_task_directory(self):
        with tempfile.TemporaryDirectory() as temporary:
            task = Path(temporary) / "task"
            with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(shanhai.Path, "cwd", return_value=task), mock.patch.object(shanhai, "_root_candidates", return_value=[]), mock.patch.object(shanhai, "_checkout", side_effect=lambda _, cache: cache):
                resolved = shanhai.resolve_root("dc")
            self.assertEqual(resolved, task / ".shanhai-cache")

    def test_checkout_uses_single_cli_path_and_returned_directory(self):
        with tempfile.TemporaryDirectory() as temporary:
            cache = Path(temporary) / "task-cache"
            destination = cache / "returned" / "DC-knowledge"
            marker = destination / "ghcx_decoded" / "mcp_server" / "data.py"
            marker.parent.mkdir(parents=True)
            marker.write_text("# test marker\n", encoding="utf-8")
            cli = "/opt/Multica CLI/multica"
            completed = subprocess.CompletedProcess(args=[], returncode=0, stdout=f"{destination}\nChecked out\n", stderr="")
            with mock.patch.dict(os.environ, {"MULTICA_CLI_PATH": cli}), mock.patch.object(shanhai.subprocess, "run", return_value=completed) as run:
                resolved = shanhai._checkout("dc", cache)
            self.assertEqual(resolved, destination.resolve())
            self.assertEqual(run.call_args.args[0][:4], [cli, "repo", "checkout", "https://github.com/AstralSolipsism/DC-knowledge"])
            self.assertEqual(run.call_args.kwargs["cwd"], cache)
    def test_filtered_drawing_rows_keep_original_evidence_index(self):
        source = fixture("73084-042_pure_logic.json")
        source["electrical_circuits"] = [{"id": "K6" if index == 11 else f"R{index}"} for index in range(13)]
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "logic.json"
            path.write_text(json.dumps(source), encoding="utf-8")
            args = shanhai.parser().parse_args(["drawing-logic", "--input", str(path), "--filter", "K6"])
            result = shanhai.dispatch(args)
        self.assertEqual(result["total"], 1)
        self.assertEqual(result["rows"][0]["index"], 11)
        self.assertEqual(result["rows"][0]["evidence"]["index"], 11)
    def test_custom_cfg_requires_its_own_channel_mapping(self):
        with tempfile.TemporaryDirectory() as temporary:
            cfg = Path(temporary) / "external.cfg"
            cfg.write_text("custom", encoding="utf-8")
            args = shanhai.parser().parse_args(["breaker-diag", "--cfg", str(cfg)])
            modules = {name: mock.Mock() for name in ("comtrade_reader", "process_reconstruct", "restrike_detector", "sequence_analyzer", "digital_gate")}
            modules["comtrade_reader"].load_cfg.return_value = {"rec_id": "unknown-external", "station": "External", "analogs": [], "rates": [(1000.0, 1)]}
            modules["digital_gate"].bay_key.side_effect = lambda value: value
            with mock.patch.object(shanhai, "resolve_root", return_value=Path("/project")), mock.patch.dict(sys.modules, modules), mock.patch.object(shanhai, "_bay_channel_groups", return_value=[]):
                with self.assertRaisesRegex(RuntimeError, "cannot resolve a unique A/B/C mapping"):
                    shanhai.dispatch(args)
            conflicting = shanhai.parser().parse_args(["breaker-diag", "--record", "n5021", "--cfg", str(cfg)])
            with mock.patch.object(shanhai, "resolve_root", return_value=Path("/project")):
                with self.assertRaisesRegex(ValueError, "mutually exclusive"):
                    shanhai.dispatch(conflicting)

    def test_recording_time_shift_aligns_events_without_scaling_durations(self):
        shifted = shanhai._recording_times({"phases": {"B": {"off_ms": 117.2, "evidence": [{"t_ms": 127.0, "pulse_width_ms": 0.8}]}}, "global_off_ms": 120.4}, 501.0)
        self.assertEqual(shifted["phases"]["B"]["off_ms"], 618.2)
        self.assertEqual(shifted["phases"]["B"]["evidence"][0]["t_ms"], 628.0)
        self.assertEqual(shifted["phases"]["B"]["evidence"][0]["pulse_width_ms"], 0.8)
        self.assertEqual(shifted["global_off_ms"], 621.4)
    def test_breaker_window_clamps_to_actual_segment_bounds(self):
        waveforms = {"A": {"t_us": [501000, 700000, 970000]}}
        data = {"segment_start_us": 501000, "segment_end_us": 970000}
        self.assertEqual(shanhai._breaker_display_window(data, {"A": {"off_ms": 559.0}, "B": {"off_ms": 749.0}, "C": {"off_ms": 629.0}}, [], waveforms), (501.0, 970.0))
    def test_external_cfg_mapping_uses_file_identity_bay_channels_and_ratios(self):
        args = shanhai.parser().parse_args(["breaker-diag", "--cfg", "/tmp/custom.cfg", "--bay", "BAY"])
        analogs = [
            *[{"an": channel, "id": f"BAY电流{phase}", "unit": "A", "primary": 2500, "secondary": 1} for channel, phase in zip((9, 10, 11), "ABC")],
            *[{"an": channel, "id": f"BAY电压{phase}", "unit": "V", "primary": 525000, "secondary": 100} for channel, phase in zip((1, 2, 3), "ABC")],
        ]
        with mock.patch.object(shanhai, "_bay_channel_groups", side_effect=[[("BAY", (9, 10, 11))], [("BAY", (1, 2, 3))]]):
            mapping = shanhai._resolve_breaker_mapping(args, Path("/tmp/custom.cfg"), {"analogs": analogs})
        self.assertEqual(mapping["record"], "custom")
        self.assertEqual(mapping["bay"], "BAY")
        self.assertEqual(mapping["i_channels"], (9, 10, 11))
        self.assertEqual(mapping["u_channels"], (1, 2, 3))
        self.assertEqual(mapping["ratios"], {"A": 2500.0, "B": 2500.0, "C": 2500.0})
        self.assertEqual(mapping["mapping_source"], "cfg")

    def test_external_cfg_explicit_channels_do_not_require_bay(self):
        args = shanhai.parser().parse_args(["breaker-diag", "--cfg", "/tmp/custom.cfg", "--i-channels", "9,10,11", "--u-channels", "1,2,3"])
        analogs = [
            *[{"an": channel, "id": f"BAY电流{phase}", "unit": "A", "primary": 2500, "secondary": 1} for channel, phase in zip((9, 10, 11), "ABC")],
            *[{"an": channel, "id": f"BAY电压{phase}", "unit": "V", "primary": 525000, "secondary": 100} for channel, phase in zip((1, 2, 3), "ABC")],
        ]
        modules = {"digital_gate": mock.Mock(bay_key=lambda value: value)}
        with mock.patch.dict(sys.modules, modules), mock.patch.object(shanhai, "_bay_channel_groups", return_value=[]):
            mapping = shanhai._resolve_breaker_mapping(args, Path("/tmp/custom.cfg"), {"analogs": analogs})
        self.assertEqual(mapping["record"], "custom")
        self.assertEqual(mapping["bay"], "BAY电流A")
        self.assertEqual(mapping["i_channels"], (9, 10, 11))
        self.assertEqual(mapping["u_channels"], (1, 2, 3))
        self.assertEqual(mapping["ratios"], {"A": 2500.0, "B": 2500.0, "C": 2500.0})

        modules["digital_gate"].bay_key = lambda _value: ""
        with mock.patch.dict(sys.modules, modules), mock.patch.object(shanhai, "_bay_channel_groups", return_value=[]):
            fallback = shanhai._resolve_breaker_mapping(args, Path("/tmp/custom.cfg"), {"analogs": analogs, "station": "External station"})
        self.assertEqual(fallback["bay"], "External station")

    def test_external_cfg_unique_group_and_ambiguous_candidates(self):
        args = shanhai.parser().parse_args(["breaker-diag", "--cfg", "/tmp/unique.cfg"])
        analogs = [
            *[{"an": channel, "id": f"BAY电流{phase}", "unit": "A", "primary": 750, "secondary": 1} for channel, phase in zip((9, 10, 11), "ABC")],
            *[{"an": channel, "id": f"BAY电压{phase}", "unit": "V", "primary": 525000, "secondary": 100} for channel, phase in zip((1, 2, 3), "ABC")],
        ]
        modules = {"digital_gate": mock.Mock(bay_key=lambda _value: "BAY")}
        with mock.patch.dict(sys.modules, modules), mock.patch.object(shanhai, "_bay_channel_groups", side_effect=[[("BAY", (9, 10, 11))], [("BAY", (1, 2, 3))]]):
            mapping = shanhai._resolve_breaker_mapping(args, Path("/tmp/unique.cfg"), {"analogs": analogs})
        self.assertEqual(mapping["bay"], "BAY")
        self.assertEqual(mapping["i_channels"], (9, 10, 11))
        ambiguous = shanhai.parser().parse_args(["breaker-diag", "--cfg", "/tmp/ambiguous.cfg"])
        with mock.patch.object(shanhai, "_bay_channel_groups", side_effect=[[("BAY_A", (9, 10, 11)), ("BAY_B", (13, 14, 15))], [("BAY_A", (1, 2, 3))]]):
            with self.assertRaisesRegex(RuntimeError, "BAY_B"):
                shanhai._resolve_breaker_mapping(ambiguous, Path("/tmp/ambiguous.cfg"), {"analogs": analogs})

    def test_external_cfg_selects_unique_current_and_voltage_groups_independently(self):
        args = shanhai.parser().parse_args(["breaker-diag", "--cfg", "/tmp/gui-kai.cfg"])
        analogs = [
            *[{"an": channel, "id": f"桂凯线电流{phase}", "unit": "A", "primary": 750, "secondary": 1} for channel, phase in zip((9, 10, 11), "ABC")],
            *[{"an": channel, "id": f"母线电压{phase}", "unit": "V", "primary": 525000, "secondary": 100} for channel, phase in zip((33, 34, 35), "ABC")],
        ]
        modules = {"digital_gate": mock.Mock(bay_key=lambda _value: "桂凯线")}
        with mock.patch.dict(sys.modules, modules), mock.patch.object(shanhai, "_bay_channel_groups", side_effect=[[("桂凯线", (9, 10, 11))], [("母线", (33, 34, 35))]]):
            mapping = shanhai._resolve_breaker_mapping(args, Path("/tmp/gui-kai.cfg"), {"analogs": analogs})
        self.assertEqual(mapping["bay"], "桂凯线")
        self.assertEqual(mapping["i_channels"], (9, 10, 11))
        self.assertEqual(mapping["u_channels"], (33, 34, 35))

        args_with_bay = shanhai.parser().parse_args(["breaker-diag", "--cfg", "/tmp/gui-kai.cfg", "--bay", "桂凯线"])
        with mock.patch.dict(sys.modules, modules), mock.patch.object(shanhai, "_bay_channel_groups", side_effect=[[("桂凯线", (9, 10, 11))], [("母线", (33, 34, 35))]]):
            mapping = shanhai._resolve_breaker_mapping(args_with_bay, Path("/tmp/gui-kai.cfg"), {"analogs": analogs})
        self.assertEqual(mapping["bay"], "桂凯线")
        self.assertEqual(mapping["u_channels"], (33, 34, 35))

        with mock.patch.dict(sys.modules, modules), mock.patch.object(shanhai, "_bay_channel_groups", side_effect=[[("桂凯线", (9, 10, 11))], [("母线", (33, 34, 35)), ("第二组母线", (37, 38, 39))]]):
            with self.assertRaisesRegex(RuntimeError, "第二组母线"):
                shanhai._resolve_breaker_mapping(args_with_bay, Path("/tmp/gui-kai.cfg"), {"analogs": analogs})


class FakeStation:
    def __init__(self):
        self.calls = []
        self.closed = False
        self.sheets = {}

    def _result(self, name, *args, **kwargs):
        self.calls.append((name, args, kwargs))
        return {"query": "Q", "total": 1, "rows": [{"method": name}]}

    def resolve_station_entity(self, *args, **kwargs):
        return self._result("resolve_station_entity", *args, **kwargs)

    def trace_end_to_end_chain(self, *args, **kwargs):
        return self._result("trace_end_to_end_chain", *args, **kwargs)

    def inspect_ghcx_logic_and_vterm(self, *args, **kwargs):
        return self._result("inspect_ghcx_logic_and_vterm", *args, **kwargs)

    def get_schematic_circuit_logic(self, *args, **kwargs):
        return self._result("get_schematic_circuit_logic", *args, **kwargs)

    def query_equipment_protection_matrix(self, *args, **kwargs):
        return self._result("query_equipment_protection_matrix", *args, **kwargs)

    def query_cabinet_wiring_and_scd(self, *args, **kwargs):
        return self._result("query_cabinet_wiring_and_scd", *args, **kwargs)

    def close(self):
        self.closed = True


class DirectStationTests(unittest.TestCase):
    def test_circuit_defaults_to_embedded_contracts_and_routes_breaker_plates(self):
        station = FakeStation()
        roots = []

        @contextlib.contextmanager
        def open_station(dc, drawing):
            roots.append((dc, drawing))
            yield station

        with mock.patch.object(shanhai, "resolve_root", return_value=Path("/dc")), mock.patch.object(shanhai, "_station", side_effect=open_station):
            args = shanhai.parser().parse_args(["circuit-logic"])
            shanhai._circuit(args)
            self.assertEqual(roots, [(Path("/dc"), Path("/dc/drawing_contracts"))])
            self.assertEqual(station.calls[0][0], "get_schematic_circuit_logic")

            station.calls.clear()
            args = shanhai.parser().parse_args(["circuit-logic", "空开", "--table", "breaker_plates"])
            result = shanhai._circuit(args)
        self.assertEqual(result["query"], "空开")
        self.assertEqual(station.calls, [("query_cabinet_wiring_and_scd", (), {"query": "空开", "table": "breaker_plates", "limit": 50, "offset": 0})])

    def test_breaker_plate_single_filter_keeps_station_pagination(self):
        station = FakeStation()
        rows = [{"table": "breaker_plates", "record": {"kind": "breaker_plate", "values": ["QF2" if index == 21 else "QF1"]}} for index in range(22)]
        calls = []

        def query_table(query, table, limit, offset):
            calls.append({"query": query, "table": table, "limit": limit, "offset": offset})
            selected = rows[offset:offset + limit]
            next_offset = offset + len(selected) if offset + len(selected) < len(rows) else None
            return {"query": query, "total": len(rows), "returned": len(selected), "next_offset": next_offset, "rows": selected}

        station.query_cabinet_wiring_and_scd = query_table

        @contextlib.contextmanager
        def open_station(*_):
            yield station

        with mock.patch.object(shanhai, "resolve_root", return_value=Path("/dc")), mock.patch.object(shanhai, "_station", side_effect=open_station):
            args = shanhai.parser().parse_args(["circuit-logic", "--table", "breaker_plates", "--filter", "表5-3-1", "--limit", "1"])
            result = shanhai._circuit(args)
        self.assertEqual(result["total"], 22)
        self.assertEqual(result["returned"], 1)
        self.assertEqual(result["next_offset"], 1)
        self.assertEqual(calls, [{"query": "表5-3-1", "table": "breaker_plates", "limit": 1, "offset": 0}])

    def test_breaker_plate_dual_filter_intersects_before_pagination(self):
        station = FakeStation()
        rows = [{"table": "breaker_plates", "record": {"kind": "breaker_plate", "values": ["QF2" if index == 21 else "QF1"]}} for index in range(22)]
        calls = []

        def query_table(query, table, limit, offset):
            calls.append({"query": query, "table": table, "limit": limit, "offset": offset})
            selected = rows[offset:offset + limit]
            next_offset = offset + len(selected) if offset + len(selected) < len(rows) else None
            return {"query": query, "total": len(rows), "returned": len(selected), "next_offset": next_offset, "rows": selected}

        station.query_cabinet_wiring_and_scd = query_table

        @contextlib.contextmanager
        def open_station(*_):
            yield station

        with mock.patch.object(shanhai, "resolve_root", return_value=Path("/dc")), mock.patch.object(shanhai, "_station", side_effect=open_station):
            args = shanhai.parser().parse_args(["circuit-logic", "表5-3-1", "--table", "breaker_plates", "--filter", "QF2", "--limit", "1"])
            result = shanhai._circuit(args)
        self.assertEqual(result["total"], 1)
        self.assertEqual(result["returned"], 1)
        self.assertIsNone(result["next_offset"])
        self.assertEqual(result["rows"][0]["record"]["values"], ["QF2"])
        self.assertEqual(calls, [{"query": "表5-3-1", "table": "breaker_plates", "limit": 50, "offset": 0}])

    def test_positional_sheet_metadata_follows_first_hit(self):
        station = FakeStation()
        station.sheets = {
            "73028-001": {
                "drawing_metadata": {"sheet_id": "73028-001"},
                "devices": [{"id": "DEVICE-001"}],
                "electrical_circuits": [{"id": "ALARM-1"}],
            },
            "73084-042": {"drawing_metadata": {"sheet_id": "73084-042"}, "electrical_circuits": [{"id": "DI-01"}]},
        }

        def get_logic(query, **kwargs):
            self.assertEqual(query, "73028-001")
            self.assertEqual(kwargs["section"], "devices")
            return {"rows": [{"sheet_id": query, "kind": "devices", "index": 0, "record": station.sheets[query]["devices"][0]}]}

        station.get_schematic_circuit_logic = get_logic

        @contextlib.contextmanager
        def open_station(*_):
            yield station

        with mock.patch.object(shanhai, "resolve_root", return_value=Path("/dc")), mock.patch.object(shanhai, "_station", side_effect=open_station):
            args = shanhai.parser().parse_args(["circuit-logic", "73028-001", "--section", "devices", "--limit", "1"])
            result = shanhai._circuit(args)
        self.assertEqual(result["drawing_metadata"]["sheet_id"], "73028-001")
        self.assertEqual(result["rows"][0]["record"]["id"], "DEVICE-001")
        self.assertNotEqual(result["rows"][0]["record"]["id"], "ALARM-1")
        self.assertTrue(result["rows"][0]["record_complete"])

    def test_circuit_completion_uses_each_row_sheet_kind_and_index(self):
        station = FakeStation()
        station.sheets = {
            "73028-003": {
                "drawing_metadata": {"sheet_id": "73028-003"},
                "electrical_circuits": [{"id": "DOC-003-LAYOUT", "name": "73028-003 屏面布置"}],
            },
            "73040-003": {
                "drawing_metadata": {"sheet_id": "73040-003"},
                "electrical_circuits": [{"id": "OTHER"}, {"id": "DOC-003-LAYOUT", "name": "73040-003 屏柜布置"}],
            },
        }
        station.get_schematic_circuit_logic = lambda *_args, **_kwargs: {"rows": [
            {"sheet_id": "73028-003", "kind": "electrical_circuits", "index": 0, "record": {"id": "DOC-003-LAYOUT"}},
            {"sheet_id": "73040-003", "kind": "electrical_circuits", "index": 1, "record": {"id": "DOC-003-LAYOUT"}},
        ]}

        @contextlib.contextmanager
        def open_station(*_):
            yield station

        with mock.patch.object(shanhai, "resolve_root", return_value=Path("/dc")), mock.patch.object(shanhai, "_station", side_effect=open_station):
            args = shanhai.parser().parse_args(["circuit-logic", "屏", "--filter", "DOC-003-LAYOUT"])
            result = shanhai._circuit(args)
        self.assertEqual([row["record"]["name"] for row in result["rows"]], ["73028-003 屏面布置", "73040-003 屏柜布置"])
        self.assertEqual(result["drawing_metadata"]["sheet_id"], "73028-003")

    def test_all_six_methods_use_exact_api_and_close(self):
        expected = {
            "resolve-station-entity": ("resolve_station_entity", ("Q", 50, 0), {}),
            "trace-end-to-end-chain": ("trace_end_to_end_chain", (), {"query": "Q", "limit": 3, "offset": 0, "section": "summary"}),
            "inspect-ghcx-logic-and-vterm": ("inspect_ghcx_logic_and_vterm", (), {"query": "Q", "section": "blocks", "depth": 1, "limit": 5, "offset": 0}),
            "get-schematic-circuit-logic": ("get_schematic_circuit_logic", ("Q",), {"filter": "", "section": "electrical_circuits", "limit": 50, "offset": 0}),
            "query-equipment-protection-matrix": ("query_equipment_protection_matrix", ("Q",), {"limit": 50, "offset": 0}),
            "query-cabinet-wiring-and-scd": ("query_cabinet_wiring_and_scd", (), {"query": "Q", "table": "all", "limit": 50, "offset": 0}),
        }
        roots = []
        for action, call in expected.items():
            with self.subTest(action=action):
                station = FakeStation()
                args = shanhai.parser().parse_args([action, "Q"])
                def open_station(*call_args):
                    roots.append(call_args)
                    @contextlib.contextmanager
                    def lifecycle():
                        try:
                            yield station
                        finally:
                            station.close()
                    return lifecycle()

                with mock.patch.object(shanhai, "resolve_root", return_value=Path("/dc")), mock.patch.object(shanhai, "_station", side_effect=open_station):
                    result = shanhai.dispatch(args)
                self.assertEqual(roots[-1], (Path("/dc"), Path("/dc/drawing_contracts")))
                self.assertEqual(result["rows"][0]["method"], call[0])
                self.assertEqual(station.calls, [call])
                self.assertTrue(station.closed)
                self.assertEqual(json.loads(shanhai.format_output(action, result))["rows"][0]["method"], call[0])


if __name__ == "__main__":
    unittest.main()
