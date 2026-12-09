import json
import os

from cctv_runtime import apply_route_coord_fixes, apply_route_tag_fixes, atomic_write_json

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CCTV_DATA_FILE = os.path.join(BASE_DIR, "cctv_data.json")
CORE_OUTPUT_FILE = os.path.join(BASE_DIR, "data", "cctv_core.json")
EXTENDED_OUTPUT_FILE = os.path.join(BASE_DIR, "data", "cctv_extended.json")

def main():
    if not os.path.exists(CCTV_DATA_FILE):
        raise FileNotFoundError(CCTV_DATA_FILE)

    print("Loading cctv_data.json...")
    with open(CCTV_DATA_FILE, 'r', encoding='utf-8') as f:
        data = json.load(f)
    if not isinstance(data, list):
        raise ValueError("cctv_data.json must contain a list")

    print(f"Loaded {len(data)} items. Splitting...")

    # 노선 CCTV 실좌표 보정(이름 키) — 원천이 노선 밖 좌표를 주는 카메라를 배포 직전에 복원한다.
    try:
        fixed = apply_route_coord_fixes(data)
        if fixed:
            print(f"[route-fix] 좌표 보정 적용 {fixed}대")
    except Exception as exc:  # pragma: no cover - defensive
        print(f"[route-fix] WARNING: coordinate fixes failed: {exc}")

    # 이름표 정정(좌표 보정 뒤) — 실제로는 다른 노선 위에 있는 카메라의 `[노선]` 태그.
    try:
        retagged = apply_route_tag_fixes(data)
        if retagged:
            print(f"[route-tag] 노선 태그 정정 {retagged}대")
    except Exception as exc:  # pragma: no cover - defensive
        print(f"[route-tag] WARNING: route tag fixes failed: {exc}")

    core_data = []
    extended_data = {}

    core_keys = {"id", "name", "lat", "lng", "source", "url", "directUrl", "original_id"}
    # 출력 키 순서는 고정한다(집합 순회 순서에 따라 코어 파일 전체가 다시 쓰이던 것을 막음).
    core_key_order = ("name", "lat", "source", "url", "lng", "id", "original_id", "directUrl")

    for item in data:
        if not isinstance(item, dict):
            continue
        cid = item.get("id")
        if not cid:
            continue

        # Build core item
        core_item = {}
        for k in core_key_order:
            if k in item and k in core_keys:
                core_item[k] = item[k]
        core_data.append(core_item)

        # Build extended item if there are non-core keys
        ext_item = {}
        for k, v in item.items():
            if k not in core_keys:
                ext_item[k] = v
        
        if ext_item:
            extended_data[cid] = ext_item

    # Ensure output directory exists
    os.makedirs(os.path.dirname(CORE_OUTPUT_FILE), exist_ok=True)

    print("Writing cctv_core.json...")
    atomic_write_json(CORE_OUTPUT_FILE, core_data, sort_keys=False)

    print("Writing cctv_extended.json...")
    atomic_write_json(EXTENDED_OUTPUT_FILE, extended_data, sort_keys=False)

    print(f"Splitting completed successfully. Core items: {len(core_data)}, Extended items: {len(extended_data)}")

    # Fast first paint: compact boot index + 0.08° playback-URL shards.
    # Kept best-effort so a failure here never blocks the core data split;
    # the app falls back to cctv_core.json when data/boot.json is missing.
    try:
        try:
            from scripts.build_boot_index import main as build_boot_index
        except ImportError:
            from build_boot_index import main as build_boot_index
        build_boot_index()
    except Exception as exc:  # pragma: no cover - defensive
        print(f"[boot] WARNING: boot index build failed: {exc}")

    # 노선별 도시 CCTV 편입 목록: 카메라 목록이 바뀌면 함께 다시 만든다.
    # (먼저 좌표 이상치를 걸러내고 → 태그 카메라 체인에서 120m 이내 도시 CCTV를 붙임)
    try:
        try:
            from scripts.route_geometry_guard import main as rebuild_route_guard
        except ImportError:
            from route_geometry_guard import main as rebuild_route_guard
        rebuild_route_guard([])
    except Exception as exc:  # pragma: no cover - defensive
        print(f"[route-guard] WARNING: route outlier guard failed: {exc}")

    try:
        try:
            from scripts.build_highway_route_extra import main as build_route_extra
        except ImportError:
            from build_highway_route_extra import main as build_route_extra
        build_route_extra()
    except Exception as exc:  # pragma: no cover - defensive
        print(f"[route-extra] WARNING: highway route extra build failed: {exc}")

if __name__ == "__main__":
    main()
