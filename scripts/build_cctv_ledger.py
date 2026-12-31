#!/usr/bin/env python3
"""Build the 렛츠뷰 camera ledger for the cross-service ledger link contract.

Contract: https://github.com/pyw31337/all/blob/main/docs/ledger-link-contract.md

Outputs (published by deploy-pages.yml, regenerated on every deploy)
-------------------------------------------------------------------
ledger/index.json
    {"schema": "lets.ledger_index.v1", "owner": "cctv", "updated_at": ...,
     "kinds": {"cctv_camera": {"count", "indexed_keys", "buckets": 256,
               "shard_template": "ledger/name-shards/cctv_camera/{shard}.json",
               "landing_template": "cctv/?cctv={id}"}}}

ledger/name-shards/cctv_camera/{hh}.json
    {"<normalized name>": [{"id": ..., "label": ..., "hint": ...}, ...]}
    Bucket rule (same as lets-entity.js): NFKC -> lowercase -> collapse
    whitespace; h = (h * 31 + codePoint) % 256; two lowercase hex digits.
    Keys are the normalized names, which is what LetsEntity.resolve() looks up.

Camera ids are the catalogue ids the app already resolves for ?cctv=<id>:
cctv_data.json (every domestic camera, including highway/NTIC) plus the world
tour cameras the app lists (data/world_tour_cams.json, same visibility filters
as loadWorldTourCams()). ?cctv=<id> opens either kind.

ledger/retired-ids.json
    Ids that were published in an earlier ledger but are no longer in the
    catalogue (retired cameras). The app reads it only when a ?cctv= id is
    not in the current catalogue, to tell a retired camera from an unknown id.
    It only grows from ledgers committed/deployed before, so the file is
    committed and carried forward.

Usage
-----
    python scripts/build_cctv_ledger.py            # write ledger/
    python scripts/build_cctv_ledger.py --check    # exit 1 if ledger/ is stale
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
KST = timezone(timedelta(hours=9))

KIND = "cctv_camera"
BUCKETS = 256
SHARD_TEMPLATE = "ledger/name-shards/cctv_camera/{shard}.json"
LANDING_TEMPLATE = "cctv/?cctv={id}"
HASH_RULE = "NFKC -> lowercase -> collapse whitespace; h = (h * 31 + codePoint) % 256; 2-digit lowercase hex"
# entity_registry cctv_camera id_pattern (lets/config/entity_registry.json).
ID_PATTERN = re.compile(r"^[A-Za-z0-9가-힣][A-Za-z0-9가-힣 _\-\[\]().,/]{0,79}$")

SOURCE_LABELS = {
    "UTIC": "UTIC",
    "GITS": "경기 ITS",
    "NTIC": "고속도로",
    "SPATIC": "서울교통정보",
    "TOPIS": "TOPIS",
    "BUSAN_ITS": "부산 ITS",
    "INCHEON_ITS": "인천 ITS",
    "DAEJEON_ITS": "대전 ITS",
}


def search_text(value) -> str:
    s = "" if value is None else str(value)
    s = unicodedata.normalize("NFKC", s).lower().strip()
    return re.sub(r"\s+", " ", s) if s else ""


def shard_of(value) -> str:
    h = 0
    for ch in search_text(value):
        h = (h * 31 + ord(ch)) % BUCKETS
    return f"{h:02x}"


def _load_json(path: Path):
    with path.open(encoding="utf-8") as f:
        return json.load(f)


def _blocked_youtube_ids() -> set[str]:
    """Read BLOCKED_YOUTUBE_VIDEO_IDS from js/app.js so the ledger mirrors the app."""
    try:
        src = (ROOT / "js" / "app.js").read_text(encoding="utf-8")
    except OSError:
        return set()
    m = re.search(r"BLOCKED_YOUTUBE_VIDEO_IDS\s*=\s*new Set\(\[(.*?)\]\)", src, re.S)
    if not m:
        return set()
    return set(re.findall(r"'([^']+)'", m.group(1)))


def world_item_listed(item: dict, blocked: set[str]) -> bool:
    """Mirror of the filters in loadWorldTourCams() + canPlayWorldTourInApp()."""
    if not isinstance(item, dict) or not item.get("id"):
        return False
    cls = str(item.get("deepPlaybackClass") or "").lower()
    if cls and cls not in ("video", "video_after_tap"):
        return False
    if not (item.get("videoId") or item.get("embedUrl") or item.get("playUrl") or item.get("sourceUrl")):
        return False
    if item.get("snapshotUrl") and not (item.get("videoId") or item.get("embedUrl") or item.get("playUrl")):
        return False
    source_type = str(item.get("sourceType") or "").lower()
    if source_type == "hdontap" and (item.get("sourceOnly") or (not item.get("playUrl") and not item.get("videoId"))):
        return False
    tags = [str(t).lower() for t in (item.get("tags") or [])] if isinstance(item.get("tags"), list) else []
    if source_type == "ongjin" or "disaster-cctv" in tags or str(item.get("id")).startswith("ongjin-disaster-cctv-"):
        return False
    # canPlayWorldTourInApp (default: external-only cameras are hidden)
    if cls and cls not in ("video", "video_after_tap"):
        return False
    if item.get("videoId") and str(item.get("videoId")) in blocked:
        return False
    if item.get("sourceOnly"):
        return False
    direct = str(item.get("directPlaybackStatus") or "").lower()
    if direct == "source_site_only" and not item.get("embedUrl") and not item.get("videoId"):
        return False
    if str(item.get("playbackStatus") or "").lower() in ("unavailable", "embed_disabled", "source-only"):
        return False
    embed = str(item.get("embedUrl") or "")
    if embed and "timeanddate.com/clock" in embed:
        return False
    if embed and source_type == "livebeaches" and re.search(r"youtube\.com/embed/live_stream", embed, re.I):
        return False
    if embed and source_type == "viewsurf" and re.search(r"platforms\d*\.joada\.net/embeded/embeded\.html", embed, re.I):
        return False
    if item.get("videoId") and not item.get("embedUrl") and not item.get("playUrl"):
        return True
    return bool(item.get("videoId") or item.get("embedUrl") or item.get("playUrl"))


def collect_cameras(root: Path = ROOT) -> tuple[list[dict], dict]:
    stats = {"domestic": 0, "world": 0, "skipped_invalid_id": [], "skipped_duplicate_id": []}
    cameras: list[dict] = []
    seen: set[str] = set()

    domestic = _load_json(root / "cctv_data.json")
    if isinstance(domestic, dict):
        domestic = domestic.get("items") or domestic.get("data") or []
    for cam in domestic:
        if not isinstance(cam, dict):
            continue
        cid = str(cam.get("id") or "").strip()
        name = str(cam.get("name") or "").strip()
        if not cid or not name:
            continue
        if not ID_PATTERN.match(cid):
            stats["skipped_invalid_id"].append(cid)
            continue
        if cid in seen:
            stats["skipped_duplicate_id"].append(cid)
            continue
        seen.add(cid)
        source = str(cam.get("source") or "").strip()
        cameras.append({
            "id": cid,
            "name": name,
            "hint": SOURCE_LABELS.get(source, source) or "국내",
            "scope": "domestic",
        })
        stats["domestic"] += 1

    world_path = root / "data" / "world_tour_cams.json"
    if world_path.exists():
        world = _load_json(world_path)
        items = world.get("items", []) if isinstance(world, dict) else world
        blocked = _blocked_youtube_ids()
        for item in items:
            if not world_item_listed(item, blocked):
                continue
            cid = str(item.get("id") or "").strip()
            name = str(item.get("title") or item.get("name") or "").strip()
            if not cid or not name:
                continue
            if not ID_PATTERN.match(cid):
                stats["skipped_invalid_id"].append(cid)
                continue
            if cid in seen:
                stats["skipped_duplicate_id"].append(cid)
                continue
            seen.add(cid)
            place = " · ".join(str(x).strip() for x in (item.get("city"), item.get("country")) if x and str(x).strip())
            cameras.append({
                "id": cid,
                "name": name,
                "hint": f"세계 · {place}" if place else "세계",
                "scope": "world",
            })
            stats["world"] += 1
    return cameras, stats


def build_shards(cameras: list[dict]) -> dict[str, dict[str, list[dict]]]:
    buckets: dict[str, dict[str, list[dict]]] = {f"{i:02x}": {} for i in range(BUCKETS)}
    for cam in cameras:
        key = search_text(cam["name"])
        if not key:
            continue
        rows = buckets[shard_of(key)].setdefault(key, [])
        if any(r["id"] == cam["id"] for r in rows):
            continue
        rows.append({"id": cam["id"], "label": cam["name"], "hint": cam["hint"]})
    for mapping in buckets.values():
        for rows in mapping.values():
            rows.sort(key=lambda r: r["id"])
    return buckets


def _dump_compact(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n"


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def previous_published_ids(ledger_dir: Path) -> set[str]:
    ids: set[str] = set()
    shard_dir = ledger_dir / "name-shards" / KIND
    if not shard_dir.exists():
        return ids
    for path in shard_dir.glob("*.json"):
        try:
            table = _load_json(path)
        except (OSError, ValueError):
            continue
        for rows in table.values():
            for row in rows if isinstance(rows, list) else []:
                if isinstance(row, dict) and row.get("id"):
                    ids.add(str(row["id"]))
    return ids


def previous_retired_ids(ledger_dir: Path) -> set[str]:
    path = ledger_dir / "retired-ids.json"
    if not path.exists():
        return set()
    try:
        payload = _load_json(path)
    except (OSError, ValueError):
        return set()
    ids = payload.get("ids", []) if isinstance(payload, dict) else payload
    return {str(i) for i in ids} if isinstance(ids, list) else set()


def render(root: Path = ROOT, previous_index: dict | None = None, now: datetime | None = None,
           previous_ids: set[str] | None = None, previous_retired: set[str] | None = None):
    cameras, stats = collect_cameras(root)
    current_ids = {c["id"] for c in cameras}
    stats["retired"] = sorted(((previous_ids or set()) | (previous_retired or set())) - current_ids)
    buckets = build_shards(cameras)
    shard_texts = {shard: _dump_compact(dict(sorted(mapping.items()))) for shard, mapping in buckets.items()}
    ids = sorted(c["id"] for c in cameras)
    retired = sorted(stats.get("retired", []))
    retired_text = _dump_compact({"schema": "lets.cctv_retired_ids.v1", "count": len(retired), "ids": retired})
    indexed_keys = sum(len(m) for m in buckets.values())

    body = {
        "schema": "lets.ledger_index.v1",
        "owner": "cctv",
        "hash_rule": HASH_RULE,
        "kinds": {
            KIND: {
                "count": len(ids),
                "indexed_keys": indexed_keys,
                "buckets": BUCKETS,
                "shard_template": SHARD_TEMPLATE,
                "landing_template": LANDING_TEMPLATE,
                "sources": {"domestic": stats["domestic"], "world": stats["world"]},
            }
        },
    }
    # Keep updated_at stable while the ledger content is unchanged, so rebuilds
    # on every deploy do not churn the timestamp consumers use for freshness.
    updated_at = None
    if previous_index:
        prev_body = {k: v for k, v in previous_index.items() if k != "updated_at"}
        if prev_body == body and previous_index.get("updated_at"):
            updated_at = previous_index["updated_at"]
    if not updated_at:
        updated_at = (now or datetime.now(KST)).astimezone(KST).isoformat(timespec="seconds")
    index = {"schema": body["schema"], "owner": body["owner"], "updated_at": updated_at,
             "hash_rule": body["hash_rule"], "kinds": body["kinds"]}
    index_text = json.dumps(index, ensure_ascii=False, indent=2) + "\n"
    return index_text, shard_texts, retired_text, stats


def _read_previous_index(ledger_dir: Path, root: Path) -> dict | None:
    path = ledger_dir / "index.json"
    if path.exists():
        try:
            return _load_json(path)
        except (OSError, ValueError):
            return None
    return None


def main(argv=None) -> int:
    global ROOT
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=str(ROOT / "ledger"), help="ledger output directory")
    ap.add_argument("--check", action="store_true", help="verify ledger/ matches the current camera data")
    ap.add_argument("--root", default=str(ROOT), help="repository root holding the camera data (tests)")
    args = ap.parse_args(argv)
    ROOT = Path(args.root).resolve()
    out = Path(args.out)

    previous = _read_previous_index(out, ROOT)
    index_text, shard_texts, retired_text, stats = render(
        ROOT, previous, previous_ids=previous_published_ids(out), previous_retired=previous_retired_ids(out)
    )

    if args.check:
        problems = []
        if not (out / "index.json").exists():
            problems.append("ledger/index.json missing")
        else:
            current = _load_json(out / "index.json")
            expected = json.loads(index_text)
            cur_body = {k: v for k, v in current.items() if k != "updated_at"}
            exp_body = {k: v for k, v in expected.items() if k != "updated_at"}
            if cur_body != exp_body:
                problems.append("ledger/index.json is stale")
        for shard, text in shard_texts.items():
            p = out / "name-shards" / KIND / f"{shard}.json"
            if not p.exists() or p.read_text(encoding="utf-8") != text:
                problems.append(f"{p.relative_to(ROOT) if p.is_relative_to(ROOT) else p} is stale or missing")
        p = out / "retired-ids.json"
        if not p.exists() or p.read_text(encoding="utf-8") != retired_text:
            problems.append("ledger/retired-ids.json is stale or missing")
        if problems:
            print("[ledger] CHECK FAILED:")
            for pr in problems[:20]:
                print("  -", pr)
            return 1
        print("[ledger] OK: ledger matches camera data")
        return 0

    _atomic_write(out / "index.json", index_text)
    shard_dir = out / "name-shards" / KIND
    for shard, text in shard_texts.items():
        _atomic_write(shard_dir / f"{shard}.json", text)
    if shard_dir.exists():
        for p in shard_dir.glob("*.json"):
            if p.stem not in shard_texts:
                p.unlink()
    _atomic_write(out / "retired-ids.json", retired_text)
    index = json.loads(index_text)
    k = index["kinds"][KIND]
    print(f"[ledger] cameras={k['count']} (domestic={stats['domestic']}, world={stats['world']}) "
          f"keys={k['indexed_keys']} shards={len(shard_texts)} updated_at={index['updated_at']}")
    if stats["skipped_invalid_id"]:
        print(f"[ledger] skipped ids outside the cctv_camera id pattern: {stats['skipped_invalid_id']}")
    if stats["skipped_duplicate_id"]:
        print(f"[ledger] skipped duplicate ids: {stats['skipped_duplicate_id'][:10]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
