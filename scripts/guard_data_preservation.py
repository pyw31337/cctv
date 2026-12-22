#!/usr/bin/env python3
"""Guard CCTV data preservation invariants.

Service philosophy:
- Never remove known cameras just because a health probe failed.
- Health probes may mark cameras for review, but the UI should still show them.
- Large count drops are treated as data-loss incidents unless explicitly reviewed.

This script is intentionally lightweight so every data-mutating workflow can run
it before committing results.
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from cctv_runtime import (
    apply_camera_id_aliases,
    apply_golden_overrides,
    apply_namyangju_golden_mappings,
)
from daejeon_streams import apply_stream_names
from camera_health_policy import (
    REVIEW_STATUS,
    carry_over_audit_flags,
    load_probe_checks,
    mark_source_missing,
    restore_playable,
)

DESTRUCTIVE_STATUSES = {"disabled", "inactive", "broken", "deleted", "removed"}
DEFAULT_MIN_COUNT = 10_000
DEFAULT_MAX_DROP_RATIO = 0.03


def utc_stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_items(path: Path) -> list[dict]:
    with path.open("r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, list):
        raise SystemExit(f"[guard] {path} must contain a JSON list")
    return data


def save_items(path: Path, items: list[dict]) -> None:
    with path.open("w", encoding="utf-8") as fh:
        json.dump(items, fh, ensure_ascii=False, indent=2)
        fh.write("\n")


def normalize_destructive_statuses(items: list[dict]) -> int:
    changed = 0
    now = utc_stamp()
    for item in items:
        status = str(item.get("status") or "").lower()
        if status not in DESTRUCTIVE_STATUSES:
            continue
        reason = (
            item.get("health_reason")
            or item.get("disabled_reason")
            or item.get("status_note")
            or f"legacy_{status}_status"
        )
        item["status"] = REVIEW_STATUS
        item["health_reason"] = reason
        item.setdefault("health_checked_at", item.get("disabled_at") or now)
        item["previous_status"] = status
        item.pop("disabled_reason", None)
        item.pop("disabled_at", None)
        changed += 1
    return changed


def duplicate_ids(items: list[dict]) -> list[str]:
    counts = Counter(str(item.get("id") or "") for item in items)
    return sorted(key for key, count in counts.items() if key and count > 1)


def identity_keys(item: dict) -> set[str]:
    """Return stable identities so source ID aliases do not look like deletions."""
    keys: set[str] = set()
    camera_id = str(item.get("id") or "").strip()
    if camera_id:
        keys.add(f"id:{camera_id}")
    source = str(item.get("source") or "").strip().casefold()
    source_id = str(item.get("source_id") or item.get("original_id") or camera_id).strip()
    if source and source_id:
        keys.add(f"source:{source}:{source_id}")
    return keys


def preserve_missing_records(current: list[dict], previous: list[dict]) -> int:
    """Merge records omitted by a partial refresh back with their status intact.

    Upstream lists routinely come back incomplete (UTIC returned 12,440 and
    17,202 rows on consecutive runs). Being absent from a list says nothing
    about whether the stream plays, so only the absence itself is recorded.
    """
    current_keys = set().union(*(identity_keys(item) for item in current)) if current else set()
    now = utc_stamp()
    added = 0
    for old in previous:
        if not isinstance(old, dict) or not old.get("id"):
            continue
        if identity_keys(old) & current_keys:
            continue

        retained = dict(old)
        retained["status"] = str(retained.get("status") or "active")
        mark_source_missing(retained, now)
        current.append(retained)
        current_keys.update(identity_keys(retained))
        added += 1
    return added


def check_previous(current: list[dict], previous: list[dict], max_drop_ratio: float) -> list[str]:
    errors: list[str] = []
    current_keys = set().union(*(identity_keys(item) for item in current)) if current else set()
    if len(current) < len(previous) * (1 - max_drop_ratio):
        errors.append(
            f"camera count dropped too much: {len(previous):,} -> {len(current):,} "
            f"(limit {max_drop_ratio:.1%})"
        )
    missing_records = [item for item in previous if not (identity_keys(item) & current_keys)]
    missing_source_ids = sorted(str(item.get("id") or "") for item in missing_records)
    if len(missing_records) > max(25, int(len(previous) * max_drop_ratio)):
        sample = ", ".join(missing_source_ids[:12])
        errors.append(f"too many camera IDs disappeared: {len(missing_records):,}; sample: {sample}")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--path", default="cctv_data.json", help="CCTV data file to validate")
    parser.add_argument("--previous", help="previous CCTV data file for count/ID drop checks")
    parser.add_argument("--fix-statuses", action="store_true", help="convert destructive statuses to manual_check")
    parser.add_argument(
        "--carry-audit-flags",
        action="store_true",
        help="after a full refresh, keep the previous UTIC audit verdict for unchanged URLs",
    )
    parser.add_argument("--status-file", default=str(ROOT / "data" / "status.json"))
    parser.add_argument("--min-count", type=int, default=DEFAULT_MIN_COUNT)
    parser.add_argument("--max-drop-ratio", type=float, default=DEFAULT_MAX_DROP_RATIO)
    args = parser.parse_args()

    path = Path(args.path)
    items = load_items(path)

    auto_heal_changed = 0
    if path.name in {"cctv_data.json", "cctv_data_new.json"}:
        auto_heal_changed += apply_camera_id_aliases(items)
        auto_heal_changed += apply_golden_overrides(items)
        auto_heal_changed += apply_namyangju_golden_mappings(items)
        auto_heal_changed += apply_stream_names(items)

    status_changed = 0
    if args.fix_statuses:
        status_changed = normalize_destructive_statuses(items)

    preserved_missing = 0
    previous = load_items(Path(args.previous)) if args.previous else None
    if previous is not None:
        if path.name in {"cctv_data.json", "cctv_data_new.json"}:
            apply_camera_id_aliases(previous)
            apply_golden_overrides(previous)
            apply_namyangju_golden_mappings(previous)
        preserved_missing = preserve_missing_records(items, previous)

    restored = carried = 0
    if args.fix_statuses:
        checks = load_probe_checks(args.status_file)
        if args.carry_audit_flags and previous is not None:
            carried = carry_over_audit_flags(items, previous, checks)
        restored = restore_playable(items, checks)

    if auto_heal_changed or status_changed or preserved_missing or restored or carried:
        save_items(path, items)
        if status_changed:
            print(f"[guard] converted {status_changed:,} destructive statuses to manual_check")
        if auto_heal_changed:
            print(f"[guard] auto-healed {auto_heal_changed:,} aliases/overrides/golden mappings")
        if preserved_missing:
            print(f"[guard] preserved {preserved_missing:,} missing source records with their status")
        if carried:
            print(f"[guard] kept {carried:,} UTIC audit flags across the refresh")
        if restored:
            print(f"[guard] restored {restored:,} cameras verified playable by recent probes")
        if path.name == "cctv_data.json":
            try:
                from scripts.split_cctv_data import main as run_split
                run_split()
                print("[guard] synchronized data/cctv_core.json and data/cctv_extended.json")
            except Exception as exc:
                print(f"[guard] note: split_cctv_data could not be run: {exc}", file=sys.stderr)

    status_counts = Counter(str(item.get("status") or "") for item in items)
    source_counts = Counter(str(item.get("source") or "UNKNOWN") for item in items)
    errors: list[str] = []

    if len(items) < args.min_count:
        errors.append(f"camera count below minimum: {len(items):,} < {args.min_count:,}")

    destructive = sum(status_counts.get(status, 0) for status in DESTRUCTIVE_STATUSES)
    if destructive:
        errors.append(f"destructive statuses remain: {dict((s, status_counts[s]) for s in DESTRUCTIVE_STATUSES if status_counts[s])}")

    dupes = duplicate_ids(items)
    if dupes:
        errors.append(f"duplicate ids found: {len(dupes):,}; sample: {', '.join(dupes[:12])}")

    if previous is not None:
        errors.extend(check_previous(items, previous, args.max_drop_ratio))

    print(f"[guard] total={len(items):,}")
    print(f"[guard] status={dict(status_counts.most_common())}")
    print(f"[guard] top_sources={dict(source_counts.most_common(10))}")

    if errors:
        print("[guard] FAILED:", file=sys.stderr)
        for error in errors:
            print(f"  - {error}", file=sys.stderr)
        return 1

    print("[guard] OK: dataset preserved; review cameras remain visible")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
