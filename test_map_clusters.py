"""지도 탭: 전국 카메라를 빠짐없이 묶음(둥근 네모)·낱개(원)로 보여 준다."""
import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).parent
APP = (ROOT / "js/app.js").read_text(encoding="utf-8")
CSS = (ROOT / "css/style.css").read_text(encoding="utf-8")


def js_function(name):
    return re.search(rf"^function {name}\(.*?^}}\n", APP, re.S | re.M).group(0)


@unittest.skipUnless(shutil.which("node"), "node 필요")
class MapClusterLogicTest(unittest.TestCase):
    def run_js(self, body):
        consts = "\n".join(re.findall(r"^const (?:MAP_SINGLE_LEVEL|getMapClusterSpacing) =.*$", APP, re.M))
        source = consts + "\n" + "\n".join(js_function(n) for n in (
            "projectMapPoint", "getMapMetersPerPixel", "clusterMapPoints", "getMapClusterTargetLevel")) + body
        out = subprocess.run(["node", "-e", source], capture_output=True, text=True, timeout=30, check=True)
        return json.loads(out.stdout)

    def test_every_camera_is_in_exactly_one_group_at_every_level(self):
        result = self.run_js("""
            const pts = Array.from({length: 5000}, (_, i) => ({id: 'c' + i,
                ...projectMapPoint(33 + (i * 7919 % 5000) / 1000, 126 + (i * 104729 % 3500) / 1000)}));
            const out = [];
            for (let level = 1; level <= 13; level++) {
                const groups = clusterMapPoints(pts, level);
                const ids = groups.flatMap(g => g.items.map(p => p.id));
                out.push([ids.length, new Set(ids).size, new Set(groups.map(g => g.key)).size === groups.length, groups.length]);
            }
            console.log(JSON.stringify(out));""")
        for total, unique, keys_unique, _ in result:
            self.assertEqual((total, unique, keys_unique), (5000, 5000, True))
        self.assertLess(result[-1][3], 60)
        self.assertEqual(result[0][3], 5000)

    def test_cluster_click_always_zooms_in(self):
        levels = self.run_js("""
            console.log(JSON.stringify([
                getMapClusterTargetLevel(0, 0, 390, 844, 7), getMapClusterTargetLevel(9e5, 9e5, 390, 844, 13),
                getMapClusterTargetLevel(9e5, 9e5, 390, 844, 9), getMapClusterTargetLevel(0, 0, 390, 844, 4)]));""")
        self.assertEqual(levels[0], 3)
        self.assertEqual(levels[1:], [12, 8, 3])


class MapClusterMarkupTest(unittest.TestCase):
    def test_map_uses_whole_catalogue_not_nearest_list(self):
        self.assertIn("state.cctvData", js_function("getMapPoints"))
        self.assertNotIn("nearestCctvs", js_function("renderMapMarkers"))

    def test_cluster_is_rounded_square(self):
        rule = re.search(r"\.map-cluster \{([^}]*)\}", CSS).group(1)
        self.assertIn("border-radius: 12px", rule)
        self.assertNotIn("50%", rule)


if __name__ == "__main__":
    unittest.main()
