#!/usr/bin/env python3
"""Recompute the aggregate counts in ``data/world_tour_cams.json`` from its items.

The catalog keeps prerendered totals (``collectionMeta.itemCount``,
``playbackCounts``, ``sourceCounts`` …) next to the item list.  Every
collector and audit step recomputes them, but a hand-edited catalog (a new
source added by a feature commit, a manual patch during an incident) can leave
the totals one or two behind the list.  The Pages deploy guard treats that
drift as a blocking measurement failure, which then also blocks deploys of
unrelated work until the file is regenerated.

This module makes the totals a pure function of the items again.  It is used
by ``guard_catalog_drop.py`` before it measures, so a stale total is repaired
and reported instead of blocking a healthy deploy, and it can be run by hand:

    python scripts/normalize_world_tour_meta.py --check   # drift report only
    python scripts/normalize_world_tour_meta.py           # rewrite in place
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from collections import Counter
from pathlib import Path
from typing import Any

CATALOG_PATH = Path("data/world_tour_cams.json")


def _counter(items: list[dict], key: str, fallback: str = "unknown") -> dict[str, int]:
    return dict(Counter(str(item.get(key) or fallback) for item in items))


def expected_meta(payload: dict) -> dict[str, Any]:
    """The aggregate fields that are derived only from ``items``."""
    items = [item for item in (payload.get("items") or []) if isinstance(item, dict)]
    return {
        "itemCount": len(items),
        "sourceCounts": _counter(items, "sourceType"),
        "regionCounts": _counter(items, "region", "Other"),
        "playbackCounts": _counter(items, "playbackStatus"),
        "qualityTiers": _counter(items, "qualityTier"),
        "sourceOnlyReasons": dict(
            Counter(str(item.get("sourceOnlyReason")) for item in items if item.get("sourceOnlyReason"))
        ),
        "uncheckedCount": sum(1 for item in items if item.get("playbackStatus") == "unchecked"),
        "playbackStatusCounts": _counter(items, "playbackStatus"),
        "sourceOnlyCount": sum(1 for item in items if item.get("sourceOnly")),
    }


def normalize(payload: dict) -> list[str]:
    """Fix ``collectionMeta`` in place and return the names of the fields changed."""
    if not isinstance(payload, dict) or not isinstance(payload.get("items"), list):
        return []
    meta = payload.get("collectionMeta")
    if not isinstance(meta, dict):
        meta = payload["collectionMeta"] = {}
    changed: list[str] = []
    for key, value in expected_meta(payload).items():
        if meta.get(key) != value:
            meta[key] = value
            changed.append(key)
    return changed


def normalize_file(path: Path) -> list[str]:
    """Normalize the catalog on disk (atomic write) and return the changed fields."""
    payload = json.loads(path.read_text(encoding="utf-8"))
    changed = normalize(payload)
    if changed:
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    return changed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--path", type=Path, default=CATALOG_PATH)
    parser.add_argument("--check", action="store_true", help="Report drift and exit 1 instead of rewriting.")
    args = parser.parse_args(argv)

    payload = json.loads(args.path.read_text(encoding="utf-8"))
    drift = [key for key, value in expected_meta(payload).items()
             if (payload.get("collectionMeta") or {}).get(key) != value]
    if not drift:
        print(f"{args.path}: 집계값이 항목 목록과 일치합니다.")
        return 0
    if args.check:
        print(f"{args.path}: 집계값 불일치 — {', '.join(drift)}")
        return 1
    changed = normalize_file(args.path)
    print(f"{args.path}: 집계값을 다시 계산했습니다 — {', '.join(changed)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
