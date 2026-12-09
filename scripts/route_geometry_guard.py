#!/usr/bin/env python3
"""노선 폴리라인 좌표 이상치(outlier)를 자동 검출해 격리 목록을 만든다.

## 왜 필요한가
UTIC 원천 데이터에는 노선 태그 CCTV의 좌표가 수백 km 튀는 값이 섞여 들어온다
(예: `[경인선]부천`이 전남 장성 좌표). 앱은 같은 노선 CCTV를 최근접 이웃 순서로
이어 노선 폴리라인을 그리므로, 한 점만 튀어도 인천~광주 같은 수백 km 일직선이
지도에 그려진다. 원천이 매일 다시 내려오므로 한 번 손으로 고치는 것으로는
막을 수 없다 — 수집 산출물에서 자동으로 걸러내야 한다.

## 판정 규칙 (노선 단위, 이름의 `[노선]` 태그로 묶는다)
1. `isolated`  같은 노선의 다른 CCTV까지의 최근접 거리가 30km를 넘는 점.
   - 노선 위 카메라는 앞뒤 지점과 수 km 안에 있다. 진짜 노선에서는 나오지 않는다.
   - **고속도로(폴리라인을 그리는 `…선`)에만 적용한다.** 국도·지방도는 한 줄로 잇는
     노선이 아니고 카메라가 수십~수백 km 간격으로 흩어져 있어(국도77호선 서해안 등)
     '이웃이 멀다'가 좌표 오류의 증거가 되지 않는다 — 2026-12-10 격리 22대가 모두
     이 오탐이어서 규칙을 좁혔다. 국도는 아래 `out_of_bounds`만 본다.
   - 한 대라도 남기고 전부 지우면 지도에서 그 노선 자체가 사라진다. 세어 보지 않고
     노선 CCTV가 2대 미만으로 줄어드는 점은 의심해도 기록하지 않는다.
2. `replica`  8km 잇기(단일 연결) 덩어리 중 core에서 40km 넘게 떨어져 있고,
   덩어리 지점 이름의 절반 이상이 core와 겹치는 덩어리.
   - 원천 지오코딩이 다른 도로 좌표를 통째로 물려준 '복제 덩어리'다.
     같은 노선에 같은 이름의 지점이 수백 km 떨어져 두 번 있을 수는 없다.
3. `stray`    core에서 60km 넘게 떨어져 있고 크기가 5대 이하인 작은 덩어리.
   - 카메라가 촘촘한 노선에서 멀리 홀로/몇 대만 떨어진 곳은 원천 좌표 오류다.
   - 실제로 구간이 끊긴 긴 노선(중부선 통영 구간 등)의 오탐은
     `data/route_geometry_allow.json` 의 `stray_exempt_routes` 로 뺀다. 검증된 예외만 적는다.

긴 노선의 실제 구간 분리는 덩어리 크기가 core와 비슷하거나(동해선 포항·경주 구간,
익산포항선 대구 구간) 지점 이름이 겹치지 않아 2·3번에 걸리지 않는다.

결과는 `data/route_coord_outliers.json`. 이 파일 하나를
- `scripts/build_highway_route_extra.py` (노선 편입·체인에서 제외)
- `js/app.js` (노선 목록·폴리라인에서 제외)
- `scripts/validate_route_geometry.py` (재발 검사)
가 함께 읽는다.

실행: python3 scripts/route_geometry_guard.py
      python3 scripts/route_geometry_guard.py --check   # 파일 쓰지 않고 확인만
"""

from __future__ import annotations

import argparse
import json
import math
import re
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CORE = ROOT / 'data' / 'cctv_core.json'
OUT = ROOT / 'data' / 'route_coord_outliers.json'
ALLOW = ROOT / 'data' / 'route_geometry_allow.json'

# 같은 노선에서 이보다 멀면 '앞뒤 지점이 없는 점'으로 본다.
MAX_NEIGHBOR_KM = 30.0
# 연결 덩어리를 만드는 잇기 반경(고속도로 인접 카메라 간격보다 넉넉하다).
CLUSTER_LINK_KM = 8.0
# core에서 이만큼 떨어진 덩어리는 다른 곳의 좌표를 물려받은 것으로 본다.
DETACHED_MIN_KM = 40.0
# 복제 덩어리 판정: 지점 이름이 core와 겹치는 비율.
REPLICA_NAME_SHARE = 0.5
# 홀로 떨어진 작은 덩어리 판정: core와의 거리와 덩어리 크기.
STRAY_MIN_KM = 60.0
STRAY_MAX_SIZE = 5
MIN_ROUTE_POINTS = 4
KOREA_BOUNDS = (33.0, 39.5, 124.0, 132.5)  # lat_min, lat_max, lng_min, lng_max

