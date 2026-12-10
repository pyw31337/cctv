#!/usr/bin/env python3
"""고속도로 노선 실제 선형(SVG용 위경도 폴리라인) 생성 — 고속도로 카드 썸네일용.

OSM(OpenStreetMap) 대한민국 추출본에서 `network=KR:expressway` 노선 관계(relation)의
도로 선형을 뽑아, 렛츠뷰 고속도로 카드가 쓰는 노선 이름 63개로 정규화한다.
CCTV가 1~2대뿐인 노선도 실제 도로 전체 길이가 선으로 그려지게 하는 것이 목적이다.

동작
 1) Geofabrik 대한민국 PBF(.cache/osm/south-korea-latest.osm.pbf)를 내려받는다(없을 때만).
 2) pyosmium으로 노선 관계와 구성 way 좌표를 한 번 훑는다.
 3) way를 끝점으로 이어 붙여(stitch) 노선별 폴리라인을 만들고, 필요한 노선은
    CCTV 위치 범위로 잘라 쓴다(레거시 구간 명칭: 구리포천선·부산울산선 등).
 4) Douglas-Peucker 단순화 후 1/10000도 정수로 반올림해 data/highway_polylines.json에 쓴다.

사용
    pip install osmium
    python3 scripts/build_highway_polylines.py            # 캐시가 없으면 내려받는다
    python3 scripts/build_highway_polylines.py --pbf 경로  # 이미 받은 PBF 사용
    python3 scripts/build_highway_polylines.py --check    # 기존 JSON과 CCTV 정합성만 검사

출력
    data/highway_polylines.json
      {"viewNote":…, "routes": {노선명: {"ref","lines":[[[lat,lng],…],…],"bbox","lengthKm","mode"}}, …}
      좌표는 1/10000도 정수(위도, 경도) — 11m 정밀도.

데이터 출처: © OpenStreetMap 기여자, ODbL 1.0 (https://www.openstreetmap.org/copyright).
"""
from __future__ import annotations

import argparse
import json
import math
import pickle
import statistics
import sys
import time
import urllib.request
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "highway_polylines.json"
CCTV_CORE = ROOT / "data" / "cctv_core.json"
CACHE_DIR = ROOT / ".cache" / "osm"
PBF_URL = "https://download.geofabrik.de/asia/south-korea/south-korea-latest.osm.pbf"
PBF_NAME = "south-korea-latest.osm.pbf"
COORD_SCALE = 10000  # 1/10000도

