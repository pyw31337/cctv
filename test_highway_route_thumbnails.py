"""고속도로 카드 썸네일 — OSM 실측 선형·권역 확대 데이터 검사.

썸네일은 data/highway_polylines.json(scripts/build_highway_polylines.py 생성)을 쓰고,
전국 축척에서 너무 작아지는 노선은 카드 안에서 권역으로 확대해 그린다(js/app.js).
여기서는 (1) 63개 노선이 모두 실측 선형을 갖는지, (2) 카메라가 1~2대뿐인 노선도
실제 도로 길이만큼 선이 있는지, (3) 짧은 노선들이 서로 뚜렷이 구분되는지를 확인한다.
"""

import json
import math
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent
POLYLINES = json.loads((ROOT / "data" / "highway_polylines.json").read_text(encoding="utf-8"))
OUTLINE = json.loads((ROOT / "data" / "korea_outline.json").read_text(encoding="utf-8"))
APP_JS = (ROOT / "js" / "app.js").read_text(encoding="utf-8")
CCTV_CORE = json.loads((ROOT / "data" / "cctv_core.json").read_text(encoding="utf-8"))

# 사용자가 눈으로 구분되어야 한다고 지목한 단거리·지선 노선.
SHORT_ROUTES = ["경인선", "제2경인선", "평택화성선", "평택시흥선", "중앙선지선"]
# 카메라가 1~2대뿐이어도 실제 도로 전체가 그려져야 하는 노선.
SPARSE_CAM_ROUTES = ["중앙선지선", "평택시흥선", "평택화성선", "남해1지선", "중앙지선"]


def project(lat, lng):
    projection = OUTLINE["projection"]
    x = (lng - projection["lngCenter"]) * projection["cosLat"] * projection["k"] + projection["width"] / 2
    y = (projection["latMax"] - lat) * projection["k"]
    return x, y


def route_points(name):
    data = POLYLINES["routes"][name]
    return [(lon / 10000, lat / 10000) for line in data["lines"] for lat, lon in line]


def projected_bbox(name):
    xs, ys = zip(*(project(lat, lng) for lat, lng in route_points(name)))
    return min(xs), min(ys), max(xs), max(ys)


def route_length_km(name):
    points = route_points(name)
    if len(points) < 2:
        return 0.0
    total = 0.0
    for (lon1, lat1), (lon2, lat2) in zip(points, points[1:]):
        if math.hypot(lon2 - lon1, lat2 - lat1) > 0.5:  # 조각 사이는 잇지 않는다
            continue
        p1, p2 = math.radians(lat1), math.radians(lat2)
        dp = p2 - p1
        dl = math.radians(lon2 - lon1)
        h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
        total += 2 * 6371.0 * math.asin(math.sqrt(h))
    return total


def cctv_points(route):
    points = []
    for cctv in CCTV_CORE:
        name = cctv.get("name") or ""
        if not name.startswith(f"[{route}]") and not name.startswith(f"[{route}("):
            continue
        try:
            points.append((float(cctv["lat"]), float(cctv["lng"])))
        except (KeyError, TypeError, ValueError):
            continue
    return points


def cctv_span_km(route):
    points = cctv_points(route)
    if len(points) < 2:
        return 0.0
    lats = [p[0] for p in points]
    lngs = [p[1] for p in points]
    return math.hypot((max(lats) - min(lats)) * 110.57, (max(lngs) - min(lngs)) * 88.0)


def zoom_span_threshold():
    match = re.search(r"HW_THUMB_ZOOM_SPAN\s*=\s*(\d+(?:\.\d+)?)", APP_JS)
    if not match:
        raise AssertionError("js/app.js에 HW_THUMB_ZOOM_SPAN 상수가 없습니다")
    return float(match.group(1))


