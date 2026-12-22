"""카메라 상태(active / manual_check) 판정 규칙을 한 곳에 모은다.

예전에는 수집·감사·점검 작업이 각자 status 를 덮어써서 서로의 결과를 되돌렸다.
- 원천 목록이 부분 응답을 주면 빠진 카메라 수천 대가 즉시 '점검 중'이 됐다.
- 감사가 404 로 표시한 카메라를 다음 갱신이 근거 없이 active 로 되살렸다.
- 점검이 실제 재생 응답을 확인해도 카탈로그 상태에는 반영되지 않았다.

원칙: 목록에서 빠진 것, 타임아웃, 프록시 5xx 는 카메라 고장의 증거가 아니다.
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

from daejeon_streams import is_daejeon_camera

ROOT = Path(__file__).resolve().parent
STATUS_FILE = ROOT / "data" / "status.json"

REVIEW_STATUS = "manual_check"
REASON_SOURCE_MISSING = "missing_from_latest_source_refresh"
REASON_GITS_MISSING = "stream_missing_latest_gits_ingest"
REASON_UTIC_AUDIT = "utic_audit_http_404"
SOURCE_MISSING_REASONS = {REASON_SOURCE_MISSING, REASON_GITS_MISSING}

VERDICT_OK = "ok"
VERDICT_FAILING = "failing"

OK_MAX_AGE = timedelta(hours=72)
FAILING_MAX_AGE = timedelta(days=8)
# '목록 누락' 강등은 애초에 고장의 증거가 없었으므로 한 바퀴(약 8일) 안의 성공이면 충분하다.
UNPROVEN_OK_MAX_AGE = timedelta(days=8)
FAILING_MIN_CONSECUTIVE = 2
# 서버가 '그 스트림은 없다/열 수 없다'고 답한 경우만 고장의 증거로 본다.
DEFINITIVE_FAILURES = {
    "not_found",
    "gits_source_missing",
    "z3_stream_missing",
    "ntic_stream_missing",
    "auth_or_token",
    "token_or_manifest",
}


def parse_time(value) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def load_probe_checks(path: Path | str = STATUS_FILE) -> dict:
    """순환 점검의 카메라별 결과. 파일이 없거나 깨졌으면 빈 dict(증거 없음)."""
    try:
        with open(path, encoding="utf-8") as fh:
            checks = json.load(fh).get("camera_checks")
    except (OSError, ValueError, AttributeError):
        return {}
    return checks if isinstance(checks, dict) else {}


def probe_verdict(entry, now: datetime | None = None, ok_max_age: timedelta = OK_MAX_AGE) -> str | None:
    """점검 기록 하나를 'ok' / 'failing' / None(판단 불가)으로 해석한다."""
    if not isinstance(entry, dict):
        return None
    checked_at = parse_time(entry.get("last_checked_at"))
    if checked_at is None:
        return None
    age = (now or datetime.now(timezone.utc)) - checked_at

    if entry.get("last_ok"):
        # 대전 MP4 는 점검 경로가 막혀도 '정상 추정'으로 기록해 왔다. 확인된 것이 아니다.
        unverified = entry.get("unverified", entry.get("region") == "DAEJEON")
        return VERDICT_OK if not unverified and age <= ok_max_age else None

    if age > FAILING_MAX_AGE or entry.get("last_category") not in DEFINITIVE_FAILURES:
        return None
    consecutive = entry.get("consecutive_failures")
    if consecutive is None:
        # 연속 횟수를 기록하기 전의 항목: 한 번도 성공한 적이 없을 때만 확정한다.
        never_worked = not entry.get("success_count") and int(entry.get("failure_count") or 0) >= 3
        return VERDICT_FAILING if never_worked else None
    return VERDICT_FAILING if int(consecutive) >= FAILING_MIN_CONSECUTIVE else None


def mark_source_missing(item: dict, now_iso: str) -> None:
    """원천 목록에서 빠졌다는 사실만 기록한다. 재생 상태(status)는 바꾸지 않는다."""
    item.setdefault("source_missing_since", now_iso)
    item["source_missing_last_seen_at"] = now_iso


def _activate(item: dict) -> None:
    item["status"] = "active"
    for key in ("health_reason", "health_checked_at", "previous_status"):
        item.pop(key, None)


def restore_playable(items: list[dict], checks: dict, now: datetime | None = None) -> int:
    """점검에서 재생 응답이 확인된 '점검 중' 카메라를 되살린다."""
    restored = 0
    for item in items:
        if item.get("status") != REVIEW_STATUS:
            continue
        reason = item.get("health_reason")
        if reason in SOURCE_MISSING_REASONS:
            max_age = UNPROVEN_OK_MAX_AGE
        elif reason == REASON_UTIC_AUDIT:
            max_age = OK_MAX_AGE
        else:
            continue
        # 대전은 점검 서버가 접속할 수 없어 재생 증거가 영영 생기지 않는다. 두 사유 모두
        # 고장의 증거가 아니므로(앱은 /utic 을 거치지 않는다) 증거를 기다리지 않고 푼다.
        if is_daejeon_camera(item):
            _activate(item)
            restored += 1
            continue
        if probe_verdict(checks.get(str(item.get("id"))), now, max_age) == VERDICT_OK:
            _activate(item)
            restored += 1
    return restored


def carry_over_audit_flags(
    items: list[dict], previous: list[dict], checks: dict, now: datetime | None = None
) -> int:
    """전체 갱신이 감사의 404 판정을 근거 없이 지우지 않게 한다.

    원천이 새 주소를 줬거나 점검에서 재생이 확인됐으면 판정을 이어받지 않는다.
    """
    flagged = {
        str(old.get("id")): old
        for old in previous
        if old.get("status") == REVIEW_STATUS and old.get("health_reason") == REASON_UTIC_AUDIT
    }
    carried = 0
    for item in items:
        old = flagged.get(str(item.get("id")))
        if not old or is_daejeon_camera(item) or item.get("status") != "active" or item.get("url") != old.get("url"):
            continue
        if probe_verdict(checks.get(str(item.get("id"))), now) == VERDICT_OK:
            continue
        item["status"] = REVIEW_STATUS
        item["health_reason"] = REASON_UTIC_AUDIT
        item["health_checked_at"] = old.get("health_checked_at")
        carried += 1
    return carried
