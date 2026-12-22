#!/usr/bin/env python3
"""Build the lightweight boot index + geo-sharded playback URL shards.

Why: the full catalogue (data/cctv_core.json, ~7.4MB raw / ~2.0MB gzip for
20k cameras) used to be downloaded and parsed before the first screen could
render, because 88% of its bytes are per-camera stream URLs. The first screen
only needs names + coordinates to rank nearby cameras, and only needs the
handful of URLs that are about to be played.

Outputs
-------
data/boot.json
    {"v": 2, "gen": <iso>, "cell": 0.08, "sources": [...], "statuses": [...],
     "rows": [[id, name, lat, lng, sourceIndex, originalIdOrEmpty,
               statusIndex, healthReasonOrEmpty, hasUrl], ...]}
    ~1.5MB raw / ~350KB gzip for 20k cameras. status/health_reason are included
    so that the playability filter (CctvPlayabilityEngine) behaves exactly as
    it does with the full catalogue from the very first frame; hasUrl marks the
    ~980 cameras with no stream at all so the client never probes for them.

data/urls/<latCell>_<lngCell>.json   (cell = 0.08 deg, matching GEO_CELL_SIZE)
    [[id, url, directUrlOrEmpty], ...]  — median ~1KB, max ~7KB gzip.

data/status_boot.json
    data/status.json without the 22k-entry "camera_checks" map (~93KB gzip
    instead of ~700KB); the UI only reads regions / camera_failures /
    coverage / last_updated.

The app falls back to the full cctv_core.json when boot.json is missing, so a
failed generation degrades speed, never correctness.
"""
from __future__ import annotations

import json
import math
import os
import shutil
import sys
import tempfile
from datetime import datetime, timezone

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from camera_health_policy import load_probe_checks, probe_verdict  # noqa: E402


def write_json_compact(path: str, payload) -> None:
    """Write minified JSON atomically (indent=2 would triple these files)."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise

CCTV_DATA_FILE = os.path.join(BASE_DIR, "cctv_data.json")
STATUS_FILE = os.path.join(BASE_DIR, "data", "status.json")
BOOT_FILE = os.path.join(BASE_DIR, "data", "boot.json")
URL_DIR = os.path.join(BASE_DIR, "data", "urls")
STATUS_BOOT_FILE = os.path.join(BASE_DIR, "data", "status_boot.json")

CELL = 0.08  # must match GEO_CELL_SIZE in js/app.js
COORD_DECIMALS = 4


VERDICT_CODES = {"ok": 1, "failing": 2}


def tile_key(lat: float, lng: float) -> str:
    return f"{math.floor(lat / CELL)}_{math.floor(lng / CELL)}"


def build_url_shards(items):
    shards = {}
    for item in items:
        url = item.get("url") or ""
        if not url:
            continue
        lat, lng = item.get("lat"), item.get("lng")
        if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
            continue
        key = tile_key(lat, lng)
        shards.setdefault(key, []).append([
            item["id"],
            url,
            item.get("directUrl") or "",
        ])
    return shards


def main(output_dir: str | None = None) -> dict:
    data_dir = os.path.join(output_dir, "data") if output_dir else os.path.join(BASE_DIR, "data")
    cctv_data_file = os.path.join(output_dir, "cctv_data.json") if output_dir else CCTV_DATA_FILE
    boot_file = os.path.join(data_dir, "boot.json")
    url_dir = os.path.join(data_dir, "urls")
    status_file = os.path.join(data_dir, "status.json") if output_dir else STATUS_FILE
    status_boot_file = os.path.join(data_dir, "status_boot.json")

    if not os.path.exists(cctv_data_file):
        raise FileNotFoundError(cctv_data_file)

    with open(cctv_data_file, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, list):
        raise ValueError("cctv_data.json must contain a list")

    items = [x for x in data if isinstance(x, dict) and x.get("id")]
    sources = sorted({str(x.get("source") or "") for x in items})
    source_index = {s: i for i, s in enumerate(sources)}
    statuses = sorted({str(x.get("status") or "") for x in items})
    status_index = {s: i for i, s in enumerate(statuses)}

    checks = load_probe_checks(status_file)

    rows = []
    for item in items:
        lat, lng = item.get("lat"), item.get("lng")
        if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
            continue
        cid = str(item["id"])
        original = str(item.get("original_id") or "")
        if original == cid:
            original = ""
        rows.append([
            cid,
            item.get("name") or "",
            round(float(lat), COORD_DECIMALS),
            round(float(lng), COORD_DECIMALS),
            source_index.get(str(item.get("source") or ""), -1),
            original,
            status_index.get(str(item.get("status") or ""), -1),
            item.get("health_reason") or "",
            1 if item.get("url") else 0,
            VERDICT_CODES.get(probe_verdict(checks.get(cid)), 0),
        ])

    boot = {
        "v": 2,
        "gen": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "cell": CELL,
        "sources": sources,
        "statuses": statuses,
        "rows": rows,
    }
    write_json_compact(boot_file, boot)

    shards = build_url_shards(items)
    if os.path.isdir(url_dir):
        shutil.rmtree(url_dir)
    os.makedirs(url_dir, exist_ok=True)
    for key, entries in shards.items():
        write_json_compact(os.path.join(url_dir, f"{key}.json"), entries)

    status_note = "missing"
    if os.path.exists(status_file):
        try:
            with open(status_file, "r", encoding="utf-8") as f:
                status = json.load(f)
            if isinstance(status, dict):
                slim = {k: v for k, v in status.items() if k != "camera_checks"}
                write_json_compact(status_boot_file, slim)
                status_note = "written"
        except Exception as exc:  # status.json is optional for the boot path
            status_note = f"skipped: {exc}"

    # The full summary is 17MB of per-camera counters that the page parsed on
    # the main thread and then ignored; per-camera evidence is row[9] above.
    quality_file = os.path.join(data_dir, "quality_summary.json")
    if os.path.exists(quality_file):
        try:
            with open(quality_file, "r", encoding="utf-8") as f:
                summary = json.load(f)
            write_json_compact(
                os.path.join(data_dir, "quality_summary_boot.json"),
                {k: v for k, v in summary.items() if k != "cameras"},
            )
        except Exception as exc:  # optional for the boot path
            print(f"[boot] quality summary skipped: {exc}")

    boot_size = os.path.getsize(boot_file)
    shard_bytes = sum(os.path.getsize(os.path.join(url_dir, n)) for n in os.listdir(url_dir))
    print(f"[boot] rows={len(rows)} sources={len(sources)} "
          f"boot={boot_size / 1024:.0f}KB url_shards={len(shards)} "
          f"({shard_bytes / 1024:.0f}KB total) status_boot={status_note}")
    return {"rows": len(rows), "shards": len(shards), "boot_bytes": boot_size}


if __name__ == "__main__":
    main()