# 노선 이름 → OSM 노선 관계(relation id) / way 이름, 자를지 여부.
# relation id는 OSM 대한민국 추출본(2026-12)에서 network=KR:expressway 로 확인한 값이다.
# clip=True 는 그 관계가 더 긴 다른 노선과 묶여 있어(예: 중앙선 관계에 대구부산선 포함)
# 이 노선 CCTV 위치 주변만 잘라 쓴다는 뜻이다.
ROUTE_SPEC: dict[str, dict] = {
    "경부선": {"rels": [6818097]},
    "남해선": {"rels": [6820036]},
    "수도권제1순환선": {"rels": [4424719]},
    "남해1지선": {"rels": [6947206]},
    "남해선제1지선": {"rels": [6947206]},
    "남해2지선": {"rels": [6947208]},
    "남해선제2지선": {"rels": [6947208]},
    "제2경인선": {"rels": [6955530]},
    "무안광주선": {"rels": [6959719]},
    "광주대구선": {"rels": [6959720]},
    "경인선": {"rels": [6955529]},
    "인천국제공항선": {"rels": [4424980]},
    # OSM 관계(11999440)는 창녕~밀양 개통 구간 선형이 빠져 있어 이름이 같은 way 묶음을 쓴다.
    "함양울산선": {"ways": ["함양울산고속도로"]},
    "서해안선": {"rels": [6729349]},
    "서천공주선": {"rels": [6947210]},
    "평택시흥선": {"rels": [6955531]},
    "울산선": {"rels": [6952267]},
    "평택제천선": {"rels": [6955528]},
    "세종포천선": {"rels": [7876567], "clip": True},
    "구리포천선": {"rels": [7876567], "clip": True},
    "상주영천선": {"rels": [12226986]},
    "부산항신항선": {"rels": [6947207]},
    "광주외곽순환선": {"rels": [15025969]},
    "고창담양선": {"rels": [6947202]},
    "당진청주선": {"rels": [7886282]},
    "제2영동선": {"rels": [6962775]},
    "대구외곽순환선": {"rels": [13985364]},
    "중부내륙지선": {"rels": [6947203]},
    "중앙선": {"rels": [6769317]},
    "통영대전선": {"rels": [7873770]},
    "호남선": {"rels": [8704222]},
    # 중부선(35)은 중부고속도로 + 통영대전고속도로 두 관계가 같은 노선번호를 쓴다.
    "중부선": {"rels": [6903346, 7873770]},
    "호남지선": {"rels": [6962778]},
    "호남선지선": {"rels": [6962778]},
    "수도권제2순환선": {"rels": [6952271]},
    "대전남부순환선": {"rels": [6962937]},
    "대전남부선": {"rels": [6962937]},
    "중앙지선": {"rels": [6959718]},
    "중앙선지선": {"rels": [6959718]},
    "부산외곽선": {"rels": [7908637]},
    "동해선": {"rels": [6952266], "clip": True},
    "부산울산선": {"rels": [6952266], "clip": True},
    "당진대전선": {"rels": [6947209], "clip": True},
    "대전당진선": {"rels": [6947209], "clip": True},
    "청주영덕선": {"rels": [6947209], "clip": True},
    "청주상주선": {"rels": [6947209], "clip": True},
    "대구부산선": {"rels": [6769317], "clip": True},
    "익산포항선": {"rels": [6902745], "clip": True},
    "새만금포항선": {"rels": [6902745], "clip": True},
    "평택화성선": {"rels": [6952271], "ways": ["수도권제2순환고속도로", "평택화성고속도로"], "clip": True},
    "제2순환선": {"rels": [6952271], "clip": True},
    "제2외곽순환선": {"rels": [6952271], "clip": True},
    "안양성남선": {"rels": [6955530], "clip": True},
    "옥산오창선": {"rels": [7886282], "clip": True},
    "천안논산선": {"rels": [8704222], "clip": True},
    # OSM에 노선 관계가 없어 이름이 같은 way 묶음으로 만든다.
    "서부내륙선": {"ways": ["익산평택고속도로"]},
    "익산장수선": {"ways": ["익산장수고속도로"]},
    "서울양양선": {"rels": [6962777]},
    "순천완주선": {"rels": [6902744]},
    "영동선": {"rels": [6952268]},
    "용인서울선": {"rels": [6952269]},
    "제2중부선": {"rels": [6962776]},
    "중부내륙선": {"rels": [6947204]},
}

# 관계 이름이 바뀌었는지 확인할 때 쓰는 기대값(경고만).
EXPECTED_REL_NAMES = {
    6818097: "경부", 6820036: "남해", 4424719: "수도권제1순환", 6947206: "남해제1지선",
    6947208: "남해제2지선", 6955530: "제2경인", 6959719: "무안", 6959720: "광주~대구",
    6955529: "경인", 4424980: "인천국제공항", 11999440: "함양", 6729349: "서해안",
    6947210: "서천", 6955531: "평택~시흥", 6952267: "울산", 6955528: "평택",
    7876567: "세종", 12226986: "영천", 6947207: "남해제3지선", 15025969: "광주외곽",
    6947202: "고창", 7886282: "당진", 6962775: "광주~원주", 13985364: "대구외곽",
    6947203: "중부내륙", 6769317: "중앙", 7873770: "통영", 8704222: "호남",
    6903346: "중부", 6962778: "호남선의 지선", 6952271: "수도권제2순환",
    6962937: "대전남부", 6959718: "중앙선의 지선", 7908637: "부산외곽",
    6952266: "동해", 6947209: "서산", 6902745: "새만금", 6902744: "순천",
    6952268: "영동", 6952269: "용인", 6962776: "제2중부", 6947204: "중부내륙선",
}

CAPTURE_WAY_NAMES = {n for spec in ROUTE_SPEC.values() for n in spec.get("ways", [])}


# --------------------------------------------------------------------------- 지오메트리

def haversine(a, b) -> float:
    lon1, lat1 = a
    lon2, lat2 = b
    radius = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * radius * math.asin(math.sqrt(h))


