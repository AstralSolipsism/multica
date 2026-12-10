import contextlib
import importlib.util
import io
import json
from pathlib import Path
import re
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
        ET.fromstring(svg_of(fragment))
        self.assertIn("data-question=", fragment)
        self.assertIn("role=\"button\"", fragment)
        self.assertIn("tabindex=\"0\"", fragment)
        self.assertIn("aria-label=", fragment)
        self.assertEqual(fragment.count("parent.postMessage("), 1)
        self.assertIn("parent.postMessage({__multicaHtmlBlock:1,type:'fill-comment',content:question},'*')", fragment)
        self.assertIn("event.key==='Enter'", fragment)
        self.assertIn("event.key===' '", fragment)
        self.assertNotIn("<iframe", fragment)
        self.assertNotIn(" src=", fragment)
        self.assertNotIn(" href=", fragment)
        self.assertNotIn("border-radius", fragment)
        self.assertNotRegex(svg_of(fragment), r"\brx=")
        for color in ("#F6F9FE", "#0F2D6B", "#14449E", "#2368F0", "#1BA3E8", "#5CD0FF", "#E08600"):
            self.assertIn(color, fragment)

    def test_alarm_renderer_preserves_real_physical_chain(self):
        data = fixture("alarm.json")
        fragment = shanhai.render_alarm(data)
        self.assert_visual_contract(fragment)
        for evidence in (
            "EVENTIN_3.ghcx", "Unpack32", "Enable", "OR/threshold: pending",
            "DBI", "X1:10", "input 9", "=20BL00+CI1", "-X212:13",
            "-X212:1", "701", "=22B04-R5-W351", "core 2", "=22B04-R5.J:X:4",
            "=20BL00+CI2", "EXACT_MATCH",
        ):
            self.assertIn(evidence, fragment)
        self.assertEqual(fragment, shanhai.render_alarm(data))

    def test_circuit_renderer_uses_actual_contacts_and_sheet_evidence(self):
        data = fixture("circuit.json")
        fragment = shanhai.render_circuit(data)
        self.assert_visual_contract(fragment)
        for evidence in (
            "73084-042", "500kV站用变风冷控制箱回路图六", "40-BA07271Z-D02054-041",
            "=20T10.CO", "-Q1(54-53 NC)", "-Q1(98-97 NO)", "-K6(34-33 NO)",
            "AZ:I0.0", "BRANCH 3", "导通表达式", "human_story", "COIL / OUTPUT",
        ):
            self.assertIn(evidence, fragment)
        self.assertIn("PWR-501", json.dumps(data, ensure_ascii=False))
        self.assertEqual(fragment, shanhai.render_circuit(data))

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

    def test_all_three_fences_follow_strict_json(self):
        cases = (
            ("alarm-trace", fixture("alarm.json")),
            ("circuit-logic", fixture("circuit.json")),
            ("breaker-diag", fixture("breaker.json")),
        )
        for action, data in cases:
            with self.subTest(action=action):
                output = shanhai.format_output(action, data, emit_html=True)
                header, remainder = output.split("\n", 1)
                self.assertTrue(header.startswith(f"[SHANHAI-ENGINE:{shanhai.ENGINES[action]}] {{"))
                envelope = json.loads(header.split("] ", 1)[1])
                self.assertEqual(set(envelope), {"action", "targets", "sheets", "terminals", "summary"})
                self.assertEqual(envelope["action"], action)
                evidence, fence = remainder.split('\n```html title="', 1)
                self.assertIsInstance(json.loads(evidence), dict)
                self.assertTrue(fence.endswith("```"))
                self.assert_visual_contract(fence)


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

    def test_error_is_structured_and_header_is_first(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            status = shanhai.main(["alarm-trace", "--dc-root", "/definitely/missing"])
        self.assertEqual(status, 1)
        lines = stdout.getvalue().splitlines()
        self.assertTrue(lines[0].startswith("[SHANHAI-ENGINE:DC-KNOWLEDGE] {"))
        self.assertEqual(json.loads(lines[0].split("] ", 1)[1])["action"], "alarm-trace")
        self.assertFalse(json.loads("\n".join(lines[1:]))["ok"])
        self.assertIn("RuntimeError", stderr.getvalue())

    def test_parse_error_uses_action_engine_header(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            status = shanhai.main(["breaker-diag", "--seg", "not-a-number"])
        self.assertEqual(status, 1)
        first = stdout.getvalue().splitlines()[0]
        self.assertTrue(first.startswith("[SHANHAI-ENGINE:PROJECT-DC] {"))
        self.assertIn("not-a-number", json.loads(first.split("] ", 1)[1])["summary"])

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


class FakeStation:
    def __init__(self):
        self.calls = []
        self.closed = False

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
    def test_all_six_methods_use_exact_api_and_close(self):
        expected = {
            "resolve-station-entity": ("resolve_station_entity", ("Q", 50, 0), {}),
            "trace-end-to-end-chain": ("trace_end_to_end_chain", (), {"query": "Q", "limit": 3, "offset": 0, "section": "summary"}),
            "inspect-ghcx-logic-and-vterm": ("inspect_ghcx_logic_and_vterm", (), {"query": "Q", "section": "blocks", "depth": 1, "limit": 5, "offset": 0}),
            "get-schematic-circuit-logic": ("get_schematic_circuit_logic", ("Q",), {"filter": "", "section": "electrical_circuits", "limit": 50, "offset": 0}),
            "query-equipment-protection-matrix": ("query_equipment_protection_matrix", ("Q",), {"limit": 50, "offset": 0}),
            "query-cabinet-wiring-and-scd": ("query_cabinet_wiring_and_scd", (), {"query": "Q", "table": "all", "limit": 50, "offset": 0}),
        }
        for action, call in expected.items():
            with self.subTest(action=action):
                station = FakeStation()
                args = shanhai.parser().parse_args([action, "Q"])
                def open_station(*_):
                    @contextlib.contextmanager
                    def lifecycle():
                        try:
                            yield station
                        finally:
                            station.close()
                    return lifecycle()

                with mock.patch.object(shanhai, "resolve_root", side_effect=[Path("/dc"), Path("/drawing")]), mock.patch.object(shanhai, "_station", side_effect=open_station):
                    result = shanhai.dispatch(args)
                self.assertEqual(result["rows"][0]["method"], call[0])
                self.assertEqual(station.calls, [call])
                self.assertTrue(station.closed)
                self.assertTrue(first_line_telemetry(action, result)["action"] == action)


def first_line_telemetry(action, result):
    first = shanhai.format_output(action, result).splitlines()[0]
    return json.loads(first.split("] ", 1)[1])


if __name__ == "__main__":
    unittest.main()
