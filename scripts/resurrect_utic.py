#!/usr/bin/env python3
"""
UTIC audit 으로 manual_check 처리된 카메라들을 살릴 방법을 시도.

배경:
  - audit_utic_broken.py 가 cctv-proxy worker /utic 에서 HTTP 404 를 받은 카메라를
    status='manual_check' 로 마킹함. 하지만 100개 표본 검증 결과 56% 가 UTIC API 에서
    여전히 살아있는 정보를 반환함. cctv_data.json 의 url 이 stale 한 게 원인.
  - 따라서 UTIC API getCctvInfoById.do 로 fresh 정보를 받아 URL 을 재구성하고,
    worker /utic 으로 한 번 더 검증해 OK 면 status='active' 로 복원.

처리 흐름:
  1) status='manual_check' 또는 legacy disabled 이면서 utic_audit_http_404 카메라 모두 대상
  2) UTIC API 로 새 정보 fetch (CCTVIP/KIND/CCTVNAME/CH/ID/PASSWD/PORT)
  3) 응답 정보로 URL 재구성 (renew_cctv_urls.construct_url 로직 재사용)
  4) 새 URL 을 cctv-proxy /utic 으로 검증 - OK (http URL or m3u8) 면 부활
  5) 부활: cctv.url 갱신, status='active', resurrected_at 기록
"""
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
import urllib.error
import ssl
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from cctv_runtime import atomic_write_json, first_env, public_proxy_base, sanitize_utic_payload, worker_proxy_base

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CCTV_DATA = os.path.join(ROOT, "cctv_data.json")
AUDIT_LOG = os.path.join(ROOT, "data", "utic_audit_history.json")

UTIC_INFO_URL = "https://www.utic.go.kr/map/getCctvInfoById.do"
UTIC_KEY = first_env("UTIC_API_KEY", "UTIC_KEY")
WORKER = f"{worker_proxy_base()}/utic"
# The app plays UTIC through Oracle, so Oracle is the verdict. The Worker lacks
# newer extractors and returns 404 for cameras Oracle serves.
ORACLE = f"{public_proxy_base()}/utic"
# Hosts Oracle cannot reach but browsers can: /utic redirects straight to them,
# and the overseas CI runner cannot fetch them, so the redirect itself is the evidence.
DIRECT_REDIRECT_HOSTS = tuple(h for h in os.environ.get("UTIC_DIRECT_HOSTS", "its.sc.go.kr").split(",") if h.strip())

HEADERS = {
    "User-Agent": "Mozilla/5.0 (cctv-resurrect/1.0; +https://pyw31337.github.io/cctv/) Chrome/120",
    "Referer": "https://www.utic.go.kr/",
}
TIMEOUT = 8
MAX_WORKERS = 15
STREAM_ID_RE = re.compile(r"/media/([A-Za-z0-9_-]+)/", re.IGNORECASE)

ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE


def fetch_api_info(cctv_id):
    """UTIC getCctvInfoById.do 호출, JSON 정보 반환 or None."""
    url = f"{UTIC_INFO_URL}?cctvId={cctv_id}"
    try:
        r = urllib.request.urlopen(urllib.request.Request(url, headers=HEADERS), timeout=TIMEOUT, context=ctx)
        body = r.read().decode(errors="replace").strip()
        if not body.startswith("{"):
            return None
        info = json.loads(body)
        # 유효성: 최소한 CCTVIP 나 MOVIE 있어야 함
        ip = info.get("CCTVIP") or info.get("cctvIp") or ""
        if not (ip or info.get("MOVIE") or info.get("PASSWD")):
            return None
        # ip=='0' 인 경우는 stream id 가 없으니 무시
        if ip == "0":
            return None
        return info
    except Exception:
        return None


def construct_url(cctv_id, info):
    """renew_cctv_urls.construct_url 로직 재사용 (특수 케이스 + general)."""
    cctv_ip = info.get("CCTVIP") or info.get("cctvIp") or ""
    cctv_name = info.get("CCTVNAME") or info.get("cctvName") or ""
    kind = info.get("KIND") or info.get("kind") or ""

    # 한강·금강·낙동강·영산강 특수 케이스
    if cctv_id.startswith("E61"):
        return f"https://www.nakdongriver.go.kr/sumun/popup/cctvView.do?Obscd={info.get('ID', '')}"
    if cctv_id.startswith("E60"):
        return f"https://hrfco.go.kr/sumun/cctvPopup.do?Obscd={info.get('ID', '')}"
    if cctv_id.startswith("E62"):
        return f"https://www.geumriver.go.kr/html/sumun/rtmpView.jsp?wlobscd={info.get('PASSWD', '')}&cctvcd={info.get('ID', '')}"
    if cctv_id.startswith("E63"):
        return f"https://www.yeongsanriver.go.kr/sumun/videoDetail.do?wlobscd={info.get('PASSWD', '')}"

    # Direct stream servers
    if cctv_ip in ("210.95.12.126", "211.114.87.164"):
        sid = info.get("ID")
        if sid:
            return f"http://{cctv_ip}/media/{sid}/chunklist.m3u8"
    if cctv_ip == "211.57.45.101":
        sid = info.get("ID")
        if sid and (sid.startswith("L") or "_video" in sid):
            return f"https://211.57.45.101/media/{sid}/chunklist.m3u8"
    if cctv_id.startswith("L12") and (info.get("ID", "").startswith("cctv_")):
        return f"https://trafficcctv.paju.go.kr/live/{info.get('ID')}.stream/playlist.m3u8"

    # General: openDataCctvStream.jsp. The proxy injects the server-side key.
    encoded_name = urllib.parse.quote(urllib.parse.quote(cctv_name))
    params = [
        ("cctvid", cctv_id),
        ("cctvName", encoded_name),
        ("kind", kind),
        ("cctvip", cctv_ip),
        ("cctvch", info.get("CH") or "null"),
        ("id", info.get("ID") or "null"),
        ("cctvpasswd", info.get("PASSWD") or "null"),
        ("cctvport", info.get("PORT") or "null"),
    ]
    qs = "&".join(f"{k}={v}" for k, v in params)
    return f"https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp?{qs}"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirect, urllib.request.HTTPSHandler(context=ctx))