def stitch(ways: list[list[tuple[float, float]]]) -> list[list[tuple[float, float]]]:
    """끝점이 같은 way를 이어 붙여 연속 폴리라인으로 만든다."""
    remaining = [w for w in ways if len(w) > 1]
    chains: list[list[tuple[float, float]]] = []
    while remaining:
        chain = list(remaining.pop())
        changed = True
        while changed:
            changed = False
            for index, way in enumerate(remaining):
                if way[0] == chain[-1]:
                    chain.extend(way[1:])
                elif way[-1] == chain[-1]:
                    chain.extend(reversed(way[:-1]))
                else:
                    continue
                remaining.pop(index)
                changed = True
                break
        changed = True
        while changed:
            changed = False
            for index, way in enumerate(remaining):
                if way[-1] == chain[0]:
                    chain = way[:-1] + chain
                elif way[0] == chain[0]:
                    chain = list(reversed(way[1:])) + chain
                else:
                    continue
                remaining.pop(index)
                changed = True
                break
        chains.append(chain)
    return chains


def simplify(points: list[tuple[float, float]], tolerance: float) -> list[tuple[float, float]]:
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
            dist = math.hypot(px - ax, py - ay) if norm == 0 else abs(dy * px - dx * py + bx * ay - by * ax) / norm
            if dist > best:
                best, index = dist, i
        if best > tolerance and index > 0:
            keep[index] = True
            stack.append((start, index))
            stack.append((index, end))
    return [point for point, kept in zip(points, keep) if kept]


def point_segment_km(pt, a, b) -> float:
    kx = 111.32 * math.cos(math.radians(pt[1]))
    ky = 110.57
    ax = (a[0] - pt[0]) * kx
    ay = (a[1] - pt[1]) * ky
    bx = (b[0] - pt[0]) * kx
    by = (b[1] - pt[1]) * ky
    dx, dy = bx - ax, by - ay
    length = dx * dx + dy * dy
    t = 0.0 if length == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / length))
    return math.hypot(ax + t * dx, ay + t * dy)


def distance_km(pt, lines) -> float:
    best = float("inf")
    for chain in lines:
        for a, b in zip(chain, chain[1:]):
            d = point_segment_km(pt, a, b)
            if d < best:
                best = d
    return best


def clip_box(lines, box, keep_near_cams=None):
    """상자 안에 들어오는 구간만 남긴다. keep_near_cams가 주어지면 그 CCTV에 가까운
    체인만 남겨, 같은 상자를 지나가는 다른 구간(예: 중앙선 본선)을 버린다."""
    lon0, lat0, lon1, lat1 = box
    clipped = []
    for chain in lines:
        segment = []
        for point in chain:
            if lon0 <= point[0] <= lon1 and lat0 <= point[1] <= lat1:
                segment.append(point)
            else:
                if len(segment) > 1:
                    clipped.append(segment)
                segment = []
        if len(segment) > 1:
            clipped.append(segment)
    if keep_near_cams:
        near = [chain for chain in clipped
                if min(distance_km(cam, [chain]) for cam in keep_near_cams) <= 1.5]
        if near:
            clipped = near
    return clipped


# --------------------------------------------------------------------------- OSM 추출

def ensure_pbf(path: Path, pbf_arg: str | None) -> Path:
    if pbf_arg:
        return Path(pbf_arg)
    if path.exists() and path.stat().st_size > 100_000_000:
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    print(f"OSM 추출본 내려받기: {PBF_URL}")
    started = time.time()
    with urllib.request.urlopen(PBF_URL, timeout=120) as response, path.open("wb") as handle:
        total = int(response.headers.get("Content-Length") or 0)
        read = 0
        while True:
            chunk = response.read(1 << 20)
            if not chunk:
                break
            handle.write(chunk)
            read += len(chunk)
            if total and read % (20 << 20) < (1 << 20):
                print(f"  {read / 1048576:.0f}/{total / 1048576:.0f}MB")
    print(f"  완료 {path.stat().st_size / 1048576:.0f}MB / {time.time() - started:.0f}s")
    return path


