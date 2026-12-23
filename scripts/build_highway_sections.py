#!/usr/bin/env python3
"""고속도로 소통 구간(콘존)별 실제 도로 모양을 만든다 → data/highway_sections.json

도로공사 실시간 소통은 "도동JC-청통와촌IC 94km/h"처럼 이름으로만 온다. 지도에서 그 구간을
속도 색으로 칠하려면 양 끝 나들목의 위치와 그 사이 도로 선형이 필요하다.

 1) 나들목·영업소 좌표: data.ex.co.kr locationinfoIc / locationinfoUnit, OSM motorway_junction
 2) 도로 선형: OSM highway=motorway (Overpass `out body geom`)
 3) 구간 양 끝을 도로망에 붙이고 최단 경로를 구해 구간 선형으로 쓴다.
 4) 앱의 노선 이름마다 어떤 구간을 지나는지 정리한다(별칭 노선 + 실제 선형 근접 검사).

입력 파일은 모두 미리 받아 --src 디렉터리에 둔다(네트워크 접근 없음).
  snapshot.json   /highway-traffic 응답(구간 이름표)
  ic.json         locationinfoIc 응답,  unit*.json locationinfoUnit 응답(페이지별)
  junctions.json  Overpass node[highway=motorway_junction]
  motorway*.json  Overpass way[highway=motorway] out body geom (여러 조각 가능)

  python3 scripts/build_highway_sections.py --src <dir>

데이터 출처: 한국도로공사 고속도로 공공데이터 포털, © OpenStreetMap contributors (ODbL 1.0)
"""
from __future__ import annotations

import argparse
import heapq
import json
import math
import re
import time
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "highway_sections.json"
POLYLINES = ROOT / "data" / "highway_polylines.json"

RING2 = ["수도권제2순환선", "인천김포선", "봉담동탄선", "봉담송산선", "화성광주선"]
# CCTV 이름표의 노선명 → 도로공사 소통 자료의 노선명. 없으면 같은 이름을 쓴다.
ROUTE_ALIASES = {
    "익산포항선": ["익산장수선", "대구포항선"],
    "새만금포항선": ["새만금전주선", "익산장수선", "대구포항선"],
    "구리포천선": ["세종포천선"],
    "천안논산선": ["논산천안선"],
    "대전당진선": ["당진대전선"],
    "인천국제공항선": ["인천공항선"],
    "호남선지선": ["호남지선"],
    "중앙지선": ["중앙선지선"],
    "남해선제1지선": ["남해1지선"],
    "남해선제2지선": ["남해2지선"],
    "부산항신항선": ["부산신항선"],
    "제2영동선": ["광주원주선"],
    "서부내륙선": ["익산평택선", "익산평택지선"],
    "안양성남선": ["제2경인선"],
    "청주상주선": ["청주영덕선"],
    "수도권제2순환선": RING2,
    "제2외곽순환선": RING2,
    "제2순환선": RING2,
}

SNAP_KM = 2.5          # 나들목 좌표가 본선에서 떨어져 있을 수 있는 거리
ROUTE_MATCH_KM = 1.2   # 구간이 그 노선의 선형 위에 있다고 볼 거리
SIMPLIFY_KM = 0.02
SCALE = 100000


def norm_route(name: str) -> str:
    return re.sub(r"\s+", "", re.sub(r"\([^)]*\)", "", name or ""))


def base_name(name: str) -> str:
    name = re.sub(r"\s+|\([^)]*\)", "", name or "")
    while True:
        cut = re.sub(r"(나들목|분기점|요금소|영업소|하이패스|톨게이트|IC|JCT|JC|TG|Hi|HI)$", "", name)
        if cut == name or not cut:
            return name
        name = cut


def split_ends(name: str) -> tuple[str, str] | None:
    parts = [part.strip() for part in (name or "").split("-") if part.strip()]
    return (parts[0], parts[1]) if len(parts) == 2 else None


def km(a, b) -> float:
    kx = 111.32 * math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot((a[0] - b[0]) * 110.95, (a[1] - b[1]) * kx)


