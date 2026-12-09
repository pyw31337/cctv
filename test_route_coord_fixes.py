import json
import tempfile
import unittest
from pathlib import Path

from cctv_runtime import (
    DEFAULT_ROUTE_COORD_FIXES_FILE,
    apply_route_coord_fixes,
    apply_route_tag_fixes,
    load_route_coord_fixes,
    load_route_tag_fixes,
)


class RouteCoordFixTests(unittest.TestCase):
    def _write_fixes(self, directory: str, payload: dict) -> Path:
        path = Path(directory) / "route_coord_fixes.json"
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        return path

    def test_applies_verified_coordinates_by_camera_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write_fixes(tmp, {
                "fixes": {
                    "[부산외곽선]한림IC": {"lat": 35.2947, "lng": 128.816},
                    "[부산외곽선]연구교": {"lat": "not-a-number", "lng": 128.8},
                }
            })
            items = [
                {"id": "E911377", "name": "[부산외곽선]한림IC", "lat": 36.1499, "lng": 128.58},
                {"id": "E900000", "name": "[국도13호선]석현교", "lat": 35.3, "lng": 126.9},
            ]
            changed = apply_route_coord_fixes(items, path)

            self.assertEqual(changed, 1)
            self.assertAlmostEqual(items[0]["lat"], 35.2947, places=6)
            self.assertAlmostEqual(items[0]["lng"], 128.816, places=6)
            self.assertEqual(items[1]["lat"], 35.3)

    def test_multi_view_suffix_shares_same_fix(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write_fixes(tmp, {
                "fixes": {"[구리포천선]방축1교(구리)": {"lat": 37.8355, "lng": 127.1603}}
            })
            items = [
                {"id": "E910590", "name": "[구리포천선]방축1교(구리)", "lat": 0, "lng": 0},
                {"id": "E910999", "name": "[구리포천선]방축1교(구리) (2)", "lat": 0, "lng": 0},
            ]
            self.assertEqual(apply_route_coord_fixes(items, path), 2)
            self.assertAlmostEqual(items[1]["lat"], 37.8355, places=6)

    def test_idempotent_and_missing_file_is_safe(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write_fixes(tmp, {
                "fixes": {"[경인선]부천": {"lat": 37.52416, "lng": 126.77292}}
            })
            items = [{"id": "E910392", "name": "[경인선]부천", "lat": 35.3247, "lng": 126.811}]
            self.assertEqual(apply_route_coord_fixes(items, path), 1)
            self.assertEqual(apply_route_coord_fixes(items, path), 0)
            self.assertEqual(apply_route_coord_fixes(items, Path(tmp) / "absent.json"), 0)

    def test_repository_fix_table_is_loadable(self):
        table = load_route_coord_fixes(DEFAULT_ROUTE_COORD_FIXES_FILE)
        self.assertGreater(len(table), 100)
        for lat, lng in table.values():
            self.assertTrue(33.0 <= lat <= 39.5)
            self.assertTrue(124.0 <= lng <= 132.5)


class RouteTagFixTests(unittest.TestCase):
    """원천이 구간 이름으로 내려주지만 실제 도로가 다른 노선인 카메라의 이름표 정정."""

    def _write(self, directory: str, payload: dict) -> Path:
        path = Path(directory) / "route_coord_fixes.json"
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        return path

    def test_rewrites_only_the_route_tag(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write(tmp, {
                "route_tags": {
                    "[구리포천선]옥정IC": {"route": "수도권제2순환선"},
                }
            })
            items = [
                {"id": "E910599", "name": "[구리포천선]옥정IC"},
                {"id": "E910600", "name": "[구리포천선]용연천1교"},
            ]
            self.assertEqual(apply_route_tag_fixes(items, path), 1)
            self.assertEqual(items[0]["name"], "[수도권제2순환선]옥정IC")
            self.assertEqual(items[1]["name"], "[구리포천선]용연천1교")

    def test_multi_view_suffix_and_idempotence(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write(tmp, {"route_tags": {"[구리포천선]양주IC": "수도권제2순환선"}})
            items = [{"id": "a", "name": "[구리포천선]양주IC (2)"}]
            self.assertEqual(apply_route_tag_fixes(items, path), 1)
            self.assertEqual(items[0]["name"], "[수도권제2순환선]양주IC (2)")
            self.assertEqual(apply_route_tag_fixes(items, path), 0)
            self.assertEqual(apply_route_tag_fixes([{"id": "b", "name": "옥정IC"}], path), 0)
            self.assertEqual(apply_route_tag_fixes(items, Path(tmp) / "absent.json"), 0)

    def test_repository_route_tags_are_valid(self):
        table = load_route_tag_fixes(DEFAULT_ROUTE_COORD_FIXES_FILE)
        self.assertGreaterEqual(len(table), 4)
        for name, route in table.items():
            self.assertTrue(name.startswith("["))
            self.assertTrue(route.endswith("선"))
            self.assertFalse(route.startswith("국도"))


if __name__ == "__main__":
    unittest.main()
