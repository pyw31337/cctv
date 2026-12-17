"""스키장·리조트·민간 사업자 웹캠 매니페스트 수집기.

``data/partner_cams.json`` 을 읽어 세계 탭(world_tour_cams.json) 항목으로 변환한다.
네트워크를 쓰지 않는 순수 변환기이므로 CI·단위 테스트에서 그대로 검증할 수 있다.

안전 규칙 (docs/partner-cams.md 참고)
* 모든 항목은 ``permission.note`` (허락/공개 근거)가 있어야 한다.
* ``public_stream``: 업체가 자기 공식 사이트에서 로그인·토큰 없이 누구에게나 공개 제공하는 스트림.
  제휴 없이 개인·비영리 서비스에서 출처 표기 + 원본 링크와 함께 재생하고, 요청 시 내린다.
* 앱 안 직접 재생(youtube/iframe/hls/snapshot)은 권한이 충분할 때만 허용한다.
  권한이 모자라거나 ``link`` 인 항목은 **목록에 내보내지 않는다**(매니페스트에 후보로만 남는다).
  직접 재생 가능해지면(play_url + 권한) 다음 빌드부터 자동으로 나타난다.
* ``business`` 범주(상가·공장 등 일반 민간)는 ``granted`` 만 허용한다.
"""

from __future__ import annotations

import json
import math
import os
import re
from typing import Any

MANIFEST_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'data', 'partner_cams.json')

EMBED_TYPES = {'link', 'youtube', 'iframe', 'hls', 'snapshot'}
DIRECT_TYPES = EMBED_TYPES - {'link'}
PERMISSION_STATUSES = {'public_link_only', 'public_stream', 'official_embed', 'requested', 'granted'}
CATEGORIES = {'ski', 'leisure', 'beach', 'business'}
# 직접 재생 유형별로 필요한 최소 권한
REQUIRED_PERMISSION = {
    'youtube': {'official_embed', 'public_stream', 'granted'},
    'iframe': {'official_embed', 'public_stream', 'granted'},
    'hls': {'public_stream', 'granted'},
    'snapshot': {'public_stream', 'granted'},
}
# 한반도·부속 도서 대략 범위
LAT_RANGE = (32.5, 39.0)
LNG_RANGE = (124.0, 132.5)


def load_manifest(path: str = MANIFEST_PATH) -> dict[str, Any]:
    with open(path, 'r', encoding='utf-8') as f:
        return json.load(f)


