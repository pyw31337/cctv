import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "scripts"))

import route_geometry_guard as guard  # noqa: E402


def point(idx: str, name: str, lat: float, lng: float) -> dict:
    return {"id": idx, "name": name, "lat": lat, "lng": lng}


class RouteGeometryGuardTests(unittest.TestCase):
    """격리 규칙 — 폴리라인을 그리는 고속도로에만 '이웃이 멀다'를 적용한다."""

    def test_national_road_single_camera_is_not_quarantined(self):
        # 국도는 카메라가 수십 km 간격으로 흩어져 있다. 이웃이 멀다는 것만으로
        # 좌표 오류로 보면 정상 카메라가 노선에서 사라진다(2026-12-10 오탐 22대).
        groups = {
            "국도21호선": [
                point("A1", "[국도21호선]밤재1", 35.4699, 127.0340),
                point("A2", "[국도21호선]고창", 35.4350, 126.7020),
                point("A3", "[국도21호선]정읍", 35.5700, 126.8560),
                point("A4", "[국도21호선]부여", 36.2750, 126.9100),
            ],
        }
        self.assertEqual(guard.detect_outliers(groups), {})

    def test_highway_camera_far_from_its_route_is_quarantined(self):
        groups = {
            "경부선": [
                point("H1", "[경부선]서울TG", 37.4700, 127.0300),
                point("H2", "[경부선]수원", 37.3000, 127.0200),
                point("H3", "[경부선]오산", 37.1500, 127.0700),
                point("H4", "[경부선]평택", 37.0500, 127.1000),
                point("H5", "[경부선]천안", 36.9500, 127.1300),
                point("H6", "[경부선]부산", 35.1600, 129.0500),
            ],
        }
        found = guard.detect_outliers(groups)
        self.assertEqual(list(found), ["H6"])
        self.assertEqual(found["H6"]["reason"], "isolated")

    def test_route_outside_korea_is_still_dropped(self):
        groups = {
            "국도2호선": [
                point("B1", "[국도2호선]신안", 34.8300, 126.3500),
                point("B2", "[국도2호선]목포", 34.8100, 126.3900),
                point("B3", "[국도2호선]무안", 34.9900, 126.4800),
                point("B4", "[국도2호선]해외", 41.9000, 12.4900),
            ],
        }
        found = guard.detect_outliers(groups)
        self.assertEqual(list(found), ["B4"])
        self.assertEqual(found["B4"]["reason"], "out_of_bounds")


if __name__ == "__main__":
    unittest.main()
