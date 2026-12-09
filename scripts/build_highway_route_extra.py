#!/usr/bin/env python3
"""노선 태그가 없는 도시 CCTV를 노선 체인 지오메트리로 편입한다.

각 노선의 [노선] 태그 카메라를 최근접 순서로 이어 폴리라인을 만들고,
그 선에서 120m 이내에 있는 태그 없는 도시 CCTV를 해당 노선 지점으로 붙인다.
경부선 도심 구간처럼 태그 카메라가 끊기는 곳은 기존 수동 앵커 편입분을 유지한다.

출력: data/highway_route_extra.json  {"cameras": {id: {route, point}}, ...}
실행: python3 scripts/build_highway_route_extra.py
"""
import json, math, re
from collections import defaultdict

CORE = 'data/cctv_core.json'
OUT = 'data/highway_route_extra.json'
OUTLIERS = 'data/route_coord_outliers.json'
THRESH_M = 120.0
MIN_ROUTE_CAMS = 5
LAT_M = 111320.0

NAME_RE = re.compile(r'^\s*\[([^\]]+)\]\s*(.+)$')


def norm_route(r):
    return re.sub(r'\([^)]*\)', '', r).replace(' ', '').strip()


def is_route(r):
    return r.endswith('선') and not re.match(r'^(위임)?국도|^지방도|^시도|^군도', r)


def to_xy(lat, lng, lat0):
    return (lng * LAT_M * math.cos(math.radians(lat0)), lat * LAT_M)


def order_chain(pts):
    """PCA 주축의 한쪽 끝에서 시작하는 최근접 이웃 순서."""
    if len(pts) < 3:
        return pts
    lat0 = sum(p[0] for p in pts) / len(pts)
    P = [to_xy(p[0], p[1], lat0) for p in pts]
    mx = sum(p[0] for p in P) / len(P); my = sum(p[1] for p in P) / len(P)
    sxx = sum((p[0]-mx)**2 for p in P); syy = sum((p[1]-my)**2 for p in P)
    sxy = sum((p[0]-mx)*(p[1]-my) for p in P)
    ang = 0.5 * math.atan2(2*sxy, sxx-syy)
    ux, uy = math.cos(ang), math.sin(ang)
    start = min(range(len(P)), key=lambda i: P[i][0]*ux + P[i][1]*uy)
    order = [start]; used = {start}; cur = start
    while len(order) < len(P):
        best, bd = None, float('inf')
        for j in range(len(P)):
            if j in used:
                continue
            d = (P[j][0]-P[cur][0])**2 + (P[j][1]-P[cur][1])**2
            if d < bd:
                bd, best = d, j
        if best is None:
            break
        order.append(best); used.add(best); cur = best
    return [pts[i] for i in order]


def seg_dist(px, py, ax, ay, bx, by):
    vx, vy = bx-ax, by-ay; wx, wy = px-ax, py-ay
    L2 = vx*vx + vy*vy
    t = 0.0 if L2 == 0 else max(0.0, min(1.0, (wx*vx + wy*vy) / L2))
    return math.hypot(px - (ax + t*vx), py - (ay + t*vy))


def load_quarantined() -> dict:
    """route_geometry_guard.py 가 만든 좌표 이상치 목록(노선 편입·체인에서 제외)."""
    try:
        doc = json.load(open(OUTLIERS, encoding='utf-8'))
    except (OSError, json.JSONDecodeError):
        return {}
    cameras = doc.get('cameras')
    return cameras if isinstance(cameras, dict) else {}