def segment_km(p, a, b) -> float:
    kx = 111.32 * math.cos(math.radians(p[0]))
    ax, ay = (a[1] - p[1]) * kx, (a[0] - p[0]) * 110.95
    dx, dy = (b[1] - p[1]) * kx - ax, (b[0] - p[0]) * 110.95 - ay
    length = dx * dx + dy * dy
    t = 0.0 if length == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / length))
    return math.hypot(ax + t * dx, ay + t * dy)


def lines_km(p, lines) -> float:
    return min((segment_km(p, a, b) for line in lines for a, b in zip(line, line[1:])), default=math.inf)


def simplify(points, tolerance=SIMPLIFY_KM):
    if len(points) <= 2:
        return points
    keep = {0, len(points) - 1}
    stack = [(0, len(points) - 1)]
    while stack:
        start, end = stack.pop()
        best, index = tolerance, -1
        for i in range(start + 1, end):
            d = segment_km(points[i], points[start], points[end])
            if d > best:
                best, index = d, i
        if index > 0:
            keep.add(index)
            stack += [(start, index), (index, end)]
    return [points[i] for i in sorted(keep)]


class RoadGraph:
    """OSM 고속도로 노드 그래프. 방향은 무시한다(상·하행 선형은 화면에서 겹친다)."""

    def __init__(self, ways):
        self.pos: dict[int, tuple[float, float]] = {}
        self.adj: dict[int, list[tuple[int, float]]] = defaultdict(list)
        self.refs: dict[int, set[str]] = defaultdict(set)
        self.cells: dict[tuple[int, int], list[int]] = defaultdict(list)
        seen = set()
        for way in ways:
            if way["id"] in seen:
                continue
            seen.add(way["id"])
            refs = set(re.split(r"[;,]", way.get("tags", {}).get("ref", "")))
            nodes = [(n, (g["lat"], g["lon"])) for n, g in zip(way["nodes"], way["geometry"]) if g]
            for node, point in nodes:
                if node not in self.pos:
                    self.pos[node] = point
                    self.cells[self._cell(point)].append(node)
                self.refs[node] |= refs
            for (a, pa), (b, pb) in zip(nodes, nodes[1:]):
                d = km(pa, pb)
                self.adj[a].append((b, d))
                self.adj[b].append((a, d))
        self.component: dict[int, int] = {}
        for node in self.pos:
            if node in self.component:
                continue
            stack = [node]
            self.component[node] = node
            while stack:
                for nxt, _ in self.adj[stack.pop()]:
                    if nxt not in self.component:
                        self.component[nxt] = node
                        stack.append(nxt)

    @staticmethod
    def _cell(point):
        return (int(point[0] / 0.03), int(point[1] / 0.03))

    def snap(self, point, ref):
        """성분마다 가장 가까운 노드 하나씩 → [(거리, 노드)]"""
        cx, cy = self._cell(point)
        best: dict[int, tuple[float, int]] = {}
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for node in self.cells.get((cx + dx, cy + dy), ()):
                    if ref and ref not in self.refs[node]:
                        continue
                    d = km(point, self.pos[node])
                    comp = self.component[node]
                    if d <= SNAP_KM and (comp not in best or d < best[comp][0]):
                        best[comp] = (d, node)
        return sorted(best.values())

    def path(self, source, target, limit):
        dist, prev, heap = {source: 0.0}, {}, [(0.0, source)]
        while heap:
            d, node = heapq.heappop(heap)
            if node == target:
                out = [node]
                while node in prev:
                    node = prev[node]
                    out.append(node)
                return d, [self.pos[n] for n in reversed(out)]
            if d > dist[node] or d > limit:
                continue
            for nxt, w in self.adj[node]:
                if d + w < dist.get(nxt, math.inf):
                    dist[nxt] = d + w
                    prev[nxt] = node
                    heapq.heappush(heap, (d + w, nxt))
        return None


