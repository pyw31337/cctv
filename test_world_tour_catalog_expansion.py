"""Regression tests for the expanded directly playable world CCTV catalog."""
import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / 'scripts'))
import build_world_tour_cams as world  # noqa: E402

VALID_REGIONS = {'Europe', 'Asia', 'North America', 'South America', 'Oceania', 'Africa'}
# 재생 감사(audit_world_tour_playability)가 '일시 차단·휴면'으로 판정해 숨겨 둔 상태.
AUDIT_HIDDEN_PLAYBACK_STATUSES = {'source-only', 'unavailable', 'embed_disabled'}


def is_audit_hidden(item):
    """감사가 의도적으로 숨김 유지 중인 항목인지.

    감사는 재생 불가 항목을 지우지 않고 sourceOnly + hiddenSince + 실패 판정(failureKind,
    nextReviewAt)으로 남겨 두고 다음 감사에서 자동 복구한다. 그런 항목만 재생 불가를 허용한다.
    """
    return (
        bool(item.get('hiddenSince'))
        and bool(item.get('sourceOnly'))
        and str(item.get('playbackStatus') or '') in AUDIT_HIDDEN_PLAYBACK_STATUSES
    )


class WorldTourCatalogExpansionTest(unittest.TestCase):
    def test_catalog_exposes_only_playable_or_audit_hidden_entries(self):
        data = json.loads((ROOT / 'data' / 'world_tour_cams.json').read_text(encoding='utf-8'))
        items = data.get('items', [])
        self.assertGreaterEqual(len(items), 1500)

        seen_ids = set()
        seen_vids = set()
        playable_region_counts = {}
        for item in items:
            cid = item.get('id')
            self.assertTrue(cid, 'Missing camera id')
            self.assertNotIn(cid, seen_ids, f'Duplicate camera id: {cid}')
            seen_ids.add(cid)

            vid = item.get('videoId')
            if vid:
                self.assertNotIn(vid, seen_vids, f'Duplicate videoId: {vid}')
                seen_vids.add(vid)

            lat, lng = item.get('lat'), item.get('lng')
            self.assertIsNotNone(lat, f'Missing lat for {cid}')
            self.assertIsNotNone(lng, f'Missing lng for {cid}')
            self.assertFalse(float(lat) == 0.0 and float(lng) == 0.0, f'Zero coords for {cid}')
            self.assertTrue(-90.0 <= float(lat) <= 90.0, f'Invalid lat for {cid}: {lat}')
            self.assertTrue(-180.0 <= float(lng) <= 180.0, f'Invalid lng for {cid}: {lng}')

            region = item.get('region')
            self.assertIn(region, VALID_REGIONS, f'Invalid region for {cid}: {region}')

            if is_audit_hidden(item):
                # 재생 불가로 숨김 유지 중인 항목: 근거(failureKind)와 재검사 예약이 있어야 하며,
                # 노출 목록·지역 하한 집계에서는 빠진다.
                self.assertTrue(item.get('failureKind'), f'Hidden item without failure evidence: {cid}')
                self.assertTrue(item.get('nextReviewAt'), f'Hidden item without next review: {cid}')
                continue

            # 노출/직접 재생 대상으로 표시된 항목은 반드시 직접 재생 가능하고 유효해야 한다.
            self.assertFalse(item.get('sourceOnly'), f'sourceOnly item in playable catalog: {cid}')
            self.assertEqual(item.get('playbackStatus'), 'verified', f'Unverified item: {cid}')
            self.assertNotEqual(item.get('directPlaybackStatus'), 'source_site_only', f'source_site_only item: {cid}')
            self.assertTrue(
                item.get('videoId') or item.get('embedUrl') or item.get('playUrl'),
                f'Missing stream URL for {cid}',
            )
            playable_region_counts[region] = playable_region_counts.get(region, 0) + 1

        # 지역 하한은 실제로 노출·재생되는 항목 기준으로 센다.
        self.assertGreaterEqual(sum(playable_region_counts.values()), 1500)
        self.assertGreaterEqual(playable_region_counts.get('Asia', 0), 400)
        self.assertGreaterEqual(playable_region_counts.get('Europe', 0), 600)
        self.assertGreaterEqual(playable_region_counts.get('North America', 0), 250)

    def test_curated_playable_items_load_and_respect_retired(self):
        curated = world.curated_playable_items()
        self.assertGreaterEqual(len(curated), 1000)
        retired = json.loads((ROOT / 'data' / 'world_tour_retired_streams.json').read_text(encoding='utf-8'))
        retired_ids = set((retired.get('items') or {}).keys())
        for item in curated:
            self.assertNotIn(item.get('id'), retired_ids)

    def test_dedupe_keeps_same_city_cameras_with_cjk_titles(self):
        # 예전 정규식은 중국어·일본어 제목을 빈 문자열로 지워 같은 도시의 서로 다른
        # twlivecam 카메라를 하나로 합쳤다(2026-12-23 갱신에서 201대 삭제).
        items = [
            {'id': 'tw-1', 'title': '七星潭航道下景區即時影像', 'city': '花蓮縣', 'country': 'Taiwan', 'videoId': 'aaaaaaaaaaa', 'priority': 68},
            {'id': 'tw-2', 'title': '七星潭即時影像', 'city': '花蓮縣', 'country': 'Taiwan', 'videoId': 'bbbbbbbbbbb', 'priority': 68},
            {'id': 'jp-1', 'title': '東京湾ライブカメラ', 'city': 'Tokyo', 'country': 'Japan', 'videoId': 'ccccccccccc', 'priority': 67},
            {'id': 'jp-2', 'title': '秋葉原ライブカメラ', 'city': 'Tokyo', 'country': 'Japan', 'videoId': 'ddddddddddd', 'priority': 67},
        ]
        kept = world.dedupe_items([dict(item) for item in items])
        self.assertEqual({item['id'] for item in kept}, {'tw-1', 'tw-2', 'jp-1', 'jp-2'})

    def test_dedupe_keeps_distinct_streams_with_same_city_search_title(self):
        # 같은 도시 검색 결과의 '베네치아' 5대처럼 제목이 같아도 서로 다른 라이브 스트림은 남긴다.
        items = [
            {'id': f'venice-{i}', 'title': '베네치아', 'city': 'Venice', 'country': 'Italy',
             'videoId': f'video{i:07d}', 'priority': 67}
            for i in range(5)
        ]
        kept = world.dedupe_items([dict(item) for item in items])
        self.assertEqual(len(kept), 5)
        # 같은 영상(videoId)은 제목이 달라도 하나만 남는다.
        duplicated = items[:1] + [{**items[0], 'id': 'venice-dup', 'title': 'Venezia'}]
        self.assertEqual([item['id'] for item in world.dedupe_items(duplicated)], ['venice-0'])

    def test_blocked_check_restores_curated_verified_snapshot(self):
        blocked = {'id': 'youtube-api-cam', 'videoId': 'abc12345678', 'playbackStatus': 'unchecked',
                   'directPlaybackStatus': 'youtube_embed_unchecked', 'youtubePlayabilityStatus': 'CHECK_ERROR',
                   'sourceOnly': False}
        curated = {'id': 'youtube-api-cam', 'videoId': 'abc12345678', 'playbackStatus': 'verified',
                   'directPlaybackStatus': 'youtube_embed_verified', 'sourceOnly': False}
        self.assertTrue(world.should_restore_curated_verified(blocked, curated))
        # 확정된 실패(종료·삭제·임베드 금지)는 되살리지 않는다.
        for status, yt in (('unavailable', 'UNPLAYABLE'), ('embed_disabled', 'UNPLAYABLE'), ('source-only', 'CHECK_ERROR')):
            self.assertFalse(world.should_restore_curated_verified({**blocked, 'playbackStatus': status, 'youtubePlayabilityStatus': yt}, curated))
        # 다른 영상이면 되살리지 않는다.
        self.assertFalse(world.should_restore_curated_verified({**blocked, 'videoId': 'zzz99999999'}, curated))

    def test_youtube_api_playability_live_and_disabled(self):
        live_payload = json.dumps({
            'items': [{
                'id': 'abc12345678',
                'snippet': {'title': 'Shibuya Live', 'liveBroadcastContent': 'live'},
                'status': {'embeddable': True, 'privacyStatus': 'public'},
                'liveStreamingDetails': {'actualStartTime': '2026-12-01T00:00:00Z'},
            }]
        })
        disabled_payload = json.dumps({
            'items': [{
                'id': 'abc12345678',
                'snippet': {'title': 'Blocked', 'liveBroadcastContent': 'live'},
                'status': {'embeddable': False, 'privacyStatus': 'public'},
            }]
        })
        with patch.dict(os.environ, {'YOUTUBE_DATA_API_KEY': 'dummy-key'}):
            with patch.object(world, 'fetch_text', return_value=live_payload):
                res = world.youtube_api_playability('abc12345678')
                self.assertEqual(res['status'], 'OK')
                self.assertTrue(res['isLive'])
                self.assertTrue(res['playableInEmbed'])
            with patch.object(world, 'fetch_text', return_value=disabled_payload):
                res = world.youtube_api_playability('abc12345678')
                self.assertEqual(res['status'], 'UNPLAYABLE')
                self.assertFalse(res['playableInEmbed'])


if __name__ == '__main__':
    unittest.main()
