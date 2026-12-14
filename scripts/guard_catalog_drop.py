#!/usr/bin/env python3
"""Block a Pages deploy when the catalog shrinks sharply versus live.

The guarded catalog is ``data/world_tour_cams.json``: its total entry
count and its verified subset (``playbackStatus == "verified"``) are
compared with the copy currently served from GitHub Pages.  A drop of
more than 10% in total or more than 5% in the verified subset blocks
the deploy unless a single-use approval record matches the measured
live/candidate snapshots exactly and is still inside its 24-hour
window.  Because the approval is bound to both snapshots'
``generatedAt`` values and counts, it cannot pass a different drop:
once this deploy lands, the live snapshot changes and the same record
no longer matches.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from normalize_world_tour_meta import normalize_file  # noqa: E402

TOTAL_MAX_DROP = 0.10
VERIFIED_MAX_DROP = 0.05
APPROVAL_MAX_WINDOW = timedelta(hours=24)
CATALOG_PATH = "data/world_tour_cams.json"


def parse_time(value: object) -> datetime:
    text = str(value or "").strip()
    parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError(f"시간에 시간대가 없습니다: {text!r}")
    return parsed.astimezone(timezone.utc)


def snapshot(payload: object, label: str) -> dict:
    if not isinstance(payload, dict):
        raise ValueError(f"{label} 카탈로그가 JSON 객체가 아닙니다")
    meta = payload.get("collectionMeta")
    meta = meta if isinstance(meta, dict) else {}
    items = payload.get("items")
    if not isinstance(items, list):
        items = payload.get("cams")
    if isinstance(items, list):
        total = len(items)
        verified = sum(
            1
            for cam in items
            if isinstance(cam, dict) and cam.get("playbackStatus") == "verified"
        )
    else:
        total = int(meta.get("itemCount") or payload.get("itemCount") or 0)
        counts = meta.get("playbackCounts") or payload.get("playbackCounts")
        verified = int(counts.get("verified") or 0) if isinstance(counts, dict) else 0
    generated_at = str(payload.get("generatedAt") or "").strip()
    if total <= 0 or not 0 <= verified <= total or not generated_at:
        raise ValueError(
            f"{label} 카탈로그 실측값이 비정상입니다: "
            f"total={total} verified={verified} generatedAt={generated_at!r}"
        )
    item_count = meta.get("itemCount", payload.get("itemCount"))
    if isinstance(item_count, int) and item_count != total:
        raise ValueError(f"{label} itemCount({item_count})와 실제 건수({total})가 다릅니다")
    counts = meta.get("playbackCounts") or payload.get("playbackCounts")
    if isinstance(counts, dict) and isinstance(counts.get("verified"), int):
        if counts["verified"] != verified:
            raise ValueError(
                f"{label} playbackCounts.verified({counts['verified']})와 "
                f"실제 검증본({verified})이 다릅니다"
            )
    return {"total": total, "verified": verified, "generated_at": generated_at}


def load_live(url: str) -> dict:
    last_error: Exception | None = None
    for attempt in range(3):
        try:
            request = urllib.request.Request(
                url,
                headers={"Cache-Control": "no-cache", "User-Agent": "cctv-deploy-guard"},
            )
            with urllib.request.urlopen(request, timeout=30) as response:
                return snapshot(json.loads(response.read().decode("utf-8")), "라이브")
        except (OSError, ValueError, urllib.error.URLError) as error:
            last_error = error
            if attempt < 2:
                time.sleep(5)
    raise RuntimeError(f"라이브 카탈로그를 읽지 못했습니다: {last_error}")


def approval_errors(path: Path, live: dict, candidate: dict, now: datetime) -> list[str]:
    if not path.is_file():
        return [f"승인 기록이 없습니다: {path}"]
    try:
        approval = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        return [f"승인 기록을 읽지 못했습니다: {error}"]
    if not isinstance(approval, dict):
        return ["승인 기록이 JSON 객체가 아닙니다"]
    errors: list[str] = []
    if approval.get("catalog") != CATALOG_PATH:
        errors.append(f"catalog가 {CATALOG_PATH}가 아닙니다")
    if approval.get("single_use") is not True:
        errors.append("single_use가 true가 아닙니다")
    if not str(approval.get("reason") or "").strip():
        errors.append("reason이 비어 있습니다")
    for side, measured in (("live", live), ("candidate", candidate)):
        recorded = approval.get(side)
        if recorded != measured:
            errors.append(f"{side} 실측값 불일치: 기록={recorded} 실측={measured}")
    try:
        approved_at = parse_time(approval.get("approved_at"))
        expires_at = parse_time(approval.get("expires_at"))
    except ValueError as error:
        errors.append(str(error))
    else:
        if expires_at <= approved_at:
            errors.append("expires_at가 approved_at보다 이릅니다")
        if expires_at - approved_at > APPROVAL_MAX_WINDOW:
            errors.append("승인 유효기간이 24시간을 넘습니다")
        if approved_at > now + timedelta(minutes=5):
            errors.append("approved_at가 미래입니다")
        if now > expires_at:
            errors.append(f"승인이 만료됐습니다: {expires_at.isoformat()}")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate", default=CATALOG_PATH)
    parser.add_argument(
        "--live-url", default="https://pyw31337.github.io/cctv/data/world_tour_cams.json"
    )
    parser.add_argument("--approval", default=".github/catalog-drop-approval.json")
    args = parser.parse_args()
    # 수기 편집으로 남은 집계값(itemCount·playbackCounts 등)은 배포를 막을
    # 이유가 아니라 고쳐서 내보낼 데이터다. 항목 목록에서 다시 계산하고
    # 무엇이 어긋나 있었는지 로그에 남긴다. 이렇게 해야 카탈로그와 무관한
    # 변경까지 같은 이유로 막히지 않는다(2026-12-14 #140 수기 편집 이후
    # Deploy GitHub Pages 5회 연속 차단).
    try:
        repaired = normalize_file(Path(args.candidate))
    except (OSError, ValueError) as error:
        print(f"::error::후보 카탈로그를 읽지 못했습니다: {error}")
        return 1
    if repaired:
        print(
            "::warning::후보 카탈로그의 집계값이 항목 목록과 달라 다시 계산했습니다: "
            + ", ".join(repaired)
        )
    try:
        candidate = snapshot(
            json.loads(Path(args.candidate).read_text(encoding="utf-8")), "후보"
        )
        live = load_live(args.live_url)
    except (OSError, RuntimeError, ValueError) as error:
        print(f"::error::급감 가드가 실측에 실패해 배포를 차단합니다: {error}")
        return 1
    total_drop = (live["total"] - candidate["total"]) / live["total"]
    verified_drop = (
        (live["verified"] - candidate["verified"]) / live["verified"]
        if live["verified"]
        else 0.0
    )
    print(f"라이브: 총량 {live['total']} 검증본 {live['verified']} ({live['generated_at']})")
    print(
        f"후보: 총량 {candidate['total']} 검증본 {candidate['verified']} "
        f"({candidate['generated_at']})"
    )
    print(f"변화: 총량 {-total_drop:+.1%} 검증본 {-verified_drop:+.1%}")
    exceeded = []
    if total_drop > TOTAL_MAX_DROP:
        exceeded.append(f"총량 {total_drop:.1%} 감소 (한계 {TOTAL_MAX_DROP:.0%})")
    if verified_drop > VERIFIED_MAX_DROP:
        exceeded.append(f"검증본 {verified_drop:.1%} 감소 (한계 {VERIFIED_MAX_DROP:.0%})")
    if not exceeded:
        print("급감 가드 통과: 한계 이내입니다.")
        return 0
    errors = approval_errors(Path(args.approval), live, candidate, datetime.now(timezone.utc))
    if errors:
        print(f"::error::급감 가드 차단: {', '.join(exceeded)}")
        for error in errors:
            print(f"::error::승인 기록 문제: {error}")
        print("의도한 감소라면 아래 실측값으로 승인 기록을 새로 적어 PR로 올려주세요:")
        print(json.dumps({"live": live, "candidate": candidate}, ensure_ascii=False, indent=2))
        return 1
    print(
        "급감 가드 통과: 실측값과 일치하는 1회용 승인 기록으로 이번 배포만 허용합니다. "
        "배포 후 라이브 스냅샷이 바뀌므로 같은 기록은 다시 쓸 수 없습니다."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