def main():
    cams = json.load(open(CORE))
    core_by_id = {str(c.get('id')): c for c in cams if isinstance(c, dict)}
    quarantined = load_quarantined()
    tagged = defaultdict(list)
    untagged = []
    for c in cams:
        if str(c.get('id')) in quarantined:
            # 좌표가 튀는 노선 CCTV는 체인·편입 양쪽에서 뺀다. 체인에 한 점만 끼어도
            # 그 구간을 따라 도시 CCTV가 엉뚱한 노선으로 편입된다.
            continue
        m = NAME_RE.match(c.get('name') or '')
        if m and is_route(norm_route(m.group(1))):
            point = re.sub(r'\[[^\]]+\]', '', m.group(2)).strip()
            tagged[norm_route(m.group(1))].append((c['lat'], c['lng'], point, c['id']))
        elif not m:
            untagged.append(c)

    grid = defaultdict(list)  # 0.005도 격자 (±1칸 = 약 1.1km 이내 탐색)
    chains = {}               # 노선 → 정렬된 체인 (수동 편입 재검증용)
    routes = 0
    for route, pts in tagged.items():
        if len(pts) < MIN_ROUTE_CAMS:
            continue
        ch = order_chain(pts)
        chains[route] = ch
        lat0 = sum(p[0] for p in ch) / len(ch)
        for i in range(len(ch)-1):
            a, b = ch[i], ch[i+1]
            ax, ay = to_xy(a[0], a[1], lat0); bx, by = to_xy(b[0], b[1], lat0)
            key = (round((a[0]+b[0])/2 * 200), round((a[1]+b[1])/2 * 200))
            grid[key].append((route, lat0, ax, ay, bx, by, a, b))
        routes += 1

    extra = {}
    per_route = defaultdict(int)
    for u in untagged:
        gx, gy = round(u['lat'] * 200), round(u['lng'] * 200)
        best, bd = None, THRESH_M
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for route, lat0, ax, ay, bx, by, a, b in grid.get((gx+dy, gy+dx), ()):
                    px, py = to_xy(u['lat'], u['lng'], lat0)
                    d = seg_dist(px, py, ax, ay, bx, by)
                    if d < bd:
                        bd, best = d, (route, a, b)
        if not best:
            continue
        route, a, b = best
        p = a if (abs(u['lat']-a[0]) + abs(u['lng']-a[1])) <= (abs(u['lat']-b[0]) + abs(u['lng']-b[1])) else b
        if not p[2]:
            continue
        extra[u['id']] = {'route': route, 'point': p[2], 'dist': int(round(bd))}
        per_route[route] += 1

    # 기존 수동 편입(경부선 도심 앵커·터널)은 더 정확한 지점명을 가지므로 우선한다.
    # 단, 노선 태그가 정정되면서(예: 구리포천선 4대 → 수도권제2순환선) 지금 체인에
    # 다시 붙은 카메라는 체인이 말하는 노선을 따른다 — 옛 소속을 그대로 두면 선이 벌어진다.
    manual = {}
    try:
        old = json.load(open(OUT))
        manual = old.get('cameras') or {}
    except Exception:
        pass

    merged = dict(extra)
    carried = 0
    rerouted = 0
    for cid, v in manual.items():
        if str(cid) in quarantined:
            continue
        auto = extra.get(cid)
        if auto:
            if norm_route(v.get('route')) == auto['route']:
                merged[cid] = {'route': auto['route'], 'point': v.get('point')}
            else:
                rerouted += 1
            continue
        merged[cid] = {'route': v.get('route'), 'point': v.get('point')}
        carried += 1

    doc = {
        '_note': f'노선 태그 카메라 체인에서 120m 이내 도시 CCTV 편입 · 생성 {__import__("datetime").date.today()}',
        'count': len(merged),
        'generated': len(extra),
        'manual': carried,
        'manual_rerouted': rerouted,
        'routes_total': len(tagged),
        'routes_processed': routes,
        'routes': dict(sorted(per_route.items(), key=lambda kv: -kv[1])),
        'cameras': merged,
    }
    json.dump(doc, open(OUT, 'w'), ensure_ascii=False, separators=(',', ':'))
    print(f'extra {len(extra)} + manual {len(manual)} = {len(merged)} cameras / {len(per_route)} routes')
    print(sorted(per_route.items(), key=lambda kv: -kv[1])[:10])


if __name__ == '__main__':
    main()
