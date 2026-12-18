import datetime as dt
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / 'scripts'))
import failure_classifier as fc  # noqa: E402
import audit_world_tour_playability as audit  # noqa: E402

NOW = dt.datetime(2026, 12, 17, 12, 0, tzinfo=dt.timezone.utc)


def yt(vid='AAAAAAAAAAA', **over):
    item = {'id': f'youtube-{vid}', 'videoId': vid, 'sourceOnly': True, 'playbackStatus': 'unavailable',
            'thumbnailUrl': f'https://i.ytimg.com/vi/{vid}/hq.jpg'}
    item.update(over)
    return item


def fake_fetch(table):
    def fetch(url, want_body=False):
        for key, value in table.items():
            if key in url:
                return value if isinstance(value, tuple) else (value, b'')
        return 404, b''
    return fetch


class ClassifyTest(unittest.TestCase):
    def verdict(self, evidence, item=None, thumb=None, hidden=None):
        return fc.classify(item or yt(), evidence, thumb, NOW, hidden)

    def test_oembed_200_means_stream_offline_temporary(self):
        v = self.verdict({'youtube_oembed': 200})
        self.assertEqual((v['kind'], v['cause']), (fc.TEMPORARY, 'stream_offline'))
        self.assertEqual(v['review_days'], 1)

    def test_long_offline_backs_off_but_stays_temporary(self):
        v = self.verdict({'youtube_oembed': 200}, hidden=NOW - dt.timedelta(days=20))
        self.assertEqual((v['kind'], v['cause'], v['review_days']), (fc.TEMPORARY, 'long_offline', 7))

    def test_oembed_401_is_permanent_embedding_disabled(self):
        for status in (401, 403):
            v = self.verdict({'youtube_oembed': status})
            self.assertEqual((v['kind'], v['cause']), (fc.PERMANENT, 'embedding_disabled'))

    def test_oembed_404_is_permanent_removed(self):
        self.assertEqual(self.verdict({'youtube_oembed': 404})['cause'], 'video_removed')

    def test_network_errors_are_temporary_and_not_counted(self):
        for status in ('timeout', 'URLError', 429, 503):
            v = self.verdict({'youtube_oembed': status})
            self.assertEqual((v['kind'], v['cause'], v['count_toward_prune']), (fc.TEMPORARY, 'network_error', False))
        v = self.verdict({'source_page': 'timeout'}, item={'id': 'x', 'sourceUrl': 'https://a'})
        self.assertFalse(v['count_toward_prune'])

    def test_page_alive_but_stream_404_is_temporary_offline(self):
        item = {'id': 'x', 'sourceUrl': 'https://a', 'playUrl': 'https://b/s.m3u8'}
        v = self.verdict({'source_page': 200, 'stream_url': 404}, item=item)
        self.assertEqual((v['kind'], v['cause']), (fc.TEMPORARY, 'stream_offline'))
        v = self.verdict({'source_page': 404, 'stream_url': 404}, item=item)
        self.assertEqual((v['kind'], v['cause']), (fc.PERMANENT, 'source_page_gone'))

    def test_page_alive_without_stream_is_no_stream_detected(self):
        v = self.verdict({'source_page': 200}, item={'id': 'x', 'sourceUrl': 'https://a'})
        self.assertEqual((v['kind'], v['cause']), (fc.UNKNOWN, 'no_stream_detected'))

    def test_source_page_gone_permanent(self):
        v = self.verdict({'source_page': 404, 'thumb_status': 200}, item={'id': 'x', 'sourceUrl': 'https://a'})
        self.assertEqual((v['kind'], v['cause']), (fc.PERMANENT, 'source_page_gone'))

    def test_thumbnail_exists_is_not_proof_of_life(self):
        # 썸네일 200 이어도 해시가 안 바뀐 채 7일이면 '멈춘 화면'
        thumb = {'hash': 'h', 'changed_at': (NOW - dt.timedelta(days=9)).isoformat()}
        v = self.verdict({'source_page': 200, 'thumb_status': 200}, item={'id': 'x', 'sourceUrl': 'https://a'}, thumb=thumb)
        self.assertEqual((v['kind'], v['cause']), (fc.UNKNOWN, 'frozen_thumbnail'))
        fresh = {'hash': 'h', 'changed_at': (NOW - dt.timedelta(days=1)).isoformat()}
        v = self.verdict({'source_page': 200, 'thumb_status': 200}, item={'id': 'x', 'sourceUrl': 'https://a'}, thumb=fresh)
        self.assertEqual(v['cause'], 'no_stream_detected')  # 썸네일이 최근에 바뀌었으니 '멈춘 화면'은 아님

    def test_thumb_state_tracks_changes(self):
        state = fc.update_thumb_state(None, {'thumb_hash': 'a'}, NOW)
        later = NOW + dt.timedelta(days=3)
        same = fc.update_thumb_state(state, {'thumb_hash': 'a'}, later)
        self.assertEqual(same['changed_at'], state['changed_at'])
        changed = fc.update_thumb_state(same, {'thumb_hash': 'b'}, later)
        self.assertEqual(changed['changed_at'], later.isoformat())
        self.assertAlmostEqual(fc.frozen_days(same, later), 3, places=3)