def extract(pbf_path: Path):
    try:
        import osmium  # type: ignore
    except ImportError:  # pragma: no cover - 안내용
        sys.exit("pyosmium이 필요합니다: pip install osmium")

    rel_meta: dict[int, dict] = {}

    class RelationPass(osmium.SimpleHandler):
        def relation(self, rel):
            tags = dict(rel.tags)
            if tags.get("network") != "KR:expressway" or tags.get("type") != "route":
                return
            rel_meta[rel.id] = {
                "name": tags.get("name", ""),
                "ref": tags.get("ref", ""),
                "ways": [member.ref for member in rel.members if member.type == "w"],
            }

    RelationPass().apply_file(str(pbf_path))

    needed_rels = {rid for spec in ROUTE_SPEC.values() for rid in spec.get("rels", [])}
    missing = needed_rels - set(rel_meta)
    if missing:
        print(f"경고: OSM에서 찾지 못한 노선 관계 {sorted(missing)} — 이름/번호가 바뀌었는지 확인하세요")

    wanted_ways = {wid for rid in needed_rels if rid in rel_meta for wid in rel_meta[rid]["ways"]}
    way_coords: dict[int, list[tuple[float, float]]] = {}
    name_ways: dict[str, list[list[tuple[float, float]]]] = defaultdict(list)

    class WayPass(osmium.SimpleHandler):
        def way(self, way):
            tags = dict(way.tags)
            highway = tags.get("highway")
            name = tags.get("name", "")
            capture = way.id in wanted_ways or (highway in ("motorway", "motorway_link") and name in CAPTURE_WAY_NAMES)
            if not capture:
                return
            coords = [(round(node.lon, 5), round(node.lat, 5)) for node in way.nodes]
            if way.id in wanted_ways:
                way_coords[way.id] = coords
            if highway == "motorway" and name in CAPTURE_WAY_NAMES:
                name_ways[name].append(coords)

    WayPass().apply_file(str(pbf_path), locations=True)
    return rel_meta, way_coords, name_ways


def load_cctv_points() -> dict[str, list[tuple[float, float]]]:
    """data/cctv_core.json의 [노선명] 카메라 좌표 — 자를 범위와 정합성 검사에 쓴다."""
    import re
    pattern = re.compile(r"^\s*\[([^\]]+)\]\s*(.+)$")

    def normalize(text: str) -> str:
        return re.sub(r"\([^)]*\)", "", text).replace(" ", "").strip()

    routes: dict[str, list[tuple[float, float]]] = defaultdict(list)
    for cctv in json.loads(CCTV_CORE.read_text(encoding="utf-8")):
        match = pattern.match(cctv.get("name") or "")
        if not match:
            continue
        route = normalize(match.group(1))
        if not route.endswith("선") or re.match(r"^(위임)?국도|^지방도|^시도|^군도", route):
            continue
        try:
            routes[route].append((float(cctv["lat"]), float(cctv["lng"])))
        except (KeyError, TypeError, ValueError):
            continue
    return routes


