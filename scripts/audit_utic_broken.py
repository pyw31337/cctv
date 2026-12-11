#!/usr/bin/env python3
"""
UTIC 전수 audit — non-Z3 (E-prefix) + LEGACY (L-prefix) 카메라가 cctv-proxy /utic 워커에서
HTTP 404 를 반환하면 cctv_data.json 에 status='manual_check' 로 마킹.

전략:
  - 병렬 호출 (worker 20개) 로 빠르게 검증
  - HTTP 404 만 broken 처리 (timeout/네트워크 오류는 일시적일 수 있으니 무시)
  - 이전엔 manual_check/disabled 였지만 이번에 ok 인 카메라는 status='active' 로 회복
  - data/utic_audit_history.json 에 결과 누적 (디버깅/모니터링용)

P0-3 정정:
  - 이미 직접 스트림 주소(.m3u8/.mp4)인 카메라는 워커 /utic 을 거치지 않고 그
    주소를 직접 찐다. 워커는 쿼리가 없는 직접 URL 에 404 를 내서 멀쩡한 직영
    카메라(L180075/L180076)를 broken 으로 찍었다.
  - 최근 카나리에서 통과한 카메라는 404 판정에서 제외한다 (실측이 감사보다 우선).
"""
import calendar
import json
import os
import sys
import time
import urllib.parse
import urllib.request
import urllib.error
import ssl
from concurrent.futures import ThreadPoolExecutor, as_completed

from cctv_runtime import worker_proxy_base

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CCTV_DATA = os.path.join(ROOT, "cctv_data.json")
AUDIT_LOG = os.path.join(ROOT, "data", "utic_audit_history.json")
CANARY_STATUS_FILE = os.path.join(ROOT, "data", "canary_status.json")
# 카나리 통과 기록이 이 시간 안에 있으면 감사 404 판정을 뒤집는다.
CANARY_OK_MAX_AGE_HOURS = 48
WORKER = f"{worker_proxy_base()}/utic"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (cctv-audit/1.0; +https://pyw31337.github.io/cctv/)",
    "Origin": "https://pyw31337.github.io",
    "Referer": "https://pyw31337.github.io/cctv/",
}
TIMEOUT = 10
MAX_WORKERS = 20

ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE


def is_target(cam):
    """audit 대상: source=UTIC 이고 kind=Z3 가 아닌 카메라 (L-prefix legacy 포함)."""
    if cam.get("source") != "UTIC":
        return False
    url = cam.get("url", "")
    if "kind=Z3" in url:
        return False  # Z3 는 z3_cache 경로로 따로 처리
    cid = cam.get("id", "")
    return cid.startswith("L") or cid.startswith("E")


def is_direct_stream_url(url):
    """이 URL이 이미 재생 가능한 직접 스트림 주소인가.

    UTIC JSP 엔드포인트가 아니라 .m3u8/.mp4 같은 미디어 URL이면 워커 /utic을
    거치지 않고 그 주소를 직접 찔러야 한다. 워커는 쿼리가 없는 직접 URL에 404를
    내서 멀쩡한 직영 카메라(L180075 마석사거리, L180076 마석윗3)를 broken으로
    찍었다. 직접 스트림은 HTTP 200·정상 HLS 매니페스트로 확인됐다.
    """
    try:
        path = urllib.parse.urlparse(url).path.lower()
    except Exception:
        return False
    return path.endswith(".m3u8") or path.endswith(".mp4") or ".m3u8" in path


def probe_direct_stream(url):
    """직접 스트림 URL을 찔러 ok/404/기타로 분류 (워커 경유 없음)."""
    try:
        req = urllib.request.Request(url, headers=HEADERS)
        r = urllib.request.urlopen(req, timeout=TIMEOUT, context=ctx)
        body = r.read(500).decode(errors="replace").strip()
        if body.startswith("#EXTM3U") or body.startswith("http") or "#EXTINF" in body:
            return "ok"
        return f"weird_{r.status}"
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return "404"
        return f"http_{e.code}"
    except Exception as e:
        return f"err_{type(e).__name__}"


def load_canary_ok_ids():
    """최근 카나리에서 통과한 카메라 ID 집합 (감사 오탐의 두 번째 방어선).

    카나리는 실제 HLS 세그먼트 도달을 확인하므로, 워커 404 판정보다 실측이
    우선한다. data/canary_status.json 이 없거나 오래됐으면 빈 집합을 내어
    기존 감사 동작을 그대로 유지한다.
    """
    try:
        with open(CANARY_STATUS_FILE, "r", encoding="utf-8") as f:
            snapshot = json.load(f)
    except (OSError, ValueError):
        return set()
    ok_ids = set()
    now = time.time()
    for cid, rec in (snapshot.get("cameras") or {}).items():
        if not isinstance(rec, dict) or not rec.get("ok"):
            continue
        checked_at = rec.get("checked_at") or snapshot.get("generated_at") or ""
        try:
            checked_ts = calendar.timegm(time.strptime(checked_at, "%Y-%m-%dT%H:%M:%SZ"))
        except (ValueError, TypeError):
            continue
        if now - checked_ts <= CANARY_OK_MAX_AGE_HOURS * 3600:
            ok_ids.add(cid)
    return ok_ids


