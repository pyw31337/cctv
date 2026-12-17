import copy
import unittest

from collectors import partner as P


def entry(**over):
    base = {
        'id': 'demo-ski', 'name': '데모 스키장', 'operator': '데모리조트', 'category': 'ski',
        'city': '평창', 'country': 'South Korea', 'lat': 37.6, 'lng': 128.6,
        'embed_type': 'link', 'source_url': 'https://example.com/cam',
        'permission': {'status': 'public_link_only', 'note': '공개 페이지 링크 아웃'},
    }
    base.update(copy.deepcopy(over))
    return base


class PartnerManifestTest(unittest.TestCase):
    def test_shipped_manifest_is_valid(self):
        self.assertEqual(P.validate_manifest(P.load_manifest()), [])

    def test_shipped_items_reach_world_tour_data(self):
        import json
        items = json.load(open('data/world_tour_cams.json', encoding='utf-8'))['items']
        ids = {i['id'] for i in items}
        for e in P.load_manifest()['items']:
            if P.effective_embed_type(e) == 'link':
                self.assertNotIn(f"partner-{e['id']}", ids)  # 직접 재생 불가 항목은 목록에 없다
            else:
                self.assertIn(f"partner-{e['id']}", ids)
        for i in items:
            if i.get('sourceType') == 'partner':
                self.assertFalse(i.get('sourceOnly'))

    def test_permission_note_required(self):
        self.assertTrue(P.validate_entry(entry(permission={'status': 'public_link_only', 'note': ' '})))

    def test_hls_requires_granted(self):
        e = entry(embed_type='hls', play_url='https://example.com/a.m3u8')
        self.assertTrue(P.validate_entry(e))
        self.assertEqual(P.effective_embed_type(e), 'link')  # 안전하게 강등
        e['permission'] = {'status': 'granted', 'note': '이메일 승인', 'granted_at': '2026-12-01', 'attribution': '데모리조트'}
        self.assertEqual(P.validate_entry(e), [])
        item = P.to_world_item(e, '2026-12-14')
        self.assertEqual(item['playUrl'], 'https://example.com/a.m3u8')
        self.assertFalse(item['sourceOnly'])
        self.assertEqual(item['attribution'], '데모리조트')

    def test_granted_requires_attribution_and_date(self):
        e = entry(permission={'status': 'granted', 'note': 'ok'})
        self.assertGreaterEqual(len(P.validate_entry(e)), 2)

    def test_official_embed_allows_youtube_not_hls(self):
        yt = entry(embed_type='youtube', play_url='https://www.youtube.com/embed/abc',
                   permission={'status': 'official_embed', 'note': '공식 채널 임베드 허용'})
        self.assertEqual(P.validate_entry(yt), [])
        hls = entry(embed_type='hls', play_url='https://example.com/a.m3u8',
                    permission={'status': 'official_embed', 'note': 'x'})
        self.assertTrue(P.validate_entry(hls))

    def test_business_needs_granted(self):
        self.assertTrue(P.validate_entry(entry(category='business')))

    def test_coordinates_must_be_in_korea(self):
        self.assertTrue(P.validate_entry(entry(lat=48.0, lng=2.0)))

    def test_link_item_is_source_only_and_seasonal(self):
        e = entry(seasonal={'months': [12, 1, 2, 3]})
        item = P.to_world_item(e, '2026-07-01', month=7)
        self.assertTrue(item['sourceOnly'])
        self.assertEqual(item['playbackStatus'], 'source-only')
        self.assertIs(item['inSeason'], False)
        self.assertIn('ski', item['tags'])
        self.assertEqual(item['sourceType'], 'partner')

    def test_collector_skips_bad_entries_but_keeps_rest(self):
        import json, os, tempfile
        playable = entry(id='ok', embed_type='hls', play_url='https://example.com/a.m3u8',
                         permission={'status': 'public_stream', 'note': 'n', 'attribution': 'a', 'verified_at': '2026-12-17'})
        manifest = {'items': [playable, entry(), entry(id='bad', permission={'status': 'granted', 'note': ''})]}
        with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False, encoding='utf-8') as f:
            json.dump(manifest, f, ensure_ascii=False)
        try:
            out = P.PartnerCollector(f.name).collect(today='2026-12-14', month=12)
        finally:
            os.unlink(f.name)
        # link 항목(demo-ski)과 오류 항목(bad)은 빠지고 직접 재생 가능한 것만 남는다
        self.assertEqual([i['id'] for i in out], ['partner-ok'])

    def test_duplicate_ids_rejected(self):
        self.assertTrue(P.validate_manifest({'items': [entry(), entry()]}))


