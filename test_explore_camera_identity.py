import copy
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / 'scripts'))
import build_world_tour_cams as world


def page(cameras):
    flight = (
        '1:T20,<p>description without newline</p>'
        + '2:'
        + json.dumps({'cameras': cameras})
        + '\n'
    )
    middle = len(flight) // 2
    return ''.join(
        '<script>self.__next_f.push(' + json.dumps([1, part]) + ')</script>'
        for part in (flight[:middle], flight[middle:])
    )


def camera(slug, vid):
    return {
        'slug': slug,
        'large_feed_html': f'https://www.youtube.com/embed/{vid}?rel=0&autoplay=1',
        'video_id': vid,
    }


class ExploreCameraIdentityTests(unittest.TestCase):
    def item(self, slug, vid=None):
        result = {
            'id': 'explore-' + slug,
            'sourceType': 'explore',
            'sourceUrl': f'https://explore.org/livecams/oceans/{slug}',
            'sourceOnly': False,
        }
        if vid:
            result.update(videoId=vid, playbackStatus='verified')
        return result

    def refresh(self, item, html):
        with patch.object(world, 'fetch_text', return_value=html):
            return world.refresh_source_video_id(item)

    def test_selects_camera_matching_url_instead_of_recommended_camera(self):
        html = page([
            camera('hawaii-pipeline-cam', 'YQN2Z9Y0Qos'),
            camera('shark-lagoon-cam', 'YT7lH6U68S4'),
        ])
        item = self.refresh(self.item('shark-lagoon-cam', 'YQN2Z9Y0Qos'), html)
        self.assertEqual(item['videoId'], 'YT7lH6U68S4')
        self.assertEqual(item['previousVideoId'], 'YQN2Z9Y0Qos')
        self.assertEqual(item['playbackStatus'], 'unchecked')

    def test_missing_camera_does_not_use_other_camera_or_hls(self):
        html = page([camera('hawaii-pipeline-cam', 'YQN2Z9Y0Qos')])
        html += '<video src="https://example.com/other/live.m3u8"></video>'
        item = self.refresh(self.item('bracken-bat-cave'), html)
        self.assertFalse(item.get('videoId'))
        self.assertFalse(item.get('playUrl'))
        existing = self.item('bracken-bat-cave', 'abcdefghijk')
        self.assertEqual(self.refresh(copy.deepcopy(existing), html)['videoId'], 'abcdefghijk')

    def test_waikiki_uses_official_aquarium_fallback(self):
        html = page([camera('hawaii-pipeline-cam', 'YQN2Z9Y0Qos')])
        item = self.refresh(self.item('waikiki-aquarium-cam', 'YQN2Z9Y0Qos'), html)
        self.assertEqual(item['videoId'], 'WIUg8wzhq1g')

    def test_network_error_preserves_existing_verified_camera(self):
        item = self.item('shark-lagoon-cam', 'YT7lH6U68S4')
        with patch.object(world, 'fetch_text', side_effect=TimeoutError('timeout')):
            result = world.refresh_source_video_id(item)
        self.assertEqual(result['videoId'], 'YT7lH6U68S4')
        self.assertEqual(result['playbackStatus'], 'verified')

    def test_enrichment_does_not_promote_unrelated_camera(self):
        html = page([camera('hawaii-pipeline-cam', 'YQN2Z9Y0Qos')])
        item = self.item('bracken-bat-cave')
        item['sourceOnly'] = True
        with patch.object(world, 'fetch_text', return_value=html):
            world.enrich_source_only_embeds([item])
        self.assertFalse(item.get('videoId'))
        self.assertTrue(item['sourceOnly'])

    def test_other_providers_keep_generic_extraction(self):
        item = self.item('other')
        item['sourceType'] = 'other'
        item['sourceUrl'] = 'https://example.com/camera'
        html = '<iframe src="https://www.youtube.com/embed/abcdefghijk"></iframe>'
        self.assertEqual(self.refresh(item, html)['videoId'], 'abcdefghijk')



class VerifiedCameraOverrideTests(unittest.TestCase):
    def test_known_mismatched_sources_use_verified_playback(self):
        cases = [
            ('earthcam-12ab64eb241b5a803748293c633cf8e0', '0tz1y8zLeQU', 'videoId', 'lcVm-Izrpa0'),
            ('livecamcroatia-hr-kamera-senj-uzivo-park-knjizevnika-i-velebitski-kanal',
             '_PCS1MYzbGw', 'embedUrl', 'https://services.whatsupcams.com/wgt/hr_senj10'),
        ]
        for cid, old, field, expected in cases:
            with self.subTest(camera=cid):
                item = {'id': cid, 'sourceUrl': 'https://example.com/camera', 'videoId': old}
                with patch.object(world, 'fetch_text', side_effect=TimeoutError('timeout')):
                    world.refresh_source_video_id(item)
                    world.refresh_source_video_id(item)
                self.assertEqual(item[field], expected)
                self.assertEqual(item['previousVideoId'], old)
                if field != 'videoId':
                    self.assertNotIn('videoId', item)

    def test_offline_live_stream_is_retained_hidden_and_can_recover(self):
        item = {'id': 'offline-cam', 'videoId': 'abcdefghijk', 'priority': 60,
                'playbackStatus': 'verified', 'sourceOnly': False}
        offline = {'status': 'LIVE_STREAM_OFFLINE', 'reason': '', 'playableInEmbed': True}
        with patch.object(world, 'youtube_playability', return_value=offline):
            world.validate_youtube_item(item)
        self.assertTrue(item['sourceOnly'])
        self.assertEqual(item['playbackStatus'], 'unavailable')
        self.assertTrue(item['hiddenSince'])
        self.assertTrue(item['nextReviewAt'])
        live = {'status': 'OK', 'reason': '', 'playableInEmbed': True, 'isLive': True}
        with patch.object(world, 'youtube_playability', return_value=live):
            world.validate_youtube_item(item)
        self.assertFalse(item['sourceOnly'])
        self.assertEqual(item['playbackStatus'], 'verified')


if __name__ == '__main__':
    unittest.main()
