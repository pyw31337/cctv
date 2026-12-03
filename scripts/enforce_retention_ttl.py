#!/usr/bin/env python3
"""Enforce 30-day TTL retention across append-only CCTV history ledgers."""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
TTL_DAYS = 30
MIN_KEEP = 20

LIST_LOGS: list[tuple[str, str]] = [
    ("canary_history.json", "generated_at"),
    ("catalog_playability_history.json", "generated_at"),
    ("utic_audit_history.json", "audited_at"),
    ("quality_operations_log.json", "generated_at"),
    ("quality_group_history.json", "generated_at"),
]


def _parse_iso(ts: object) -> datetime | None:
    if not isinstance(ts, str) or not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def main() -> int:
    cutoff = datetime.now(timezone.utc) - timedelta(days=TTL_DAYS)
    total_removed = 0
    for filename, key in LIST_LOGS:
        path = DATA / filename
        if not path.exists():
            continue
        try:
            rows = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(rows, list) or len(rows) <= MIN_KEEP:
            continue
        kept = []
        for idx, row in enumerate(rows):
            if not isinstance(row, dict):
                continue
            dt = _parse_iso(row.get(key))
            if dt is None or dt >= cutoff or idx >= len(rows) - MIN_KEEP:
                kept.append(row)
        removed = len(rows) - len(kept)
        if removed > 0:
            path.write_text(json.dumps(kept, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
            total_removed += removed
            print(f"[cctv-ttl] {filename}: removed {removed} expired entries (kept {len(kept)})")
    print(f"[cctv-ttl] Done (total_removed={total_removed}, ttl_days={TTL_DAYS}).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