class RetirePolicyTest(unittest.TestCase):
    def test_temporary_is_not_retired_until_long(self):
        v = {'kind': fc.TEMPORARY, 'count_toward_prune': True}
        self.assertFalse(fc.should_retire(v, 5, 5, 10))
        self.assertTrue(fc.should_retire(v, 5, 5, 61))

    def test_permanent_retired_after_threshold(self):
        v = {'kind': fc.PERMANENT, 'count_toward_prune': True}
        self.assertFalse(fc.should_retire(v, 4, 5, 0))
        self.assertTrue(fc.should_retire(v, 5, 5, 0))

    def test_unknown_waits_two_weeks(self):
        v = {'kind': fc.UNKNOWN, 'count_toward_prune': True}
        self.assertFalse(fc.should_retire(v, 5, 5, 3))
        self.assertTrue(fc.should_retire(v, 5, 5, 15))

    def test_network_error_never_retires(self):
        v = {'kind': fc.TEMPORARY, 'count_toward_prune': False}
        self.assertFalse(fc.should_retire(v, 99, 5, 999))


class AssessAndRecoverTest(unittest.TestCase):
    def test_assess_marks_hidden_item_and_restores_when_playable(self):
        item = yt()
        history = {'cameras': {}}
        fetch = fake_fetch({'oembed': 200, 'ytimg': (200, b'frame1')})
        verdicts = audit.assess_failures([item], history, NOW, 2, fetch)
        self.assertEqual(item['failureKind'], fc.TEMPORARY)
        self.assertEqual(item['failureCause'], 'stream_offline')
        self.assertEqual(item['hiddenSince'], NOW.isoformat())
        self.assertIn(item['id'], verdicts)
        self.assertIn('hash', history['cameras'][item['id']]['thumb'])
        # hiddenSince 는 다시 판정해도 유지된다
        later = NOW + dt.timedelta(days=1)
        audit.assess_failures([item], history, later, 2, fetch)
        self.assertEqual(item['hiddenSince'], NOW.isoformat())
        # 라이브가 다시 켜지면(재생 가능) 실패 표시가 사라진다 = 자동 복구
        item.update({'sourceOnly': False, 'playbackStatus': 'verified'})
        audit.assess_failures([item], history, later, 2, fetch)
        for key in fc.FAILURE_FIELDS:
            self.assertNotIn(key, item)

    def test_unchecked_visible_items_are_not_marked_hidden(self):
        # 앱이 그대로 보여 주는 'unchecked' 항목은 숨긴 것이 아니므로 실패 표시도, 퇴출도 없다
        item = yt(sourceOnly=False, playbackStatus='unchecked', embedUrl='https://www.youtube.com/embed/AAAAAAAAAAA')
        verdicts = audit.assess_failures([item], {'cameras': {}}, NOW, 2, fake_fetch({'oembed': 200}))
        self.assertEqual(verdicts, {})
        self.assertNotIn('failureKind', item)
        # 이전 실행에서 잘못 붙은 표시도 지운다
        item.update({'failureKind': 'temporary', 'failureCause': 'stream_offline', 'hiddenSince': NOW.isoformat()})
        audit.assess_failures([item], {'cameras': {}}, NOW, 2, fake_fetch({'oembed': 200}))
        for key in fc.FAILURE_FIELDS:
            self.assertNotIn(key, item)

    def test_permanent_embedding_disabled_verdict(self):
        item = yt()
        verdicts = audit.assess_failures([item], {'cameras': {}}, NOW, 2, fake_fetch({'oembed': 401}))
        self.assertEqual(verdicts[item['id']]['cause'], 'embedding_disabled')

    def test_policy_from_verdict_keeps_legacy_shape(self):
        policy = audit.policy_from_verdict(fc.classify(yt(), {'youtube_oembed': 200}, None, NOW), 2)
        self.assertEqual(policy['classification'], 'transient_delivery')
        for key in ('root_cause', 'recommended_action', 'review_interval_days', 'next_review_at', 'consecutive_failures'):
            self.assertIn(key, policy)


if __name__ == '__main__':
    unittest.main()