NAME_RE = re.compile(r'^\s*\[([^\]]+)\]\s*(.+)$')


def norm_route(raw: str) -> str:
    return re.sub(r'\([^)]*\)', '', raw or '').replace(' ', '').strip()


def is_highway_route(route: str) -> bool:
    return route.endswith('선') and not re.match(r'^(위임)?국도|^지방도|^시도|^군도', route)


def is_any_route(route: str) -> bool:
    return bool(re.search(r'(선|국도|지방도|시도|군도)$', route))


def haversine_km(a: tuple[float, float], b: tuple[float, float]) -> float:
    lat1, lng1 = a
    lat2, lng2 = b
    if not all(math.isfinite(v) for v in (lat1, lng1, lat2, lng2)):
        return float('inf')
    dlat = math.radians(lat2 - lat1)
    dlng = math.radians(lng2 - lng1)
    h = math.sin(dlat / 2) ** 2 + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlng / 2) ** 2
    return 2 * 6371.0 * math.asin(min(1.0, math.sqrt(h)))


def nearest_neighbor_km(point: dict, others: list[dict]) -> float:
    if not others:
        return float('inf')
    p = (point['lat'], point['lng'])
    return min(haversine_km(p, (o['lat'], o['lng'])) for o in others)


def load_route_groups(core_path: Path = CORE) -> dict[str, list[dict]]:
    cams = json.loads(Path(core_path).read_text(encoding='utf-8'))
    groups: dict[str, list[dict]] = defaultdict(list)
    for cam in cams:
        if not isinstance(cam, dict):
            continue
        match = NAME_RE.match(str(cam.get('name') or ''))
        if not match:
            continue
        route = norm_route(match.group(1))
        if not is_any_route(route):
            continue
        try:
            lat = float(cam.get('lat'))
            lng = float(cam.get('lng'))
        except (TypeError, ValueError):
            continue
        if not (math.isfinite(lat) and math.isfinite(lng)):
            continue
        groups[route].append({
            'id': str(cam.get('id') or ''),
            'name': str(cam.get('name') or ''),
            'route': route,
            'lat': lat,
            'lng': lng,
        })
    return groups


def connected_components(points: list[dict], radius_km: float = CLUSTER_LINK_KM) -> list[list[dict]]:
    remaining = list(range(len(points)))
    components: list[list[dict]] = []
    seen = set()
    for start in range(len(points)):
        if start in seen:
            continue
        stack = [start]
        seen.add(start)
        comp = []
        while stack:
            index = stack.pop()
            comp.append(points[index])
            for other in range(len(points)):
                if other in seen:
                    continue
                if haversine_km(
                    (points[index]['lat'], points[index]['lng']),
                    (points[other]['lat'], points[other]['lng']),
                ) <= radius_km:
                    seen.add(other)
                    stack.append(other)
        components.append(comp)
    components.sort(key=len, reverse=True)
    return components


def component_gap_km(component: list[dict], core: list[dict]) -> float:
    return min(
        haversine_km((a['lat'], a['lng']), (b['lat'], b['lng']))
        for a in component for b in core
    )


def load_allowlist(path: Path = ALLOW) -> dict:
    """검증된 예외 노선. {"replica": {...}, "stray": {...}} 형태로 돌려준다."""
    empty = {'replica': {}, 'stray': {}}
    try:
        doc = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError):
        return empty
    if not isinstance(doc, dict):
        return empty
    def as_map(value) -> dict:
        if isinstance(value, dict):
            return {norm_route(k): str(v) for k, v in value.items()}
        if isinstance(value, list):
            return {norm_route(k): '' for k in value}
        return {}
    return {
        'replica': as_map(doc.get('replica_exempt_routes')),
        'stray': as_map(doc.get('stray_exempt_routes')),
    }


def point_name(name: str) -> str:
    match = NAME_RE.match(name or '')
    return (match.group(2) if match else name or '').replace(' ', '').strip()


