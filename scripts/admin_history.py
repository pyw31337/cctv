#!/usr/bin/env python3
"""관리 화면·허브가 읽는 일별 누적 원장(data/admin/history.json)을 쌓는다 — LDS §20

서비스마다 다른 것은 admin/history_metrics.json 한 파일이다.

  {
    "unit": "건",
    "metrics": [
      {"key": "catalog", "label": "CCTV 카메라", "path": "cctv_data.json", "count": "len"},
      {"key": "coords",  "label": "좌표 있는 카메라", "path": "data/cctv_analysis.json", "count": "path:sections.catalog.with_coords"}
    ]
  }

count 규칙
  len              최상위 목록 길이(딕셔너리면 키 수)
  path:a.b.c       그 경로의 값(숫자) 또는 길이
  lines            줄 수
  bytes            파일 크기

쓰기
  python3 scripts/admin_history.py              # 오늘(KST) 한 점을 더한다
  python3 scripts/admin_history.py --backfill 10  # git 기록에서 과거 10일을 다시 세어 채운다(첫 배포용)
  python3 scripts/admin_history.py --check       # 쓰지 않고 지금 값만 보여 준다

원칙: 값은 저장소 파일을 실제로 열어 센 것만 쓴다. 못 세면 그 지표는 그날 비운다(0으로 채우지 않는다).
하루에 여러 번 돌아도 KST 날짜당 한 점만 남기고, 그날 마지막 값으로 덮어쓴다.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / "admin" / "history_metrics.json"
OUT = ROOT / "data" / "admin" / "history.json"
KST = timezone(timedelta(hours=9))
KEEP_DAYS = 90
MAX_BACKFILL_BYTES = 12_000_000       # git show 로 다시 열 파일 상한(큰 원장은 건너뛴다)


def load(path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def kst_day(iso):
    try:
        stamp = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return None
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    return stamp.astimezone(KST).date().isoformat()


def count(path: Path, how: str):
    if not path.exists():
        return None
    if how == "bytes":
        return path.stat().st_size
    if how == "lines":
        try:
            return sum(1 for _ in path.open(encoding="utf-8", errors="ignore"))
        except OSError:
            return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if how == "len":
        if isinstance(data, list):
            return len(data)
        if isinstance(data, dict):
            return len(data)
        return None
    if how.startswith("path:"):
        cur = data
        for part in how[5:].split("."):
            if isinstance(cur, dict):
                cur = cur.get(part)
            elif isinstance(cur, list) and part.isdigit():
                cur = cur[int(part)] if int(part) < len(cur) else None
            else:
                return None
        if isinstance(cur, (int, float)) and not isinstance(cur, bool):
            return int(cur)
        if isinstance(cur, (list, dict)):
            return len(cur)
        return None
    return None


def measure(rev: str | None = None):
    """rev 가 None 이면 작업 사본에서, 아니면 그 커밋의 파일 내용에서 센다."""
    values = {}
    for metric in (load(CONFIG, {}) or {}).get("metrics", []):
        rel = metric["path"]
        how = metric.get("count", "len")
        if rev is None:
            values[metric["key"]] = count(ROOT / rel, how)
            continue
        try:
            blob = subprocess.run(["git", "show", f"{rev}:{rel}"], cwd=ROOT, capture_output=True, timeout=60)
        except (subprocess.SubprocessError, OSError):
            values[metric["key"]] = None
            continue
        if blob.returncode != 0 or not blob.stdout:
            values[metric["key"]] = None
            continue
        if len(blob.stdout) > MAX_BACKFILL_BYTES:
            values[metric["key"]] = None
            continue
        with tempfile.NamedTemporaryFile("wb", suffix=Path(rel).suffix, delete=False) as fh:
            fh.write(blob.stdout)
            tmp = Path(fh.name)
        try:
            values[metric["key"]] = count(tmp, how)
        finally:
            tmp.unlink(missing_ok=True)
    return values


def git_days(rel: str, days: int):
    """그 파일이 바뀐 커밋을 KST 날짜별로 묶어 {날짜: 리비전} 을 만든다(그날 마지막 커밋)."""
    try:
        log = subprocess.run(["git", "log", "--format=%H %cI", "-n", "400", "--", rel], cwd=ROOT,
                             capture_output=True, text=True, timeout=120)
    except (subprocess.SubprocessError, OSError):
        return {}
    if log.returncode != 0:
        return {}
    by_day = {}
    for line in log.stdout.splitlines():
        parts = line.split()
        if len(parts) < 2:
            continue
        rev, stamp = parts[0], parts[1]
        day = kst_day(stamp)
        if day and day not in by_day:
            by_day[day] = rev          # git log 는 최신순 — 그날 첫 줄이 마지막 커밋
    return dict(sorted(by_day.items())[-days:])


def merge(points, new_point):
    by_day = {p["date"]: p for p in points if isinstance(p, dict) and p.get("date")}
    by_day[new_point["date"]] = new_point
    cutoff = (datetime.now(KST).date() - timedelta(days=KEEP_DAYS)).isoformat()
    return [by_day[d] for d in sorted(by_day) if d >= cutoff]


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--backfill", type=int, default=0)
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args(argv)

    cfg = load(CONFIG)
    if not cfg or not cfg.get("metrics"):
        print("admin/history_metrics.json 이 없습니다")
        return 1

    history = load(OUT, {}) or {}
    points = history.get("points", [])

    if args.check:
        print("지금 값:", json.dumps(measure(), ensure_ascii=False))
        print("기록:", len(points), "점", points[-3:] if points else "")
        return 0

    if args.backfill > 0:
        per_metric = {}
        for metric in cfg["metrics"]:
            for day, rev in git_days(metric["path"], args.backfill).items():
                per_metric.setdefault(day, {})[metric["key"]] = rev
        filled = 0
        for day in sorted(per_metric):
            revs_by_key = per_metric[day]
            kpis, stamp = {}, f"{day}T00:00:00+09:00"
            for key, rev in revs_by_key.items():
                metric = next(m for m in cfg["metrics"] if m["key"] == key)
                value = measure(rev).get(key)
                if value is not None:
                    kpis[key] = value
                    stamp_at = subprocess.run(["git", "show", "-s", "--format=%cI", rev], cwd=ROOT,
                                              capture_output=True, text=True).stdout.strip()
                    if stamp_at:
                        stamp = stamp_at
            if kpis:
                points = merge(points, {"date": day, "built_at": stamp, "kpis": kpis})
                filled += 1
        print(f"과거 {filled}일을 git 기록에서 다시 셌습니다")

    now = datetime.now(KST)
    today = now.date().isoformat()
    kpis = {k: v for k, v in measure().items() if v is not None}
    points = merge(points, {"date": today, "built_at": now.astimezone(timezone.utc).isoformat(timespec="seconds"), "kpis": kpis})
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"schema": "lets_service_admin_history_v1", "unit": cfg.get("unit", "건"),
                               "points": points}, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"{today} 기록: " + ", ".join(f"{k} {v:,}" for k, v in kpis.items()) + f" · 누적 {len(points)}점")
    return 0


if __name__ == "__main__":
    sys.exit(main())