def verify_resolver(resolver_base, qs, opener=None, timeout=None):
    """Call a /utic resolver; True when it yields a playable stream."""
    opener = opener or _NO_REDIRECT_OPENER
    target = f"{resolver_base}?{qs}"
    try:
        r = opener.open(urllib.request.Request(target, headers=HEADERS), timeout=timeout or TIMEOUT)
        body = r.read(500).decode(errors="replace").strip()
        return body.startswith("http") or body.startswith("#EXTM3U")
    except urllib.error.HTTPError as exc:
        if exc.code not in (301, 302, 303, 307, 308):
            return False
        location = exc.headers.get("Location", "")
        host = urllib.parse.urlparse(location).hostname or ""
        if any(host == d.strip() for d in DIRECT_REDIRECT_HOSTS):
            return True
        location = urllib.parse.urljoin(resolver_base, location)
        try:
            r = urllib.request.urlopen(urllib.request.Request(location, headers=HEADERS), timeout=timeout or TIMEOUT, context=ctx)
            return r.read(500).decode(errors="replace").strip().startswith("#EXTM3U")
        except Exception:
            return False
    except Exception:
        return False


def verify_worker(url):
    """Oracle (the playback path) first, then the Worker; True if either serves it."""
    try:
        qs = urllib.parse.urlparse(url).query
    except Exception:
        return False
    if not qs:
        return False
    return verify_resolver(ORACLE, qs) or verify_resolver(WORKER, qs)


def verify_direct_stream(url):
    """Direct HLS/MP4 URL 은 worker 가 아니라 원본을 직접 짧게 확인한다."""
    if not url or not url.startswith(("http://", "https://")):
        return False
    try:
        req = urllib.request.Request(url, headers=HEADERS, method="GET")
        r = urllib.request.urlopen(req, timeout=TIMEOUT, context=ctx)
        body = r.read(512).decode(errors="replace").strip()
        content_type = (r.headers.get("Content-Type") or "").lower()
        if body.startswith("#EXTM3U"):
            return True
        if "mpegurl" in content_type or "mp4" in content_type:
            return True
        return 200 <= getattr(r, "status", 0) < 300 and url.endswith((".m3u8", ".mp4"))
    except Exception:
        return False


JEJU_TIMEOUT = 20
_JEJU_SLOTS = threading.Semaphore(3)
JEJU_SHORT_ID = re.compile(r"^[A-Za-z]\d{1,5}$")


def jeju_stream_id(url):
    """UTIC kind=K 제주 카메라는 앱이 /jeju?id=<id> 로 재생하므로 같은 경로로 확인한다."""
    q = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(url or "").query))
    sid = q.get("id") or ""
    return sid if q.get("kind") == "K" and JEJU_SHORT_ID.match(sid) else None


def is_proxy_wrapped_stream_url(url):
    """프록시가 감싼 직접 스트림(`/proxy?url=<...m3u8|mp4>`)인가."""
    try:
        q = urllib.parse.parse_qs(urllib.parse.urlparse(url or "").query)
    except Exception:
        return False
    inner = (q.get("url") or [""])[0]
    if not inner.startswith(("http://", "https://")):
        return False
    try:
        return urllib.parse.urlparse(inner).path.lower().endswith((".m3u8", ".mp4"))
    except Exception:
        return False


def verify_url(url):
    jeju_id = jeju_stream_id(url)
    if jeju_id:
        # 제주는 가정망 중계를 거치고 사이트가 대량 토큰 수집을 금지하므로 천천히 확인한다.
        with _JEJU_SLOTS:
            return verify_resolver(f"{public_proxy_base()}/jeju", urllib.parse.urlencode({"id": jeju_id}), timeout=JEJU_TIMEOUT)
    if is_proxy_wrapped_stream_url(url):
        return verify_direct_stream(url)
    parsed = urllib.parse.urlparse(url or "")
    if parsed.path.endswith((".m3u8", ".mp4")):
        return verify_direct_stream(url)
    return verify_worker(url)