class HighwayPolylineDataTests(unittest.TestCase):
    def test_every_catalog_route_has_real_geometry(self):
        routes = POLYLINES["routes"]
        self.assertEqual(len(routes), 63)
        for name, data in routes.items():
            self.assertTrue(data["lines"], f"{name}: 선형 없음")
            points = [point for line in data["lines"] for point in line]
            self.assertGreaterEqual(len(points), 2, f"{name}: 점이 부족함")
            for lat, lon in points:
                self.assertTrue(33.0 <= lat / 10000 <= 39.5 and 124.0 <= lon / 10000 <= 132.0,
                                f"{name}: 대한민국 범위 밖 좌표 {lat},{lon}")
            self.assertIn("source", data)
            self.assertTrue(data["source"].startswith(("rel ", "way ")), f"{name}: 출처 표기 없음")

    def test_sparse_camera_routes_still_draw_the_whole_road(self):
        # 카메라가 1~2대라 CCTV만 이으면 점이 되던 노선도 실제 도로 길이가 나온다.
        for name in SPARSE_CAM_ROUTES:
            geometry_km = route_length_km(name)
            span_km = cctv_span_km(name)
            self.assertGreater(geometry_km, 15, f"{name}: 선형이 너무 짧음({geometry_km:.0f}km)")
            self.assertGreater(geometry_km, span_km * 2, f"{name}: CCTV 범위 대비 선형이 부족함")

    def test_short_routes_are_zoomed_and_distinguishable(self):
        threshold = zoom_span_threshold()
        boxes = {}
        for name in SHORT_ROUTES:
            min_x, min_y, max_x, max_y = projected_bbox(name)
            span = max(max_x - min_x, max_y - min_y)
            self.assertLessEqual(span, threshold, f"{name}: 확대 기준(span {threshold})을 넘어 점처럼 보임")
            self.assertGreater(span, 0.05, f"{name}: 선형이 한 점으로 뭉개짐")
            boxes[name] = ((min_x + max_x) / 2, (min_y + max_y) / 2)
        for index, name in enumerate(SHORT_ROUTES):
            for other in SHORT_ROUTES[index + 1:]:
                ax, ay = boxes[name]
                bx, by = boxes[other]
                # viewBox 단위 1 ≈ 7km → 중심이 0.5 단위(3.5km) 이상 떨어져 있어야 따로 보인다.
                self.assertGreater(math.hypot(ax - bx, ay - by), 0.5, f"{name} 와 {other} 위치가 겹침")

    def test_long_corridors_are_not_zoomed(self):
        threshold = zoom_span_threshold()
        for name in ("경부선", "서해안선", "중앙선"):
            min_x, min_y, max_x, max_y = projected_bbox(name)
            self.assertGreater(max(max_x - min_x, max_y - min_y), threshold)


class HighwayRouteNameCoverageTests(unittest.TestCase):
    def test_polyline_names_cover_every_catalog_route(self):
        import re
        pattern = re.compile(r"^\s*\[([^\]]+)\]\s*(.+)$")
        names = set()
        for cctv in CCTV_CORE:
            match = pattern.match(cctv.get("name") or "")
            if not match:
                continue
            route = re.sub(r"\([^)]*\)", "", match.group(1)).replace(" ", "").strip()
            if route.endswith("선") and not re.match(r"^(위임)?국도|^지방도|^시도|^군도", route):
                names.add(route)
        self.assertEqual(len(names), 63)
        missing = sorted(names - set(POLYLINES["routes"]))
        self.assertEqual(missing, [], f"선형이 없는 노선: {missing}")
        self.assertEqual(sorted(names), sorted(POLYLINES["routes"]))


class HighwayThumbFrontendTests(unittest.TestCase):
    def test_thumbnail_loads_polylines_and_zooms_short_routes(self):
        self.assertIn("data/highway_polylines.json", APP_JS)
        self.assertIn("function loadHighwayPolylines()", APP_JS)
        self.assertIn("function buildHighwayThumbView(", APP_JS)
        self.assertIn("is-zoom", APP_JS)

    def test_zoomed_card_shows_national_inset(self):
        self.assertIn("hw-thumb-inset", APP_JS)
        self.assertIn("hw-thumb-inset-window", APP_JS)
        css = (ROOT / "css" / "style.css").read_text(encoding="utf-8")
        self.assertIn(".hw-thumb-inset-window", css)
        # 선 굵기는 카드마다 화면 픽셀 기준으로 계산해 stroke-width 속성으로 넣는다.
        self.assertIn("function thumbStroke(", APP_JS)
        self.assertIn("stroke-width=\"${", APP_JS)

    def test_outline_ships_province_paths_for_zoomed_background(self):
        provinces = OUTLINE.get("provinces") or []
        self.assertEqual(len(provinces), 17)
        self.assertIn("renderHighwayThumbProvinces", APP_JS)

    def test_late_polyline_load_is_not_cached_as_missing(self):
        # 첫 렌더가 선형 파일보다 먼저 끝나도, 파일이 도착하면 다시 계산해 확대 카드를 그린다.
        self.assertIn("highwayThumbGeometryCache.clear();", APP_JS)
        self.assertIn("null은 캐시하지 않는다", APP_JS)

    def test_falls_back_to_camera_trace_without_polylines(self):
        # 선형 파일을 못 받아도 기존 CCTV 궤적으로 카드가 비지 않는다.
        self.assertIn("function getHighwayRouteTrace(", APP_JS)
        self.assertIn("!geometry && !trace?.d", APP_JS)


if __name__ == "__main__":
    unittest.main()
