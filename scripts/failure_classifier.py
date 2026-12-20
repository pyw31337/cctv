"""재생 실패가 '일시적'인지 '영구적'인지 증거로 판정한다.

예전에는 마지막 실패 사유 문자열만 보고 분류해서, 영상이 살아 있는데 라이브만 잠시 끊긴 항목
(YouTube oEmbed 200)까지 '임베드 금지(영구, 90일)'로 묶였고, 사유가 없으면 'needs_investigation'
으로 쌓이기만 했다. 여기서는 실패한 항목마다 가벼운 증거를 모아 판정한다.

증거
* YouTube oEmbed 상태: 401/403 = 주인이 임베드를 막음(영구), 404 = 삭제·비공개(영구),
  200 = 영상은 있고 임베드도 허용 → 지금 라이브가 꺼진 것(일시적).
* 원본 페이지 상태: 404/410 = 페이지가 사라짐(영구), 200 = 페이지는 있음.
* 스트림 주소 상태: 원본 페이지는 살아 있는데 스트림만 404 등 = 카메라가 꺼졌거나 주소가 바뀜(일시적).
* 썸네일 변화: 썸네일 파일이 열려도 살아 있다는 뜻이 아니다. 해시가 오래 안 바뀌면 '멈춘 화면'.
* 네트워크 오류·429·5xx 는 증거가 아니다 → 일시적(네트워크)이고 퇴출 횟수에 넣지 않는다.

판정(kind): temporary / permanent / unknown. 복구는 매 실행의 재감사가 맡는다 —
다시 재생되면 자동으로 되살아난다(실패 표시 제거).
"""

from __future__ import annotations

import datetime as dt
import hashlib
import re
import urllib.error
import urllib.request
from typing import Any, Callable

TEMPORARY = 'temporary'
PERMANENT = 'permanent'
UNKNOWN = 'unknown'

# 판정별 재확인 주기(일). 영구 판정도 가벼운 oEmbed/HEAD 로 한 달마다 다시 본다.
REVIEW_DAYS = {
    'network_error': 1,
    'stream_offline': 1,
    'long_offline': 7,
    'frozen_thumbnail': 7,
    'no_stream_detected': 7,
    'embedding_disabled': 30,
    'video_removed': 30,
    'source_page_gone': 30,
    'unclassified': 7,
}
FROZEN_DAYS = 7           # 썸네일이 이만큼 안 바뀌면 '멈춘 화면'
LONG_OFFLINE_DAYS = 14    # 일시적 오프라인이 이만큼 이어지면 확인 주기를 늘린다
UNKNOWN_RETIRE_DAYS = 14  # 원인을 못 찾은 채 이만큼 숨겨졌으면 퇴출(주간 재검토)
TEMP_RETIRE_DAYS = 60     # 일시적이어도 이만큼 계속이면 퇴출(주간 재검토)

_YT_ID = re.compile(r'(?:v=|youtu\.be/|/embed/|/live/)([A-Za-z0-9_-]{11})')
_UA = {'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'en-US,en;q=0.9'}

Fetch = Callable[[str, bool], tuple[Any, bytes]]


def default_fetch(url: str, want_body: bool = False, timeout: int = 8) -> tuple[Any, bytes]:
    """(상태, 본문). 상태는 HTTP 코드(int) 또는 오류 이름(str: 'timeout' 등)."""
    try:
        resp = urllib.request.urlopen(urllib.request.Request(url, headers=_UA), timeout=timeout)
        body = resp.read(262144) if want_body else b''
        return resp.status, body
    except urllib.error.HTTPError as error:
        return error.code, b''
    except TimeoutError:
        return 'timeout', b''
    except Exception as error:  # DNS·TLS·연결 거부 등
        return type(error).__name__, b''


def youtube_id(item: dict[str, Any]) -> str:
    vid = str(item.get('videoId') or '')
    if len(vid) == 11:
        return vid
    for key in ('embedUrl', 'sourceUrl', 'playUrl'):
        match = _YT_ID.search(str(item.get(key) or ''))
        if match:
            return match.group(1)
    return ''


def is_transient_status(status: Any) -> bool:
    """증거가 못 되는 응답: 오류 이름, 429, 5xx."""
    if isinstance(status, str):
        return True
    return isinstance(status, int) and (status == 429 or status >= 500)


def collect_evidence(item: dict[str, Any], fetch: Fetch = default_fetch) -> dict[str, Any]:
    """실패한 항목 하나에 대한 가벼운 증거."""
    evidence: dict[str, Any] = {}
    vid = youtube_id(item)
    if vid:
        status, _ = fetch(f'https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={vid}&format=json', False)
        evidence['youtube_oembed'] = status
    source = str(item.get('sourceUrl') or '')
    if source.startswith('http') and not vid:
        status, _ = fetch(source, False)
        evidence['source_page'] = status
    stream = str(item.get('playUrl') or item.get('embedUrl') or '')
    if stream.startswith('http') and not vid and stream != source:
        status, _ = fetch(stream, False)
        evidence['stream_url'] = status
    thumb = str(item.get('thumbnailUrl') or '')
    if thumb.startswith('http'):
        status, body = fetch(thumb, True)
        evidence['thumb_status'] = status
        if status == 200 and body:
            evidence['thumb_hash'] = hashlib.md5(body).hexdigest()
    return evidence


def update_thumb_state(prior: dict[str, Any] | None, evidence: dict[str, Any], now: dt.datetime) -> dict[str, Any]:
    """썸네일 해시 이력 갱신. 해시가 바뀌면 changed_at 이 오늘로 갱신된다."""
    prior = dict(prior or {})
    new_hash = evidence.get('thumb_hash')
    if not new_hash:
        return prior
    stamp = now.isoformat()
    if prior.get('hash') != new_hash:
        prior.update({'hash': new_hash, 'changed_at': stamp})
        prior.setdefault('first_seen', stamp)
    prior.setdefault('first_seen', stamp)
    prior['checked_at'] = stamp
    return prior


def frozen_days(thumb_state: dict[str, Any] | None, now: dt.datetime) -> float:
    changed = _parse(thumb_state.get('changed_at')) if thumb_state else None
    return (now - changed).total_seconds() / 86400 if changed else 0.0


def _parse(value: Any) -> dt.datetime | None:
    try:
        parsed = dt.datetime.fromisoformat(str(value).replace('Z', '+00:00'))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=dt.timezone.utc)
    except (TypeError, ValueError):
        return None