def route_ref(route_no: str) -> str:
    number = int(route_no)
    return str(number if number < 100 and number % 10 else number // 10)


def section_path(graph, starts, ends, ref):
    best = None
    for use_ref in (ref, None):
        for a in starts:
            snaps_a = graph.snap(a, use_ref)[:4]
            for b in ends:
                crow = km(a, b)
                if crow > 60:
                    continue
                snaps_b = graph.snap(b, use_ref)[:4]
                for da, na in snaps_a:
                    for db, nb in snaps_b:
                        if na == nb or graph.component[na] != graph.component[nb]:
                            continue
                        found = graph.path(na, nb, crow * 1.8 + 4)
                        if not found:
                            continue
                        cost = found[0] + 3 * (da + db)
                        if found[0] <= crow * 1.8 + 4 and (best is None or cost < best[0]):
                            best = (cost, found[1])
        if best:
            return best[1]
    return None


def split_path(points, count):
    """선형을 같은 길이의 조각 count개로 나눈다."""
    total = sum(km(a, b) for a, b in zip(points, points[1:]))
    pieces, current, walked = [], [points[0]], 0.0
    for a, b in zip(points, points[1:]):
        step = km(a, b)
        while len(pieces) < count - 1 and step and walked + step >= total * (len(pieces) + 1) / count:
            t = (total * (len(pieces) + 1) / count - walked) / step
            cut = (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
            pieces.append(current + [cut])
            current = [cut]
        walked += step
        current.append(b)
    return pieces + [current]


def build(src: Path) -> dict:
    load = lambda path: json.loads(path.read_text(encoding="utf-8"))
    sections = load(src / "snapshot.json")["sections"]
    named: dict[str, list[tuple[str, tuple[float, float]]]] = defaultdict(list)

    def add(name, route, lat, lng):
        try:
            point = (float(lat), float(lng))
        except (TypeError, ValueError):
            return
        if base_name(name) and 33 < point[0] < 39 and 124 < point[1] < 132:
            named[base_name(name)].append((norm_route(route), point))

    for row in load(src / "ic.json")["list"]:
        add(row["icName"], row["routeName"], row["yValue"], row["xValue"])
    for path in sorted(src.glob("unit*.json")):
        for row in load(path).get("list") or []:
            add(row["unitName"], row["routeName"], row["yValue"], row["xValue"])
    for node in load(src / "junctions.json")["elements"]:
        add(node.get("tags", {}).get("name", ""), "", node["lat"], node["lon"])

    ways = [way for path in sorted(src.glob("motorway*.json")) for way in load(path)["elements"]]
    graph = RoadGraph(ways)
    print(f"도로 way {len(ways)}개, 노드 {len(graph.pos)}개, 구간 {len(sections)}개")

    groups: dict[tuple, dict] = {}
    for section in sections:
        ends = split_ends(section["conzoneName"])
        if not ends:
            continue
        route = norm_route(section["routeName"])
        key = (route, tuple(sorted(map(base_name, ends))))
        group = groups.setdefault(key, {"route": route, "routeNo": section["routeNo"], "ends": ends, "ids": []})
        group["ids"].append(section["conzoneId"])

    places = lambda name: [p for _, p in named.get(base_name(name), [])]
    ordered = list(groups.values())
    for group in ordered:
        group["path"] = section_path(graph, *map(places, group["ends"]), route_ref(group["routeNo"]))

    # 중간 지점의 좌표가 없어 끊긴 구간은, 이어지는 구간들을 한 번에 찾은 뒤 같은 길이로 나눈다.
    index = 0
    while index < len(ordered):
        run = [ordered[index]]
        while (index + len(run) < len(ordered) and len(run) < 8 and not run[-1]["path"]
               and not ordered[index + len(run)]["path"] and ordered[index + len(run)]["route"] == run[0]["route"]
               and base_name(ordered[index + len(run)]["ends"][0]) == base_name(run[-1]["ends"][1])):
            run.append(ordered[index + len(run)])
        if not run[0]["path"]:
            for size in range(len(run), 1, -1):
                part = run[:size]
                path = section_path(graph, places(part[0]["ends"][0]), places(part[-1]["ends"][1]), route_ref(part[0]["routeNo"]))
                if path:
                    for group, piece in zip(part, split_path(path, size)):
                        group["path"] = piece
                        group["approx"] = True
                    index += size - 1
                    break
        index += 1

    # 나들목 좌표는 상·하행 본선에 각각 붙어 이웃 구간 끝이 조금 어긋난다. 선이 끊겨 보이지 않게 잇는다.
    for before, after in zip(ordered, ordered[1:]):
        if (before["path"] and after["path"] and before["route"] == after["route"]
                and base_name(before["ends"][1]) == base_name(after["ends"][0])):
            tail, head = before["path"][-1], after["path"][0]
            if 0 < km(tail, head) <= 2.5:
                snaps = [min(graph.snap(point, None), default=None) for point in (tail, head)]
                bridge = graph.path(snaps[0][1], snaps[1][1], 4) if all(snaps) else None
                before["path"] = before["path"] + (bridge[1][1:] if bridge and bridge[0] <= 4 else [head])

    built = [{**group, "path": simplify(group["path"])} for group in ordered if group["path"]]
    missing = [f"{group['route']} {'-'.join(group['ends'])}" for group in ordered if not group["path"]]

    encode = lambda points: [[round(lat * SCALE), round(lng * SCALE)] for lat, lng in points]
    by_route = defaultdict(list)
    for index, item in enumerate(built):
        by_route[item["route"]].append(index)

    routes = {}
    for route, data in load(POLYLINES)["routes"].items():
        lines = [[(lat / 10000, lng / 10000) for lat, lng in line] for line in data["lines"]]
        tolerance = ROUTE_MATCH_KM
        picked = []
        for source in ROUTE_ALIASES.get(route, [route]):
            for index in by_route.get(source, []):
                path = built[index]["path"]
                probes = [path[0], path[len(path) // 2], path[-1]]
                near = sum(lines_km(point, lines) <= tolerance for point in probes)
                if near >= 2:
                    picked.append(index)
        # 같은 도로 번호를 나눠 쓰는 노선(중부선–통영대전선 등)이 이 선형 위를 지나면 함께 잇는다.
        for index, item in enumerate(built):
            if index in picked or route_ref(item["routeNo"]) != data["ref"]:
                continue
            path = item["path"]
            if all(lines_km(path[len(path) * k // 4 if k < 4 else -1], lines) <= tolerance for k in range(5)):
                picked.append(index)
        rest = []
        for line in lines:
            current = []
            for a, b in zip(line, line[1:]):
                steps = max(1, math.ceil(km(a, b)))
                for i in range(steps):
                    p = tuple(a[k] + (b[k] - a[k]) * i / steps for k in (0, 1))
                    q = tuple(a[k] + (b[k] - a[k]) * (i + 1) / steps for k in (0, 1))
                    mid = ((p[0] + q[0]) / 2, (p[1] + q[1]) / 2)
                    if lines_km(mid, [built[index]["path"] for index in picked]) > 1.5:
                        current = current or [p]
                        current.append(q)
                    else:
                        if len(current) > 2:
                            rest.append(simplify(current, 0.05))
                        current = []
            if len(current) > 2:
                rest.append(simplify(current, 0.05))
        routes[route] = {"sections": picked, "rest": [encode(line) for line in rest]}

    print(f"구간 선형 {len(built)}/{len(groups)}개, 못 만든 구간 {len(missing)}개")
    print("  " + " | ".join(missing))
    for route, data in sorted(routes.items()):
        covered = sum(km(a, b) for i in data["sections"] for a, b in zip(built[i]["path"], built[i]["path"][1:]))
        rest_km = sum(km(*[(p[0] / SCALE, p[1] / SCALE) for p in pair]) for line in data["rest"] for pair in zip(line, line[1:]))
        print(f"  {route}: 구간 {len(data['sections'])}개 {covered:.0f}km, 속도 자료 없는 선 {rest_km:.0f}km")
    return {
        "note": "scripts/build_highway_sections.py 생성 — 손으로 고치지 않는다. 좌표는 [위도,경도] 1/100000도 정수.",
        "source": "한국도로공사 고속도로 공공데이터 포털, © OpenStreetMap contributors (ODbL 1.0)",
        "generated": time.strftime("%Y-%m-%d"),
        "scale": SCALE,
        "sections": [{"name": "–".join(s["ends"]), "ids": s["ids"], "path": encode(s["path"])} for s in built],
        "routes": routes,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--src", required=True, type=Path)
    args = parser.parse_args()
    payload = build(args.src)
    OUT.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"저장: {OUT} ({OUT.stat().st_size / 1024:.0f}KB)")


if __name__ == "__main__":
    main()
