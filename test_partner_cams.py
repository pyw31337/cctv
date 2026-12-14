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
        ids = {i['id'] for i in json.load(open('data/world_tour_cams.json', encoding='utf-8'))['items']}
        for e in P.load_manifest()['items']:
            self.assertIn(f"partner-{e['id']}", ids)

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
        manifest = {'items': [entry(), entry(id='bad', permission={'status': 'granted', 'note': ''})]}
        with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False, encoding='utf-8') as f:
            json.dump(manifest, f, ensure_ascii=False)
        try:
            out = P.PartnerCollector(f.name).collect(today='2026-12-14', month=12)
        finally:
            os.unlink(f.name)
        self.assertEqual([i['id'] for i in out], ['partner-demo-ski'])

    def test_duplicate_ids_rejected(self):
        self.assertTrue(P.validate_manifest({'items': [entry(), entry()]}))


class FrontendThemeTest(unittest.TestCase):
    def test_ski_theme_wiring(self):
        js = open('js/world-tour.js', encoding='utf-8').read()
        self.assertIn('data-world-theme', js)
        self.assertIn('isWorldTourSkiCam', js)
        self.assertIn("worldTourTheme: ''", open('js/app.js', encoding='utf-8').read())


if __name__ == '__main__':
    unittest.main()