def classify(item: dict[str, Any], evidence: dict[str, Any], thumb_state: dict[str, Any] | None,
             now: dt.datetime, hidden_since: dt.datetime | None = None) -> dict[str, Any]:
    """증거 → 판정. count_toward_prune 이 False 면 실패 횟수에 넣지 않는다."""
    hidden_days = (now - hidden_since).total_seconds() / 86400 if hidden_since else 0.0
    oembed = evidence.get('youtube_oembed')
    page = evidence.get('source_page')
    stream = evidence.get('stream_url')

    def verdict(kind: str, cause: str, count: bool = True) -> dict[str, Any]:
        days = REVIEW_DAYS[cause]
        return {
            'kind': kind, 'cause': cause, 'review_days': days, 'count_toward_prune': count,
            'next_review_at': (now + dt.timedelta(days=days)).isoformat(),
        }

    if oembed in (401, 403):
        return verdict(PERMANENT, 'embedding_disabled')
    if oembed in (404, 410):
        return verdict(PERMANENT, 'video_removed')
    if oembed == 200:
        # 영상은 있고 임베드도 허용: 라이브가 꺼진 상태. 오래 이어져도 다시 켜질 수 있다.
        cause = 'long_offline' if hidden_days >= LONG_OFFLINE_DAYS else 'stream_offline'
        return verdict(TEMPORARY, cause)
    if oembed is not None and is_transient_status(oembed):
        return verdict(TEMPORARY, 'network_error', count=False)
    if page in (404, 410):
        return verdict(PERMANENT, 'source_page_gone')
    if page is not None and is_transient_status(page):
        return verdict(TEMPORARY, 'network_error', count=False)
    if stream is not None and stream != 200 and page == 200:
        # 원본 페이지는 살아 있는데 스트림만 안 열림: 카메라가 꺼졌거나 주소가 바뀐 것. 다시 켜질 수 있다.
        cause = 'long_offline' if hidden_days >= LONG_OFFLINE_DAYS else 'stream_offline'
        return verdict(TEMPORARY, cause)
    if evidence.get('thumb_status') == 200 and frozen_days(thumb_state, now) >= FROZEN_DAYS:
        return verdict(UNKNOWN, 'frozen_thumbnail')
    if item.get('youtubeChannelHandle') and oembed is None:
        # 사이트가 YouTube 라이브 채널을 명시했는데 지금 방송 중인 영상이 없음: 방송이 다시 시작되면 복구된다.
        cause = 'long_offline' if hidden_days >= LONG_OFFLINE_DAYS else 'stream_offline'
        return verdict(TEMPORARY, cause)
    if page == 200 and stream is None:
        return verdict(UNKNOWN, 'no_stream_detected')  # 페이지는 있는데 재생 주소를 못 찾음(수집기 점검 대상)
    return verdict(UNKNOWN, 'unclassified')


def should_retire(verdict: dict[str, Any], attempts_failed: int, threshold: int, hidden_days: float) -> bool:
    """퇴출(retired 목록 이동) 여부.

    영구 판정은 연속 실패가 기준 횟수에 이르면 퇴출한다. 일시적 판정은 오래(60일) 이어질 때만,
    원인 불명은 14일 넘게 숨겨졌을 때만 퇴출한다 — 그 전에는 목록에 남아 매번 재감사로 복구를 기다린다.
    """
    if not verdict.get('count_toward_prune', True) and verdict['kind'] == TEMPORARY:
        return False
    if verdict['kind'] == PERMANENT:
        return attempts_failed >= threshold
    if verdict['kind'] == TEMPORARY:
        return hidden_days >= TEMP_RETIRE_DAYS
    return hidden_days >= UNKNOWN_RETIRE_DAYS and attempts_failed >= threshold


# 기존 retired 레지스트리 분류명과의 호환
LEGACY_CLASSIFICATION = {PERMANENT: 'provider_policy', TEMPORARY: 'transient_delivery', UNKNOWN: 'needs_investigation'}

FAILURE_FIELDS = ('failureKind', 'failureCause', 'hiddenSince', 'nextReviewAt')


def mark_failure(item: dict[str, Any], verdict: dict[str, Any], now: dt.datetime) -> None:
    item['failureKind'] = verdict['kind']
    item['failureCause'] = verdict['cause']
    item['nextReviewAt'] = verdict['next_review_at']
    item.setdefault('hiddenSince', now.isoformat())


def clear_failure(item: dict[str, Any]) -> bool:
    """다시 재생되면 실패 표시를 지운다(자동 복구). 지운 게 있으면 True."""
    had = any(key in item for key in FAILURE_FIELDS)
    for key in FAILURE_FIELDS:
        item.pop(key, None)
    return had