def check_one(cam):
    """한 카메라를 worker /utic 으로 호출해 ok/404/기타 분류."""
    url = cam.get("url", "")
    # P0-3: 이미 직접 스트림 주소인 카메라는 워커를 거치지 않고 직접 찐다.
    if is_direct_stream_url(url):
        return cam["id"], probe_direct_stream(url)
    try:
        qs = urllib.parse.urlparse(url).query
    except Exception:
        return cam["id"], "bad_url"
    target = f"{WORKER}?{qs}"
    try:
        req = urllib.request.Request(target, headers=HEADERS)
        r = urllib.request.urlopen(req, timeout=TIMEOUT, context=ctx)
        body = r.read(500).decode(errors="replace").strip()
        if body.startswith("http") or body.startswith("#EXTM3U"):
            return cam["id"], "ok"
        return cam["id"], f"weird_{r.status}"
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return cam["id"], "404"
        return cam["id"], f"http_{e.code}"
    except Exception as e:
        return cam["id"], f"err_{type(e).__name__}"


def main(limit=None):
    with open(CCTV_DATA, "r", encoding="utf-8") as f:
        data = json.load(f)

    targets = [c for c in data if is_target(c)]
    if limit:
        targets = targets[:limit]
    print(f"[audit] targets: {len(targets):,} cameras", flush=True)

    results = {}
    t0 = time.time()
    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as exe:
        futs = {exe.submit(check_one, c): c for c in targets}
        done = 0
        for fut in as_completed(futs):
            cid, status = fut.result()
            results[cid] = status
            done += 1
            if done % 200 == 0:
                pct = done * 100 / len(targets)
                print(
                    f"[audit] progress {done}/{len(targets)} "
                    f"({pct:.1f}%, {time.time()-t0:.0f}s)",
                    flush=True,
                )

    by_status = {}
    for cid, s in results.items():
        by_status.setdefault(s, []).append(cid)
    print("[audit] result breakdown:")
    for s, ids in sorted(by_status.items(), key=lambda kv: -len(kv[1])):
        print(f"  {s:18s} {len(ids):5d}")

    broken_ids = set(by_status.get("404", []))
    ok_ids = set(by_status.get("ok", []))

    # P0-3: 최근 카나리 통과 카메라는 감사 404 판정에서 제외한다. 카나리는 실제 HLS
    # 세그먼트 도달을 확인하므로 워커 404보다 실측이 우선한다. 제외된 카메라는
    # 아래 회복 경로를 타서 다음 실행에서 status='active'로 돌아간다.
    canary_ok = load_canary_ok_ids()
    canary_rescued = broken_ids & canary_ok
    if canary_rescued:
        print(f"[audit] canary allowlist rescued {len(canary_rescued)} camera(s) from 404: {sorted(canary_rescued)[:20]}")
        broken_ids -= canary_ok
        ok_ids |= canary_rescued
    print(f"[audit] confirmed broken (404): {len(broken_ids)}, ok: {len(ok_ids)}")

    # === cctv_data.json status 업데이트 ===
    now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    newly_flagged = 0
    recovered = 0
    for cam in data:
        cid = cam.get("id", "")
        if cid in broken_ids:
            if cam.get("status") != "manual_check" or cam.get("health_reason") != "utic_audit_http_404":
                cam["status"] = "manual_check"
                cam["health_reason"] = "utic_audit_http_404"
                cam["health_checked_at"] = now_iso
                cam.pop("disabled_reason", None)
                cam.pop("disabled_at", None)
                newly_flagged += 1
        elif cid in ok_ids:
            # 회복: 이전 audit 에서 manual_check/disabled 였으면 active 로 복귀
            if (
                cam.get("status") in ("manual_check", "disabled")
                and (cam.get("health_reason") == "utic_audit_http_404" or cam.get("disabled_reason") == "utic_audit_http_404")
            ):
                cam["status"] = "active"
                cam.pop("health_reason", None)
                cam.pop("health_checked_at", None)
                cam.pop("disabled_reason", None)
                cam.pop("disabled_at", None)
                cam["recovered_at"] = now_iso
                recovered += 1

    print(
        f"[audit] cctv_data.json delta: {newly_flagged} newly flagged for review, {recovered} recovered"
    )

    with open(CCTV_DATA, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    print(f"[audit] wrote {CCTV_DATA}")

    # === audit log 누적 ===
    os.makedirs(os.path.dirname(AUDIT_LOG), exist_ok=True)
    if os.path.exists(AUDIT_LOG):
        with open(AUDIT_LOG, "r", encoding="utf-8") as f:
            history = json.load(f)
        if not isinstance(history, list):
            history = []
    else:
        history = []
    history.append(
        {
            "audited_at": now_iso,
            "targets": len(targets),
            "broken": len(broken_ids),
            "ok": len(ok_ids),
            "newly_flagged": newly_flagged,
            "recovered": recovered,
            "elapsed_sec": int(time.time() - t0),
        }
    )
    history = history[-90:]  # 최근 90 회만 유지
    with open(AUDIT_LOG, "w", encoding="utf-8") as f:
        json.dump(history, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    limit = None
    if len(sys.argv) > 1:
        try:
            limit = int(sys.argv[1])
        except ValueError:
            pass
    main(limit=limit)