def stream_id_from_url(url):
    match = STREAM_ID_RE.search(str(url or ""))
    return match.group(1).upper() if match else None


def expected_stream_id(cam):
    """Return the immutable identity for a verified/locked camera."""
    for key in ("golden_stream_id", "stream_id"):
        value = str(cam.get(key) or "").strip()
        if value:
            return value.upper()
    return None


def try_resurrect(cam):
    """단일 카메라 부활 시도. (cctv_id, status, new_url or None)"""
    cid = cam["id"]
    # 제주 ITS(kind=K)는 UTIC 정보 API가 비어도 제주 사이트에서 재생된다.
    # 카탈로그 URL에 이미 스트림 id 가 있으므로 그 주소를 앱과 같은 /jeju 경로로 확인한다.
    if jeju_stream_id(cam.get("url")):
        if verify_url(cam["url"]):
            return cid, "alive", cam["url"]
        return cid, "worker_still_404", None
    if is_proxy_wrapped_stream_url(cam.get("url")):
        # HRFCO 하천 카메라처럼 프록시로 감싼 직접 HLS(.m3u8) 는 UTIC 정보 API 로
        # 다시 만들어지는 주소가 아니다. 지금 감싼 주소가 다시 재생되는지 주기적으로
        # 확인해서 살아나면 그대로 active 로 복귀한다.
        if verify_url(cam["url"]):
            return cid, "alive", cam["url"]
        return cid, "worker_still_404", None
    info = fetch_api_info(cid)
    if not info:
        return cid, "api_dead", None
    new_url = construct_url(cid, info)
    if not new_url:
        return cid, "url_failed", None
    expected = expected_stream_id(cam) if cam.get("mapping_locked") else None
    actual = stream_id_from_url(new_url)
    if expected and actual != expected:
        # A live response is not enough to replace a verified mapping. The
        # provider may have returned another camera's stream ID.
        return cid, "mapping_conflict", None
    if verify_url(new_url):
        return cid, "alive", new_url
    return cid, "worker_still_404", None


def main():
    with open(CCTV_DATA, "r", encoding="utf-8") as f:
        data = json.load(f)

    targets = [
        c for c in data
        if c.get("status") in ("manual_check", "disabled")
        and (c.get("health_reason") == "utic_audit_http_404" or c.get("disabled_reason") == "utic_audit_http_404")
    ]
    print(f"[resurrect] candidates: {len(targets):,} (manual_check/legacy disabled by utic_audit_http_404)", flush=True)
    if not targets:
        print("[resurrect] nothing to do", flush=True)
        return

    by_id = {c["id"]: c for c in data}
    t0 = time.time()
    results = {}
    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as exe:
        futs = {exe.submit(try_resurrect, c): c for c in targets}
        done = 0
        for fut in as_completed(futs):
            cid, status, new_url = fut.result()
            results[cid] = (status, new_url)
            done += 1
            if done % 200 == 0:
                pct = done * 100 / len(targets)
                print(
                    f"[resurrect] progress {done}/{len(targets)} "
                    f"({pct:.1f}%, {time.time()-t0:.0f}s)",
                    flush=True,
                )

    from collections import Counter
    counter = Counter(s for s, _ in results.values())
    print("[resurrect] breakdown:")
    for s, n in counter.most_common():
        pct = n*100/len(targets)
        print(f"  {s:25s}: {n:4d} ({pct:.1f}%)")

    now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    resurrected = 0
    for cid, (status, new_url) in results.items():
        if status == "alive" and new_url:
            cam = by_id[cid]
            cam["url"] = new_url
            cam["status"] = "active"
            cam.pop("health_reason", None)
            cam.pop("health_checked_at", None)
            cam.pop("disabled_reason", None)
            cam.pop("disabled_at", None)
            cam["resurrected_at"] = now_iso
            resurrected += 1

    print(f"[resurrect] resurrected: {resurrected} cameras", flush=True)

    atomic_write_json(CCTV_DATA, sanitize_utic_payload(data), sort_keys=False)
    print(f"[resurrect] wrote {CCTV_DATA}", flush=True)

    # audit history 에 resurrect 라인 추가
    os.makedirs(os.path.dirname(AUDIT_LOG), exist_ok=True)
    if os.path.exists(AUDIT_LOG):
        with open(AUDIT_LOG, "r", encoding="utf-8") as f:
            history = json.load(f)
        if not isinstance(history, list):
            history = []
    else:
        history = []
    history.append({
        "audited_at": now_iso,
        "phase": "resurrect",
        "targets": len(targets),
        "resurrected": resurrected,
        "breakdown": dict(counter),
        "elapsed_sec": int(time.time() - t0),
    })
    history = history[-90:]
    atomic_write_json(AUDIT_LOG, history, sort_keys=False)


if __name__ == "__main__":
    main()