def detect_outliers(
    groups: dict[str, list[dict]],
    *,
    allow: dict | None = None,
    highways_only: bool = False,
) -> dict[str, dict]:
    allow = allow or {}
    replica_allow = allow.get('replica', {}) if isinstance(allow, dict) else {}
    stray_allow = allow.get('stray', {}) if isinstance(allow, dict) else {}
    found: dict[str, dict] = {}
    lat_min, lat_max, lng_min, lng_max = KOREA_BOUNDS

    for route, points in groups.items():
        if highways_only and not is_highway_route(route):
            continue
        if len(points) < MIN_ROUTE_POINTS:
            continue

        def record(point: dict, reason: str, **extra) -> None:
            found[point['id']] = {
                'route': route,
                'name': point['name'],
                'lat': point['lat'],
                'lng': point['lng'],
                'reason': reason,
                **extra,
            }

        pool: list[dict] = []
        for point in points:
            if not (lat_min <= point['lat'] <= lat_max and lng_min <= point['lng'] <= lng_max):
                record(point, 'out_of_bounds')
                continue
            pool.append(point)

        if len(pool) < MIN_ROUTE_POINTS:
            continue

        # 국도·지방도는 폴리라인으로 잇지 않고 카메라도 드문드문 있다. '이웃이 멀다'는
        # 그 도로의 성질이지 좌표 오류가 아니므로, 격리는 폴리라인 노선에만 적용한다.
        if is_highway_route(route):
            for point in list(pool):
                others = [q for q in pool if q is not point]
                if len(pool) - 1 < 2:
                    break
                nn = nearest_neighbor_km(point, others)
                if nn > MAX_NEIGHBOR_KM:
                    record(point, 'isolated', neighbor_km=round(nn, 1))
                    pool = [q for q in pool if q is not point]

        if not is_highway_route(route) or len(pool) < MIN_ROUTE_POINTS:
            continue

        components = connected_components(pool)
        if len(components) < 2:
            continue
        core = components[0]
        core_names = {point_name(p['name']) for p in core}
        for component in components[1:]:
            gap = component_gap_km(component, core)
            if gap <= DETACHED_MIN_KM:
                continue
            duplicate_share = sum(1 for p in component if point_name(p['name']) in core_names) / len(component)
            reason = None
            if duplicate_share >= REPLICA_NAME_SHARE and route not in replica_allow:
                reason = 'replica'
            elif gap > STRAY_MIN_KM and len(component) <= STRAY_MAX_SIZE and route not in stray_allow:
                reason = 'stray'
            if not reason:
                continue
            for point in component:
                record(
                    point, reason,
                    gap_km=round(gap, 1),
                    component_size=len(component),
                    duplicate_name_share=round(duplicate_share, 2),
                )
    return found


def build_document(found: dict[str, dict], allow: dict[str, str] | None = None) -> dict:
    kst = timezone(timedelta(hours=9))
    by_route: dict[str, list[str]] = defaultdict(list)
    for cid, meta in found.items():
        by_route[meta['route']].append(cid)
    reasons: dict[str, int] = defaultdict(int)
    for meta in found.values():
        reasons[meta['reason']] += 1
    return {
        '_note': (
            '노선 폴리라인 좌표 이상치 격리 목록. scripts/route_geometry_guard.py 가 만들고 '
            'build_highway_route_extra.py(노선 편입 제외), js/app.js(노선 목록·폴리라인 제외), '
            'validate_route_geometry.py(재발 검사)가 함께 읽는다. 손으로 고치지 말 것.'
        ),
        'generated_at': datetime.now(kst).isoformat(timespec='seconds'),
        'thresholds': {
            'max_neighbor_km': MAX_NEIGHBOR_KM,
            'cluster_link_km': CLUSTER_LINK_KM,
            'detached_min_km': DETACHED_MIN_KM,
            'replica_name_share': REPLICA_NAME_SHARE,
            'stray_min_km': STRAY_MIN_KM,
            'stray_max_size': STRAY_MAX_SIZE,
            'min_route_points': MIN_ROUTE_POINTS,
        },
        'allow_routes': {
            'replica_exempt': sorted((allow or {}).get('replica', {})),
            'stray_exempt': sorted((allow or {}).get('stray', {})),
        },
        'count': len(found),
        'by_reason': dict(sorted(reasons.items())),
        'routes': dict(sorted(by_route.items(), key=lambda kv: (-len(kv[1]), kv[0]))),
        'cameras': dict(sorted(found.items())),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='노선 좌표 이상치 검출')
    parser.add_argument('--check', action='store_true', help='파일을 쓰지 않고 결과만 출력')
    parser.add_argument('--highways-only', action='store_true', help='고속도로 노선만 검사')
    parser.add_argument('--core', type=Path, default=CORE)
    args = parser.parse_args(argv)

    allow = load_allowlist()
    groups = load_route_groups(args.core)
    found = detect_outliers(groups, allow=allow, highways_only=args.highways_only)
    doc = build_document(found, allow)
    if not args.check:
        OUT.write_text(json.dumps(doc, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    print(f"[route-guard] routes={len(groups)} outliers={doc['count']} {doc['by_reason']} -> {OUT.relative_to(ROOT)}")
    for route, ids in list(doc['routes'].items())[:12]:
        meta = doc['cameras'][ids[0]]
        print(f"  - {route}: {len(ids)}건 (예: {meta['name']} {meta['lat']},{meta['lng']} · {meta['reason']})")
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
