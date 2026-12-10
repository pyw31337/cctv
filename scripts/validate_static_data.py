#!/usr/bin/env python3
"""Validate persisted camera JSON and reject embedded UTIC credentials."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from urllib.parse import parse_qsl, urlparse

from cctv_runtime import validate_namyangju_golden_mappings, validate_stream_identity, validate_stream_mapping_registry


DEFAULT_FILES = (
    'cctv_data.json',
    'cctv_data_new.json',
    'data/cctv_core.json',
    'data/cctv_extended.json',
    'cctv_overrides.json',
    'cctv_data_pre_audit_v2.json',
    'data/status.json',
    'data/stream_mappings.json',
    'data/highway_polylines.json',
)


def count_embedded_utic_keys(value) -> int:
    if isinstance(value, dict):
        return sum(count_embedded_utic_keys(item) for item in value.values())
    if isinstance(value, list):
        return sum(count_embedded_utic_keys(item) for item in value)
    if isinstance(value, str) and value.startswith(('http://', 'https://')):
        parsed = urlparse(value)
        if parsed.hostname == 'www.utic.go.kr':
            return sum(name.lower() == 'key' for name, _ in parse_qsl(parsed.query))
    return 0


def validate_file(path: Path) -> int:
    try:
        payload = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        print(f'{path}: missing', file=sys.stderr)
        return 1
    except json.JSONDecodeError as exc:
        print(f'{path}: invalid JSON ({exc})', file=sys.stderr)
        return 1

    if path.name == 'stream_mappings.json':
        errors = validate_stream_mapping_registry(None, path)
        for error in errors:
            print(f'{path}: {error}', file=sys.stderr)
        if errors:
            return 1

    embedded = count_embedded_utic_keys(payload)
    if embedded:
        print(f'{path}: embedded UTIC keys={embedded}', file=sys.stderr)
        return 1
    if path.name in {'cctv_data.json', 'cctv_core.json'} and isinstance(payload, list):
        errors = validate_namyangju_golden_mappings(payload, require_all=True)
        if errors:
            for error in errors:
                print(f'{path}: {error}', file=sys.stderr)
            return 1
        identity_errors = validate_stream_identity(payload)
        if identity_errors:
            for error in identity_errors:
                print(f'{path}: {error}', file=sys.stderr)
            return 1
    if path.name == 'highway_polylines.json':
        errors = validate_highway_polylines(payload)
        if errors:
            for error in errors:
                print(f'{path}: {error}', file=sys.stderr)
            return 1
    print(f'{path}: OK')
    return 0


def validate_highway_polylines(payload) -> list[str]:
    """고속도로 노선 선형(scripts/build_highway_polylines.py)의 좌표·구조 검사."""
    errors: list[str] = []
    routes = payload.get('routes')
    if not isinstance(routes, dict) or len(routes) < 50:
        return [f'routes missing or too few ({len(routes) if isinstance(routes, dict) else 0})']
    for name, data in routes.items():
        lines = data.get('lines')
        if not isinstance(lines, list) or not lines:
            errors.append(f'{name}: no lines')
            continue
        for line in lines:
            for point in line:
                if not (isinstance(point, list) and len(point) == 2 and all(isinstance(v, int) for v in point)):
                    errors.append(f'{name}: bad point {point!r}')
                    break
                lat, lon = point[0] / 10000, point[1] / 10000
                if not (33.0 <= lat <= 39.5 and 124.0 <= lon <= 132.0):
                    errors.append(f'{name}: point outside Korea {lat},{lon}')
                    break
        bbox = data.get('bbox')
        if not (isinstance(bbox, list) and len(bbox) == 4):
            errors.append(f'{name}: bad bbox')
    return errors[:20]


def run_route_geometry_check() -> int:
    """노선 폴리라인 좌표 이상치가 새지 않는지 (js/app.js 35km 끊기 + 격리 목록)."""
    try:
        from scripts.validate_route_geometry import main as check_routes
    except ImportError:  # direct execution from the scripts directory
        from validate_route_geometry import main as check_routes
    try:
        return check_routes()
    except SystemExit as exc:  # 데이터 파일이 없을 때 등
        print(f'route geometry: {exc}', file=sys.stderr)
        return 1


def main() -> int:
    paths = [Path(value) for value in sys.argv[1:]] or [Path(value) for value in DEFAULT_FILES]
    results = [validate_file(path) for path in paths]
    # 노선 좌표 검사는 데이터 파일 전체를 볼 때만 의미가 있다.
    if not sys.argv[1:]:
        results.append(run_route_geometry_check())
    return 1 if any(results) else 0


if __name__ == '__main__':
    raise SystemExit(main())
