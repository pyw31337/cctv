#!/usr/bin/env python3
"""대한민국 전국 윤곽(SVG path) 생성 — 고속도로 노선 썸네일용.

시·도 경계 GeoJSON(통계청 2013 간이본)을 합쳐 나라 전체 실루엣을 만들고,
고정 등장방형 투영(경도에 cos(중심위도) 보정)으로 viewBox 좌표의 SVG path 하나로
단순화한다. 노선 썸네일(js/app.js: renderHighwayRouteThumbnail)이 이 파일의
투영 상수를 그대로 써서 CCTV 실좌표를 같은 좌표계에 찍는다.

사용: python3 scripts/build_korea_outline.py [--src 경계.geojson]
출력: data/korea_outline.json
"""
from __future__ import annotations

import argparse
import json
import math
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "korea_outline.json"
SRC_URL = ("https://raw.githubusercontent.com/southkorea/southkorea-maps/master/"
           "kostat/2013/json/skorea_provinces_geo_simple.json")
VIEW_WIDTH = 100.0      # viewBox 폭
MIN_RING_AREA = 0.004   # 이보다 작은 섬(제곱도)은 버린다
SIMPLIFY_TOL = 0.012    # Douglas-Peucker 허용 오차(도)


def load_geojson(src: str | None) -> dict:
    if src:
        return json.loads(Path(src).read_text(encoding="utf-8"))
    with urllib.request.urlopen(SRC_URL, timeout=30) as response:
        return json.loads(response.read().decode("utf-8"))


def iter_rings(feature: dict):
    geometry = feature.get("geometry") or {}
    gtype = geometry.get("type")
    coords = geometry.get("coordinates") or []
    if gtype == "Polygon":
        for ring in coords:
            yield ring
    elif gtype == "MultiPolygon":
        for polygon in coords:
            for ring in polygon:
                yield ring


def ring_area(ring) -> float:
    area = 0.0
    for (x1, y1), (x2, y2) in zip(ring, ring[1:]):
        area += x1 * y2 - x2 * y1
    return abs(area) / 2


def simplify(points, tol: float):
    """Douglas-Peucker (반복 구현)."""
    if len(points) <= 2:
        return points
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        start, end = stack.pop()
        ax, ay = points[start]
        bx, by = points[end]
        dx, dy = bx - ax, by - ay
        norm = math.hypot(dx, dy)
        best, index = -1.0, -1
        for i in range(start + 1, end):
            px, py = points[i]
            if norm == 0:
                dist = math.hypot(px - ax, py - ay)
            else:
                dist = abs(dy * px - dx * py + bx * ay - by * ax) / norm
            if dist > best:
                best, index = dist, i
        if best > tol and index > 0:
            keep[index] = True
            stack.append((start, index))
            stack.append((index, end))
    return [point for point, kept in zip(points, keep) if kept]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--src", help="시·도 경계 GeoJSON 경로(없으면 원본 URL 사용)")
    args = parser.parse_args()

    data = load_geojson(args.src)
    rings = []
    province_rings: list[tuple[str, list]] = []
    for feature in data.get("features", []):
        name = str((feature.get("properties") or {}).get("name") or "")
        for ring in iter_rings(feature):
            if len(ring) >= 4 and ring_area(ring) >= MIN_RING_AREA:
                coords = [(float(lng), float(lat)) for lng, lat in ring]
                if coords[0] != coords[-1]:
                    coords.append(coords[0])
                simplified = simplify(coords, SIMPLIFY_TOL)
                rings.append(simplified)
                # 확대 카드(짧은 노선)에서 배경으로 깔 시·도 경계 — 같은 윤곽을 시·도별로 나눠 둔다.
                if name:
                    province_rings.append((name, simplified))

    lngs = [lng for ring in rings for lng, _ in ring]
    lats = [lat for ring in rings for _, lat in ring]
    lng_min, lng_max = min(lngs), max(lngs)
    lat_min, lat_max = min(lats), max(lats)
    lng_center = (lng_min + lng_max) / 2
    lat_center = (lat_min + lat_max) / 2
    cos_lat = math.cos(math.radians(lat_center))
    kx = VIEW_WIDTH / ((lng_max - lng_min) * cos_lat)
    view_height = round((lat_max - lat_min) * kx, 2)

    def project(lng: float, lat: float) -> tuple[float, float]:
        return ((lng - lng_center) * cos_lat * kx + VIEW_WIDTH / 2,
                (lat_max - lat) * kx)

    def ring_path(ring) -> str:
        coords = [project(lng, lat) for lng, lat in ring]
        if len(coords) < 3:
            return ""
        head = f"M{coords[0][0]:.1f} {coords[0][1]:.1f}"
        body = "".join(f"L{x:.1f} {y:.1f}" for x, y in coords[1:-1])
        return f"{head}{body}Z"

    parts = []
    for ring in rings:
        path = ring_path(ring)
        if path:
            parts.append(path)

    provinces = {}
    for name, ring in province_rings:
        path = ring_path(ring)
        if path:
            provinces[name] = provinces.get(name, "") + path

    payload = {
        "_note": "대한민국 시·도 경계(통계청 2013 간이본) 합성 실루엣. scripts/build_korea_outline.py 생성 — 손으로 고치지 않는다.",
        "_source": SRC_URL,
        "viewBox": [0, 0, VIEW_WIDTH, view_height],
        "projection": {
            "lngCenter": round(lng_center, 6),
            "latMax": round(lat_max, 6),
            "cosLat": round(cos_lat, 9),
            "k": round(kx, 9),
            "width": VIEW_WIDTH,
        },
        "bounds": {"lngMin": round(lng_min, 4), "lngMax": round(lng_max, 4),
                   "latMin": round(lat_min, 4), "latMax": round(lat_max, 4)},
        "points": sum(len(ring) for ring in rings),
        "path": "".join(parts),
        "provinces": [{"name": name, "path": path} for name, path in provinces.items()],
    }
    OUT.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"rings={len(rings)} points={payload['points']} viewBox={payload['viewBox']} bytes={OUT.stat().st_size}")
    print(f"path 길이 {len(payload['path'])} · 시·도 {len(payload['provinces'])}개 "
          f"({sum(len(p['path']) for p in payload['provinces'])}자)")


if __name__ == "__main__":
    main()