def build(pbf_path: Path) -> dict:
    rel_meta, way_coords, name_ways = extract(pbf_path)
    cams_by_route = load_cctv_points()

    routes: dict[str, dict] = {}
    report = []
    for route, spec in ROUTE_SPEC.items():
        lines: list[list[tuple[float, float]]] = []
        sources = []
        for rid in spec.get("rels", []):
            meta = rel_meta.get(rid)
            if not meta:
                continue
            ways = [way_coords[wid] for wid in meta["ways"] if wid in way_coords]
            lines.extend(stitch(ways))
            sources.append(f"rel {rid}({meta['ref']})")
        for name in spec.get("ways", []):
            ways = name_ways.get(name) or []
            if ways:
                lines.extend(stitch(ways))
                sources.append(f"way '{name}'")
        lines = [chain for chain in lines if len(chain) > 1]
        if not lines:
            print(f"경고: {route} 선형을 만들지 못했습니다")
            continue

        cams = cams_by_route.get(route) or []
        mode = "full"
        if spec.get("clip") and cams:
            lons = [c[1] for c in cams]
            lats = [c[0] for c in cams]
            span = max(max(lons) - min(lons), max(lats) - min(lats))
            margin = max(0.06, 0.08 * span)
            box = (min(lons) - margin, min(lats) - margin, max(lons) + margin, max(lats) + margin)
            clipped = clip_box(lines, box, keep_near_cams=[(c[1], c[0]) for c in cams])
            if clipped:
                lines = clipped
                mode = "slice"

        # 단순화: 노선 크기에 맞춰 허용 오차를 정한다(전국 1px≈7km, 확대 카드는 더 촘촘).
        points = [p for chain in lines for p in chain]
        lons = [p[0] for p in points]
        lats = [p[1] for p in points]
        span = max(max(lons) - min(lons), max(lats) - min(lats))
        tolerance = min(0.004, max(0.0005, span / 400))
        simplified = [simplify(chain, tolerance) for chain in lines]
        simplified = [chain for chain in simplified if len(chain) > 1]

        encoded = []
        for chain in simplified:
            encoded.append([[round(lat * COORD_SCALE), round(lon * COORD_SCALE)] for lon, lat in chain])
        length_km = sum(haversine(a, b) for chain in simplified for a, b in zip(chain, chain[1:]))
        lons = [p[0] for chain in simplified for p in chain]
        lats = [p[1] for chain in simplified for p in chain]

        routes[route] = {
            "ref": (rel_meta.get(spec.get("rels", [0])[0]) or {}).get("ref", ""),
            "lines": encoded,
            "bbox": [round(min(lons), 4), round(min(lats), 4), round(max(lons), 4), round(max(lats), 4)],
            "traceKm": round(length_km, 1),
            "mode": mode,
            "source": ", ".join(sources),
        }
        cam_distances = [distance_km((cam[1], cam[0]), simplified) for cam in cams[:40]] if cams else []
        report.append({
            "route": route,
            "points": sum(len(c) for c in encoded),
            "traceKm": routes[route]["traceKm"],
            "mode": mode,
            "camMedKm": round(statistics.median(cam_distances), 2) if cam_distances else None,
            "camMaxKm": round(max(cam_distances), 1) if cam_distances else None,
        })

    payload = {
        "viewNote": ("고속도로 노선 실제 선형(OSM). scripts/build_highway_polylines.py 생성 — 손으로 고치지 않는다. "
                     "좌표는 [위도,경도] 1/10000도 정수."),
        "source": "© OpenStreetMap contributors, ODbL 1.0",
        "sourceUrl": PBF_URL,
        "generated": time.strftime("%Y-%m-%d"),
        "routes": routes,
    }
    return payload, report


def print_report(report, payload) -> None:
    total_points = sum(r["points"] for r in report)
    print(f"{'노선':14} {'점':>6} {'길이km':>7} {'모드':6} {'CCTV중앙km':>10} {'CCTV최대km':>10}")
    for row in sorted(report, key=lambda r: r["route"]):
        print(f"{row['route']:14} {row['points']:6d} {row['traceKm']:7.1f} {row['mode']:6} "
              f"{'' if row['camMedKm'] is None else row['camMedKm']:>10} {'' if row['camMaxKm'] is None else row['camMaxKm']:>10}")
    print(f"노선 {len(report)}개 · 점 {total_points}개 · JSON {len(json.dumps(payload, ensure_ascii=False, separators=(',', ':'))) / 1024:.0f}KB")
    suspicious = [r for r in report if r["camMedKm"] is not None and r["camMedKm"] > 1.0]
    if suspicious:
        print("경고: CCTV 위치와 1km 이상 떨어진 노선 —", ", ".join(f"{r['route']}({r['camMedKm']}km)" for r in suspicious))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pbf", help="이미 받은 대한민국 OSM PBF 경로")
    parser.add_argument("--check", action="store_true", help="생성하지 않고 기존 JSON만 검사")
    args = parser.parse_args()

    if args.check:
        payload = json.loads(OUT.read_text(encoding="utf-8"))
        routes = payload["routes"]
        cams_by_route = load_cctv_points()
        bad = 0
        for route, data in routes.items():
            lines = [[(lon / COORD_SCALE, lat / COORD_SCALE) for lat, lon in chain] for chain in data["lines"]]
            cams = cams_by_route.get(route) or []
            dists = [distance_km((c[1], c[0]), lines) for c in cams[:20]] if cams else []
            median = statistics.median(dists) if dists else None
            if median is not None and median > 1.0:
                bad += 1
                print(f"  {route}: CCTV 중앙거리 {median:.2f}km")
        print(f"검사 완료 — 노선 {len(routes)}개, 1km 초과 {bad}개")
        return

    pbf_path = ensure_pbf(CACHE_DIR / PBF_NAME, args.pbf)
    payload, report = build(pbf_path)
    OUT.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print_report(report, payload)
    print(f"저장: {OUT} ({OUT.stat().st_size / 1024:.0f}KB)")


if __name__ == "__main__":
    main()
