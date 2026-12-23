"""유튜브가 검사 서버를 막은 것은 카메라 고장이 아니다.

2026-12-22: 'Sign in to confirm you're not a bot' 를 재생 불가로 적어 140대가 숨겨지고,
다음 수집의 품질 기준에서 버려져 목록이 595 -> 414 로 줄고 배포가 막혔다.
"""
import datetime as dt
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parent / 'scripts'))
import audit_world_tour_playability as audit  # noqa: E402

world = audit.world
BOT = 'Sign in to confirm you’re not a bot'


def page(status, reason):
    return 'ytInitialPlayerResponse = ' + json.dumps({'playabilityStatus': {'status': status, 'reason': reason}}) + ';'


def camera(**extra):
    return {'id': 'cam', 'title': 'Lane', 'sourceType': 'youtube-search', 'priority': 58, 'videoId': 'abcdefghijk',
            'thumbnailUrl': 'https://example.test/a.jpg', 'lat': 1.0, 'lng': 2.0,
            'sourceUrl': 'https://www.youtube.com/watch?v=abcdefghijk', **extra}


class WorldTourBotCheckTest(unittest.TestCase):
    def validate(self, watch, oembed=200, item=None):
        def fetch(url, **_):
            if '/oembed' in url:
                if oembed != 200:
                    raise HTTPError(url, oembed, 'x', {}, None)
                return '{}'
            return watch
        with patch.object(world, 'fetch_text', side_effect=fetch), patch.object(world, 'YOUTUBE_CHECK_MIN_INTERVAL', 0):
            return world.validate_youtube_item(item or camera())

    def test_bot_check_is_not_a_playback_failure(self):
        for oembed in (200, 429, 500):
            item = self.validate(page('LOGIN_REQUIRED', BOT), oembed,
                                 camera(playbackStatus='unavailable', sourceOnly=True, sourceOnlyReason='x'))
            self.assertEqual(item['playbackStatus'], 'unchecked')
            self.assertFalse(item['sourceOnly'])
            self.assertFalse(audit.is_hidden_from_users(item))

    def test_oembed_still_confirms_real_failures(self):
        self.assertEqual(self.validate(page('LOGIN_REQUIRED', BOT), 401)['playbackStatus'], 'embed_disabled')
        self.assertEqual(self.validate(page('LOGIN_REQUIRED', BOT), 404)['playbackStatus'], 'unavailable')

    def test_other_failures_stay_unavailable(self):
        for status, reason in (('LOGIN_REQUIRED', 'Private video'), ('UNPLAYABLE', 'This live stream recording is not available.')):
            self.assertEqual(self.validate(page(status, reason))['playbackStatus'], 'unavailable')

    def test_known_camera_survives_an_unobserved_check(self):
        item = self.validate(page('LOGIN_REQUIRED', BOT))
        self.assertLess(world.calculate_quality_score(item), 52)
        self.assertTrue(world.passes_quality_gate(item, {'cam'}))
        self.assertFalse(world.passes_quality_gate(item))
        dead = self.validate(page('UNPLAYABLE', 'This live stream recording is not available.'))
        self.assertFalse(world.passes_quality_gate(dead, {'cam'}))

    def test_blocked_check_keeps_a_confirmed_failure(self):
        dead = camera(playbackStatus='unavailable', sourceOnly=True, youtubePlayabilityStatus='UNPLAYABLE',
                      youtubePlayabilityReason='This live stream recording is not available.')
        self.assertEqual(self.validate(page('LOGIN_REQUIRED', BOT), item=dead)['playbackStatus'], 'unavailable')

    def test_blocked_check_keeps_previously_verified_item(self):
        for watch, oembed in ((page('LOGIN_REQUIRED', BOT), 200), (page('LOGIN_REQUIRED', BOT), 429)):
            verified = camera(playbackStatus='verified', directPlaybackStatus='youtube_embed_verified',
                              sourceOnly=False, youtubePlayabilityStatus='OK', qualityScore=84)
            item = self.validate(watch, oembed, verified)
            self.assertEqual(item['playbackStatus'], 'verified')
            self.assertEqual(item['directPlaybackStatus'], 'youtube_embed_verified')
            self.assertEqual(item['youtubePlayabilityStatus'], 'CHECK_ERROR')
            self.assertFalse(item['sourceOnly'])
            self.assertTrue(audit.is_unobserved(item))

    def test_blocked_check_still_downgrades_item_that_was_not_verified(self):
        unchecked = camera(playbackStatus='unchecked', directPlaybackStatus='youtube_embed_unchecked', sourceOnly=False)
        item = self.validate(page('LOGIN_REQUIRED', BOT), 200, unchecked)
        self.assertEqual(item['playbackStatus'], 'unchecked')
        self.assertEqual(item['directPlaybackStatus'], 'youtube_embed_unchecked')

    def test_verified_item_becomes_unavailable_when_youtube_confirms_offline(self):
        verified = camera(playbackStatus='verified', directPlaybackStatus='youtube_embed_verified', sourceOnly=False)
        item = self.validate(page('UNPLAYABLE', 'This live stream recording is not available.'), 200, verified)
        self.assertEqual(item['playbackStatus'], 'unavailable')

    def test_unobserved_checks_never_accumulate_as_failures(self):
        blocked = {**camera(), 'playbackStatus': 'unchecked', 'sourceOnly': False, 'youtubePlayabilityStatus': 'CHECK_ERROR'}
        with tempfile.TemporaryDirectory() as tmp:
            paths = [Path(tmp) / n for n in ('world.json', 'history.json', 'retired.json')]
            paths[0].write_text(json.dumps({'items': [blocked]}), encoding='utf-8')
            with patch.object(audit, 'audit_item', side_effect=lambda value: dict(value)):
                for _ in range(6):
                    self.assertEqual(audit.run(*paths, max_workers=1)['items'], 1)
            history = json.loads(paths[1].read_text(encoding='utf-8'))
            self.assertEqual(audit.recent_attempts(history, 'cam', dt.datetime.now(dt.timezone.utc)), [])


if __name__ == '__main__':
    unittest.main()