class PublicStreamAndGuardTest(unittest.TestCase):
    def _pub(self, **over):
        return entry(embed_type='hls', play_url='https://example.com/a.m3u8',
                     permission={'status': 'public_stream', 'note': '공식 사이트 공개 스트림',
                                 'attribution': '데모리조트 공식 웹캠', 'verified_at': '2026-12-17'}, **over)

    def test_public_stream_allows_hls_without_partnership(self):
        e = self._pub()
        self.assertEqual(P.validate_entry(e), [])
        self.assertEqual(P.effective_embed_type(e), 'hls')
        item = P.to_world_item(e, '2026-12-17')
        self.assertFalse(item['sourceOnly'])
        self.assertEqual(item['attribution'], '데모리조트 공식 웹캠')

    def test_public_stream_needs_attribution_and_verified_date(self):
        e = self._pub()
        e['permission'] = {'status': 'public_stream', 'note': 'x'}
        self.assertGreaterEqual(len(P.validate_entry(e)), 2)

    def test_business_still_needs_granted_even_if_public(self):
        self.assertTrue(P.validate_entry(self._pub(category='business')))

    def test_enforce_policy_strips_promoted_playback_from_link_items(self):
        link = P.to_world_item(entry(), '2026-12-17')
        link.update({'sourceOnly': False, 'playUrl': 'https://x/y.m3u8', 'directPlaybackStatus': 'direct_hls',
                     'playbackStatus': 'verified', 'sourceRefreshedAt': 'now'})
        other = {'id': 'roundshot-1', 'sourceType': 'roundshot', 'playUrl': 'https://keep/me.m3u8', 'sourceOnly': False}
        playable = P.to_world_item(self._pub(), '2026-12-17')
        self.assertTrue(P.is_locked_partner_item(link))
        self.assertFalse(P.is_locked_partner_item(playable))
        self.assertEqual(P.enforce_policy([link, other, playable]), 1)
        self.assertTrue(link['sourceOnly'])
        self.assertNotIn('playUrl', link)
        self.assertEqual(link['playbackStatus'], 'source-only')
        self.assertEqual(other['playUrl'], 'https://keep/me.m3u8')
        self.assertEqual(playable['playUrl'], 'https://example.com/a.m3u8')

    def test_build_and_audit_scripts_guard_partner_items(self):
        build = open('scripts/build_world_tour_cams.py', encoding='utf-8').read()
        audit = open('scripts/audit_world_tour_playability.py', encoding='utf-8').read()
        self.assertIn('if is_locked_partner_item(item):', build)
        self.assertIn('enforce_partner_policy(items)', build)
        self.assertIn('world.is_locked_partner_item(item)', audit)
        self.assertIn("str(item.get('sourceType') or '').lower() == 'partner'", audit)  # 감사 퇴출에서 제외


class FrontendThemeTest(unittest.TestCase):
    def test_ski_theme_wiring(self):
        js = open('js/world-tour.js', encoding='utf-8').read()
        self.assertIn('data-world-theme', js)
        self.assertIn('isWorldTourSkiCam', js)
        self.assertIn("worldTourTheme: ''", open('js/app.js', encoding='utf-8').read())


if __name__ == '__main__':
    unittest.main()
