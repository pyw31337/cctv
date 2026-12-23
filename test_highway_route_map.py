"""노선 지도: 구간 속도 선·상세 툴팁·소통 데이터 수신."""
import importlib.util
import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).parent
APP = (ROOT / "js/app.js").read_text(encoding="utf-8")
CSS = (ROOT / "css/style.css").read_text(encoding="utf-8")
SERVER = (ROOT / "server/app.py").read_text(encoding="utf-8")
DATA = json.loads((ROOT / "data/highway_sections.json").read_text(encoding="utf-8"))
LINES = json.loads((ROOT / "data/highway_polylines.json").read_text(encoding="utf-8"))


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def js_function(name):
    return re.search(rf"^function {name}\(.*?^}}\n", APP, re.S | re.M).group(0)


class HighwaySectionDataTest(unittest.TestCase):
    def test_every_route_with_a_line_is_listed(self):
        self.assertEqual(set(DATA["routes"]), set(LINES["routes"]))
        self.assertGreater(len(DATA["sections"]), 700)

    def test_paths_are_continuous_and_in_korea(self):
        scale = DATA["scale"]
        for section in DATA["sections"]:
            self.assertTrue(section["ids"] and section["name"])
            self.assertGreaterEqual(len(section["path"]), 2)
            for lat, lng in section["path"]:
                self.assertTrue(33 < lat / scale < 38.7 and 125.5 < lng / scale < 130)
            for (a, b), (c, d) in zip(section["path"], section["path"][1:]):
                self.assertLess(abs(a - c) + abs(b - d), 0.25 * scale)

    def test_route_from_the_bug_report_has_sections(self):
        names = [DATA["sections"][i]["name"] for i in DATA["routes"]["익산포항선"]["sections"]]
        self.assertIn("동완주JC–진안IC", names)
        self.assertIn("도동JC–청통와촌IC", names)

    def test_aliases_match_between_app_and_builder(self):
        builder = load(ROOT / "scripts/build_highway_sections.py")
        ring = re.search(r"HIGHWAY_RING2_ROUTES = \[(.*?)\]", APP).group(1)
        block = re.search(r"const HIGHWAY_ROUTE_ALIASES = \{(.*?)\n\};", APP, re.S).group(1)
        app = {name: re.findall(r"'([^']+)'", ring if "RING2" in source else source)
               for name, source in re.findall(r"'([^']+)': \{ from: (.*?), whole", block)}
        self.assertEqual(app, builder.ROUTE_ALIASES)


@unittest.skipUnless(shutil.which("node"), "node 필요")
class HighwaySectionModelTest(unittest.TestCase):
    def test_directions_worst_grade_and_missing_speed(self):
        names = ("decodeHighwaySectionPath", "getHighwaySectionModels", "getHighwayPathKm", "highwayRouteDistanceKm",
                 "getHighwayPathMidpoint", "getHighwayPointToPathKm", "findNearestHighwaySection", "summarizeHighwaySectionModels")
        code = "let highwaySections=null;const highwayTrafficState={};\n" + "\n".join(map(js_function, names)) + """
            const geo = {scale: 100, sections: [
                {name: 'A–B', ids: ['1E', '1S'], path: [[3600, 12700], [3610, 12700]]},
                {name: 'B–C', ids: ['2E'], path: [[3610, 12700], [3620, 12700]]}], routes: {R: {sections: [0, 1], rest: []}}};
            const live = {observed_at: 'T', sections: [
                {conzoneId: '1E', conzoneName: 'A-B', grade: 1, speed: 95},
                {conzoneId: '1S', conzoneName: 'B-A', grade: 3, speed: 21},
                {conzoneId: '2E', conzoneName: 'B-C', grade: null, speed: null}]};
            const m = getHighwaySectionModels('R', geo, live);
            console.log(JSON.stringify({m: m.map(x => [x.grade, x.speed, x.directions.map(d => d.from + '>' + d.to)]),
                sum: summarizeHighwaySectionModels(m), mid: getHighwayPathMidpoint(m[0].points),
                near: findNearestHighwaySection({lat: 36.15, lng: 127.001}, m)?.name, far: findNearestHighwaySection({lat: 35, lng: 127}, m),
                none: getHighwaySectionModels('X', geo, live), empty: summarizeHighwaySectionModels([])}));"""
        out = json.loads(subprocess.run(["node", "-e", code], capture_output=True, text=True, check=True, timeout=20).stdout)
        self.assertEqual(out["m"], [[3, 21, ["A>B", "B>A"]], [0, None, []]])
        self.assertEqual(out["sum"], {"grade": 3, "partial": False, "avgSpeed": 58, "observed_at": "T"})
        self.assertAlmostEqual(out["mid"]["lat"], 36.05, places=3)
        self.assertEqual((out["near"], out["far"], out["none"], out["empty"]), ("B–C", None, [], None))


@unittest.skipUnless(shutil.which("node"), "node 필요")
class HighwayTrafficFallbackTest(unittest.TestCase):
    def run_case(self, primary, backup):
        code = "const HIGHWAY_TRAFFIC_HEDGE_MS=40;\n" + js_function("fetchHighwayTrafficFromAny") + """
            const plan = {a: %s, b: %s}, calls = [];
            const fetchHighwayTrafficSnapshot = url => { calls.push(url); const [ms, ok] = plan[url];
                return new Promise((res, rej) => setTimeout(() => ok ? res(url) : rej(new Error(url)), ms)); };
            fetchHighwayTrafficFromAny(['a', 'b']).then(v => v, e => 'error ' + e.message)
                .then(r => setTimeout(() => console.log(JSON.stringify([r, calls])), 80));""" % (json.dumps(primary), json.dumps(backup))
        return json.loads(subprocess.run(["node", "-e", code], capture_output=True, text=True, check=True, timeout=20).stdout)

    def test_backup_is_used_only_when_primary_is_slow_or_fails(self):
        self.assertEqual(self.run_case([5, True], [5, True]), ["a", ["a"]])
        self.assertEqual(self.run_case([5, False], [5, True]), ["b", ["a", "b"]])
        self.assertEqual(self.run_case([400, False], [5, True]), ["b", ["a", "b"]])
        self.assertEqual(self.run_case([90, True], [300, False]), ["a", ["a", "b"]])
        self.assertEqual(self.run_case([5, False], [5, False]), ["error b", ["a", "b"]])


class HighwayRouteMapWiringTest(unittest.TestCase):
    def test_kakao_line_layer_is_not_collapsed_by_shared_css(self):
        self.assertRegex(CSS, r"#kakao-map svg,\s*#kakao-map img \{ max-width: none; \}")

    def test_lines_answer_hover_and_touch(self):
        draw = js_function("drawHighwaySectionLines")
        for event in ("'mouseover'", "'mousemove'", "'mouseout'", "'click'"):
            self.assertIn(event, draw)

    def test_no_data_is_never_painted_as_free_flow(self):
        card = APP[APP.index("function renderHighwayRouteMapCard("):APP.index("function renderHighwayRoutePointChips(")]
        self.assertNotIn("|| 'free'", card)

    def test_server_and_patch_accept_http_202(self):
        patch = load(ROOT / "ops/patch_highway_traffic_2xx.py")
        self.assertIn(patch.NEW, SERVER)
        self.assertEqual(patch.patch(SERVER.replace(patch.NEW, patch.OLD)), SERVER)
        self.assertIsNone(patch.patch("nothing here"))


if __name__ == "__main__":
    unittest.main()
