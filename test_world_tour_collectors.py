import datetime as dt
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / 'scripts'))
import build_world_tour_cams as b  # noqa: E402
import failure_classifier as fc  # noqa: E402

NOW = dt.datetime(2026, 12, 20, 12, 0, tzinfo=dt.timezone.utc)

CAMERA_PAGE = '<html><head><title>【LIVE】 Webcam Innichen - South Tyrol | SkylineWebcams</title></head><body><script src="x/playerj.js"></script> source:\'livee.m3u8?a=abc\'</body></html>'
LISTING_PAGE = '<html><head><title>Live Cams in Bolzano: 85 webcams streaming now - SkylineWebcams</title></head><body>list</body></html>'


class SkylineGuardTest(unittest.TestCase):
    def test_camera_page_accepted_listing_rejected(self):
        self.assertTrue(b.is_skyline_camera_page(CAMERA_PAGE))
        self.assertFalse(b.is_skyline_camera_page(LISTING_PAGE))

    def test_page_without_player_rejected(self):
        self.assertFalse(b.is_skyline_camera_page('<html><head><title>Some Cam</title></head><body>no player</body></html>'))

    def test_non_camera_item_detected_and_real_cams_kept(self):
        self.assertTrue(b.is_non_camera_item({'sourceType': 'skyline', 'title': 'Live Cams in Bolzano'}))
        self.assertFalse(b.is_non_camera_item({'sourceType': 'skyline', 'title': 'Innichen - South Tyrol'}))
        self.assertFalse(b.is_non_camera_item({'sourceType': 'youtube', 'title': 'Live Cams in Paris'}))

    def test_listing_item_is_gone_from_shipped_data(self):
        import json
        items = json.load(open('data/world_tour_cams.json', encoding='utf-8'))['items']
        self.assertFalse([i['id'] for i in items if b.is_non_camera_item(i)])


class HandleLiveTest(unittest.TestCase):
    def test_handles_extracted_deduped_and_site_channel_excluded(self):
        text = ('<a href="https://www.youtube.com/@cabofrio-rj/live">x</a> <a href="https://www.youtube.com/@cabofrio-rj/live">y</a>'
                '<a href="https://www.youtube.com/@WebcamHopper/live">z</a> <a href="https://www.youtube.com/@only-channel">n</a>')
        self.assertEqual(b.youtube_live_handles(text), ['@cabofrio-rj'])

    def _fetch(self, channel_items, live_items, calls=None):
        def fetch(url):
            if calls is not None:
                calls.append(url)
            return {'items': channel_items} if '/channels?' in url else {'items': live_items}
        return fetch

    def test_resolves_live_video_via_official_api(self):
        calls = []
        vid = b.resolve_youtube_handle_live('@cabofrio-rj', 'KEY', self._fetch([{'id': 'UC' + 'a' * 22}], [{'id': {'videoId': 'AAAAAAAAAAA'}}], calls))
        self.assertEqual(vid, 'AAAAAAAAAAA')
        self.assertIn('forHandle=%40cabofrio-rj', calls[0])
        self.assertIn('eventType=live', calls[1])

    def test_safe_failures_return_none(self):
        self.assertIsNone(b.resolve_youtube_handle_live('@x', '', self._fetch([], [])))          # 키 없음
        self.assertIsNone(b.resolve_youtube_handle_live('@x', 'K', self._fetch([], [])))         # 채널 없음
        self.assertIsNone(b.resolve_youtube_handle_live('@x', 'K', self._fetch([{'id': 'UC1'}], [])))  # 방송 없음
        self.assertIsNone(b.resolve_youtube_handle_live('@x', 'K', self._fetch([{'id': 'UC1'}], [{'id': {'videoId': 'bad'}}])))

        def boom(url):
            raise RuntimeError('quota')
        self.assertIsNone(b.resolve_youtube_handle_live('@x', 'K', boom))

    def test_outcomes_are_counted(self):
        stats = {}
        b.resolve_youtube_handle_live('@a', 'K', self._fetch([{'id': 'UC' + 'a' * 22}], [{'id': {'videoId': 'AAAAAAAAAAA'}}]), stats=stats)
        b.resolve_youtube_handle_live('@b', 'K', self._fetch([], []), stats=stats)
        b.resolve_youtube_handle_live('@c', 'K', self._fetch([{'id': 'UC1'}], []), stats=stats)

        def quota(url):
            raise RuntimeError('HTTP Error 403: quotaExceeded')

        def other(url):
            raise RuntimeError('timed out')
        b.resolve_youtube_handle_live('@d', 'K', quota, stats=stats)
        b.resolve_youtube_handle_live('@e', 'K', other, stats=stats)
        self.assertEqual(stats, {'resolved': 1, 'no_channel': 1, 'not_live': 1, 'quota': 1, 'error': 1})

    def test_channel_known_but_offline_is_temporary(self):
        item = {'id': 'webcamhopper-map-1', 'sourceUrl': 'https://www.webcamhopper.com/map/1.html', 'youtubeChannelHandle': '@cabofrio-rj'}
        verdict = fc.classify(item, {'source_page': 200}, None, NOW)
        self.assertEqual((verdict['kind'], verdict['cause']), (fc.TEMPORARY, 'stream_offline'))
        plain = dict(item); plain.pop('youtubeChannelHandle')
        self.assertEqual(fc.classify(plain, {'source_page': 200}, None, NOW)['cause'], 'no_stream_detected')


if __name__ == '__main__':
    unittest.main()