def _finite(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def validate_entry(entry: dict[str, Any]) -> list[str]:
    """항목 하나의 오류 목록을 돌려준다(빈 목록이면 정상)."""
    errors: list[str] = []
    eid = entry.get('id') or '<no id>'

    def err(msg: str) -> None:
        errors.append(f'{eid}: {msg}')

    if not re.fullmatch(r'[a-z0-9][a-z0-9-]*', str(entry.get('id') or '')):
        err('id 는 소문자·숫자·하이픈이어야 한다')
    for key in ('name', 'operator', 'city', 'source_url'):
        if not str(entry.get(key) or '').strip():
            err(f'{key} 필수')
    if not str(entry.get('source_url') or '').startswith('https://'):
        err('source_url 은 https:// 여야 한다')
    if entry.get('category') not in CATEGORIES:
        err(f'category 는 {sorted(CATEGORIES)} 중 하나')
    embed_type = entry.get('embed_type')
    if embed_type not in EMBED_TYPES:
        err(f'embed_type 은 {sorted(EMBED_TYPES)} 중 하나')
    lat, lng = entry.get('lat'), entry.get('lng')
    if not (_finite(lat) and _finite(lng)):
        err('lat/lng 는 숫자여야 한다')
    elif not (LAT_RANGE[0] <= lat <= LAT_RANGE[1] and LNG_RANGE[0] <= lng <= LNG_RANGE[1]):
        err('lat/lng 가 한국 범위를 벗어났다')

    perm = entry.get('permission')
    if not isinstance(perm, dict):
        err('permission 객체 필수')
        return errors
    status = perm.get('status')
    if status not in PERMISSION_STATUSES:
        err(f'permission.status 는 {sorted(PERMISSION_STATUSES)} 중 하나')
    if not str(perm.get('note') or '').strip():
        err('permission.note (허락·공개 근거) 필수')
    if status == 'granted':
        if not perm.get('granted_at'):
            err('granted 에는 permission.granted_at 필요')
        if not str(perm.get('attribution') or '').strip():
            err('granted 에는 permission.attribution(출처 표기) 필요')
    if status == 'public_stream':
        if not str(perm.get('attribution') or '').strip():
            err('public_stream 에는 permission.attribution(출처 표기) 필요')
        if not perm.get('verified_at'):
            err('public_stream 에는 permission.verified_at(공개 확인일) 필요')
    if entry.get('category') == 'business' and status != 'granted':
        err('business 범주는 granted 만 허용(개인정보보호법상 영상정보 보호)')
    if embed_type in DIRECT_TYPES:
        if status not in REQUIRED_PERMISSION[embed_type]:
            err(f'{embed_type} 직접 재생에는 {sorted(REQUIRED_PERMISSION[embed_type])} 권한 필요')
        if not str(entry.get('play_url') or '').startswith('https://'):
            err(f'{embed_type} 는 https:// play_url 필요')
    seasonal = entry.get('seasonal')
    if seasonal is not None:
        months = seasonal.get('months') if isinstance(seasonal, dict) else None
        if not (isinstance(months, list) and months and all(isinstance(m, int) and 1 <= m <= 12 for m in months)):
            err('seasonal.months 는 1~12 정수 목록')
    return errors


def validate_manifest(manifest: dict[str, Any]) -> list[str]:
    items = manifest.get('items')
    if not isinstance(items, list):
        return ['items 목록 필수']
    errors: list[str] = []
    seen: set[str] = set()
    for entry in items:
        if not isinstance(entry, dict):
            errors.append('항목이 객체가 아니다')
            continue
        errors.extend(validate_entry(entry))
        eid = entry.get('id')
        if eid in seen:
            errors.append(f'{eid}: id 중복')
        seen.add(eid)
    return errors


def effective_embed_type(entry: dict[str, Any]) -> str:
    """권한이 모자란 직접 재생은 link 로 강등한다(삭제하지 않는다)."""
    embed_type = entry.get('embed_type')
    if embed_type in DIRECT_TYPES:
        status = (entry.get('permission') or {}).get('status')
        if status in REQUIRED_PERMISSION[embed_type] and str(entry.get('play_url') or '').startswith('https://'):
            return embed_type
    return 'link'


def is_in_season(entry: dict[str, Any], month: int) -> bool:
    seasonal = entry.get('seasonal')
    if not isinstance(seasonal, dict):
        return True
    return month in seasonal.get('months', [])


def to_world_item(entry: dict[str, Any], today: str, month: int | None = None) -> dict[str, Any]:
    """매니페스트 항목 → world_tour_cams.json 항목."""
    embed_type = effective_embed_type(entry)
    perm = entry.get('permission') or {}
    tags = list(dict.fromkeys([*(entry.get('tags') or []), entry['category'], 'partner', 'source-site']))
    item: dict[str, Any] = {
        'id': f"partner-{entry['id']}",
        'title': entry['name'],
        'subtitle': f"{entry['city']} · {entry['operator']} 제공",
        'city': entry['city'],
        'country': entry.get('country') or 'South Korea',
        'region': 'Asia',
        'lat': round(float(entry['lat']), 6),
        'lng': round(float(entry['lng']), 6),
        'channel': entry['operator'],
        'sourceUrl': entry['source_url'],
        'thumbnailUrl': entry.get('thumbnail_url') or '',
        'tags': tags,
        'priority': 70,
        'sourceType': 'partner',
        'partnerCategory': entry['category'],
        'partnerPermission': perm.get('status'),
        'lastCheckedAt': today,
        'embedType': embed_type,
    }
    if perm.get('attribution'):
        item['attribution'] = perm['attribution']
    if isinstance(entry.get('seasonal'), dict):
        item['seasonalMonths'] = entry['seasonal']['months']
        if month is not None:
            item['inSeason'] = is_in_season(entry, month)
    if embed_type == 'link':
        item.update({'status': 'source_only', 'playbackStatus': 'source-only', 'sourceOnly': True})
    else:
        item.update({'status': 'is_live', 'playbackStatus': 'verified', 'sourceOnly': False})
        if embed_type == 'hls':
            item.update({'playUrl': entry['play_url'], 'directPlaybackStatus': 'direct_hls'})
        elif embed_type == 'snapshot':
            item.update({'snapshotUrl': entry['play_url'], 'snapshotRefreshMs': int(entry.get('refresh_ms') or 30000)})
        else:  # youtube / iframe
            item.update({'embedUrl': entry['play_url'], 'directPlaybackStatus': 'trusted_provider_embed'})
    return item


class PartnerCollector:
    def __init__(self, path: str = MANIFEST_PATH):
        self.path = path

    def collect(self, today: str | None = None, month: int | None = None) -> list[dict[str, Any]]:
        import datetime as dt
        today = today or dt.date.today().isoformat()
        month = month if month is not None else dt.date.today().month
        manifest = load_manifest(self.path)
        errors = validate_manifest(manifest)
        if errors:
            # 잘못된 항목은 건너뛰되 나머지는 살린다(전체 수집 중단 금지).
            bad = {e.split(':', 1)[0] for e in errors}
            print('[Partner] 매니페스트 오류:', *errors, sep='\n  ')
        else:
            bad = set()
        out = []
        for e in manifest['items']:
            if e.get('id') in bad:
                continue
            if effective_embed_type(e) == 'link':
                # 우리 사이트에서 직접 재생되지 않는 항목은 목록에 내보내지 않는다(후보로만 보관).
                continue
            out.append(to_world_item(e, today, month))
        return out


# 갱신·감사 단계가 파생하는 재생 필드. 링크 아웃 항목에서는 항상 비워야 한다.
_PLAYBACK_FIELDS = (
    'playUrl', 'previousPlayUrl', 'embedUrl', 'videoId', 'snapshotUrl', 'snapshotRefreshMs',
    'originUrl', 'originalStreamUrl', 'directProbeStatus', 'embedProbeStatus', 'sourceRefreshedAt',
    'sourceRefreshError', 'deepPlaybackClass',
)


def is_locked_partner_item(item: dict[str, Any] | None) -> bool:
    """허락 전(링크 아웃) 제휴 항목인가. 이런 항목은 자동 승격·감사·퇴출 대상이 아니다."""
    return bool(item) and str(item.get('sourceType') or '').lower() == 'partner' and item.get('embedType') == 'link'


def enforce_policy(items: list[dict[str, Any]]) -> int:
    """링크 아웃 제휴 항목에 섞여 든 재생 필드를 제거하고 source-only 로 되돌린다. 고친 개수를 돌려준다."""
    fixed = 0
    for item in items:
        if not is_locked_partner_item(item):
            continue
        dirty = any(item.get(k) for k in _PLAYBACK_FIELDS) or not item.get('sourceOnly')
        for key in _PLAYBACK_FIELDS:
            item.pop(key, None)
        item.pop('sourceOnlyReason', None)
        item.pop('directPlaybackStatus', None)
        item.update({'status': 'source_only', 'playbackStatus': 'source-only', 'sourceOnly': True})
        fixed += int(dirty)
    return fixed
