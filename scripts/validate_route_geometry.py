#!/usr/bin/env python3
"""노선 폴리라인 좌표 이상치가 다시 새지 않는지 검사한다 (Quality Gate용).

검사 항목
1. `data/route_coord_outliers.json`이 현재 `data/cctv_core.json`과 맞는가.
   - guard를 다시 돌렸을 때 나오는 이상치가 파일에 없으면 실패(재생성 안내).
   - 긴 노선에서 실제로 끊긴 구간(구간 분리)은 guard의 allow 목록으로 설명된다.
2. 지도에 실제로 그려지는 폴리라인의 최대 세그먼트가 40km 미만인가.
   - 앱(js/app.js)과 같은 순서(1km 격자 클러스터 → 주축 시드 + 최근접 이웃)로 점을
     정렬하고, 35km가 넘는 구간은 선을 긋지 않고 끊어(그룹 분리) 그린다.
   - 이렇게 그린 모든 세그먼트가 40km 미만이어야 한다.
3. 원천 데이터에서 격리 없이 그렸을 때 40km가 넘는 구간이 몇 개인지 참고 출력.

실행: python3 scripts/validate_route_geometry.py
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'scripts'))

import route_geometry_guard as guard  # noqa: E402

CORE = ROOT / 'data' / 'cctv_core.json'
OUTLIERS = ROOT / 'data' / 'route_coord_outliers.json'

GAP_KM = 35.0          # 앱이 선을 끊는 기준
MAX_DRAWN_SEGMENT_KM = 40.0


def load_quarantine() -> dict:
    try:
        doc = json.loads(OUTLIERS.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError) as exc:
        raise SystemExit(f'{OUTLIERS.relative_to(ROOT)}: 읽지 못함 ({exc})')
    cameras = doc.get('cameras')
    return cameras if isinstance(cameras, dict) else {}


def cluster_points(points: list[dict]) -> list[dict]:
    """앱 clusterHighwayRoutePoints: 0.01도(약 1km) 격자 중심 하나로 묶는다."""
    grid: dict[tuple[str, str], list[dict]] = {}
    for point in points:
        key = (f'{point["lat"]:.2f}', f'{point["lng"]:.2f}')
        grid.setdefault(key, []).append(point)
    clustered = []
    for group in grid.values():
        clustered.append({
            'lat': sum(p['lat'] for p in group) / len(group),
            'lng': sum(p['lng'] for p in group) / len(group),
            'points': group,
        })
    return clustered


def order_points(points: list[dict]) -> list[dict]:
    """앱 orderHighwayRoutePoints: 주축 정렬 시드 + 최근접 이웃 탐욕 체인."""
    if len(points) <= 2:
        return list(points)
    lat_span = max(p['lat'] for p in points) - min(p['lat'] for p in points)
    lng_span = (max(p['lng'] for p in points) - min(p['lng'] for p in points)) * math.cos(math.radians(points[0]['lat']))
    project = (lambda p: p['lat']) if lat_span >= lng_span else (lambda p: p['lng'])
    remaining = list(points)
    current = min(remaining, key=project)
    ordered = []
    while remaining:
        if current in remaining:
            remaining.remove(current)
        ordered.append(current)
        if not remaining:
            break
        current = min(
            remaining,
            key=lambda p: guard.haversine_km((current['lat'], current['lng']), (p['lat'], p['lng'])),
        )
    return ordered


def split_path(points: list[dict], gap_km: float = GAP_KM) -> list[list[dict]]:
    groups: list[list[dict]] = []
    current: list[dict] = []
    for point in points:
        if current:
            last = current[-1]
            if guard.haversine_km((last['lat'], last['lng']), (point['lat'], point['lng'])) > gap_km:
                groups.append(current)
                current = [point]
                continue
        current.append(point)
    if current:
        groups.append(current)
    return groups


def drawn_segments(points: list[dict]) -> list[float]:
    lengths = []
    for group in split_path(points):
        for a, b in zip(group, group[1:]):
            lengths.append(guard.haversine_km((a['lat'], a['lng']), (b['lat'], b['lng'])))
    return lengths


def raw_segments(points: list[dict]) -> list[float]:
    return [
        guard.haversine_km((a['lat'], a['lng']), (b['lat'], b['lng']))
        for a, b in zip(points, points[1:])
    ]


def main() -> int:
    quarantined = load_quarantine()
    groups = guard.load_route_groups(CORE)
    allow = guard.load_allowlist()
    problems: list[str] = []

    # 1) 격리 목록이 현재 데이터와 맞는가.
    detected = guard.detect_outliers(groups, allow=allow)
    missing = sorted(set(detected) - set(quarantined))
    if missing:
        sample = ', '.join(f"{cid}({detected[cid]['route']} {detected[cid]['reason']})" for cid in missing[:5])
        problems.append(
            f'{OUTLIERS.relative_to(ROOT)}: 새 좌표 이상치 {len(missing)}건이 격리되지 않았습니다 — '
            f'python3 scripts/route_geometry_guard.py 를 실행해 재생성하세요. 예: {sample}'
        )
    stale = sorted(set(quarantined) - set(detected))
    known_ids = {p['id'] for pts in groups.values() for p in pts}

    # 2) 실제로 그려지는 폴리라인 최대 세그먼트.
    report = []
    for route, points in sorted(groups.items()):
        if not guard.is_highway_route(route):
            continue
        inliers = [p for p in points if p['id'] not in quarantined]
        if len(inliers) < 2:
            continue
        ordered = order_points(cluster_points(inliers))
        drawn = drawn_segments(ordered)
        raw = raw_segments(ordered)
        worst = max(drawn) if drawn else 0.0
        worst_raw = max(raw) if raw else 0.0
        report.append((route, len(points), len(inliers), worst, worst_raw, len(split_path(ordered))))
        if worst >= MAX_DRAWN_SEGMENT_KM:
            problems.append(
                f'{route}: 그려지는 폴리라인에 {worst:.1f}km 세그먼트가 있습니다 '
                f'(격리 {len(points) - len(inliers)}건 반영 후에도 남음)'
            )

    report.sort(key=lambda row: -row[4])
    print(f'[route-geometry] 고속도로 노선 {len(report)}개 · 격리 {len(quarantined)}대 · 기준 < {MAX_DRAWN_SEGMENT_KM:.0f}km')
    for route, total, inliers, worst, worst_raw, groups_count in report[:8]:
        print(
            f'  - {route}: 전체 {total} · 남은 {inliers} · 그려지는 최대 {worst:.1f}km '
            f'· 원천 최대 {worst_raw:.1f}km · 조각 {groups_count}'
        )
    if stale:
        unknown = [cid for cid in stale if cid not in known_ids]
        if unknown:
            print(f'  (참고) 더 이상 데이터에 없는 격리 항목 {len(unknown)}건 — 다음 재생성 때 정리됩니다.')

    if problems:
        for problem in problems:
            print(f'FAIL {problem}', file=sys.stderr)
        return 1
    print('OK — 고속도로 노선 폴리라인에 40km 이상 직선이 없습니다.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
