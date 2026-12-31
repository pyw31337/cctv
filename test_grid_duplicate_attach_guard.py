import json
import re
import unittest
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).parent
APP = (ROOT / 'js' / 'app.js').read_text(encoding='utf-8')


class GridDuplicateAttachGuardTests(unittest.TestCase):
    def test_attach_boundary_blocks_duplicate_of_other_panel(self):
        self.assertIn('function isDuplicateOfOtherPanel(panel, cctv)', APP)
        self.assertIn('if (isDuplicateOfOtherPanel(panel, cctv))', APP)
        self.assertIn('Skip duplicate attach', APP)

    def test_claim_distinct_slot_checks_same_id(self):
        self.assertIn('!claimed.ids.has(cctv.id)', APP)

    def test_direction_suffix_is_kept_for_scene_name(self):
        self.assertIn("replace(/\\((\\d+)\\)/g, '방향$1')", APP)

    def test_maseok_and_changhyeon_catalog_rows_are_not_duplicates(self):
        # 카탈로그 표기는 소스별로 공백이 다를 수 있어('창현A앞4 (1)') 공백을 빼고 비교한다.
        # 잠근 스트림 매핑(stream_mappings.json)의 카메라가 같은 스트림을 쓰는 중복 행 없이
        # 한 행씩만 존재하는지, 방향 쌍(1)/(2)은 서로 다른 스트림인지 확인한다.
        rows = json.loads((ROOT / 'cctv_data.json').read_text(encoding='utf-8'))
        by_name = {}
        for row in rows:
            by_name.setdefault(str(row.get('name') or '').replace(' ', ''), []).append(row)

        maseok = by_name['마석윗3']
        maseok_ids = [row.get('id') for row in maseok]
        self.assertEqual(len(maseok_ids), len(set(maseok_ids)), f'Duplicate camera id rows: {maseok_ids}')
        maseok_primary = [row for row in maseok if row.get('id') == 'L180076']
        self.assertEqual(len(maseok_primary), 1)
        self.assertIn('media/L180009', maseok_primary[0]['url'])
        for row in maseok:
            url = row.get('url', '')
            if row.get('id') == 'GITS_6692':
                # GITS 6692의 서명된 주소도 같은 L180009 영상을 전달한다.
                # 토큰은 수집 때마다 바뀌므로 공급자 ID와 위치로 별칭을 검증한다.
                self.assertEqual(row.get('source'), 'GITS')
                self.assertEqual(str(row.get('original_id') or ''), '6692')
                self.assertAlmostEqual(float(row['lat']), 37.6521466, delta=0.002)
                self.assertAlmostEqual(float(row['lng']), 127.3159624, delta=0.002)
                if not url:
                    continue  # 일시적인 팝업 수집 실패로 주소가 없던 기존 데이터
                parsed = urlparse(url)
                native = (
                    parsed.scheme == 'https'
                    and parsed.netloc == 'gitsview.gg.go.kr'
                    and re.match(r'^/6692/[^/]+', parsed.path) is not None
                )
                self.assertTrue(
                    native or url == maseok_primary[0]['url'],
                    f'Other stream for 마석윗3: {row.get("id")}',
                )
                continue
            if url.startswith('http') or 'media/' in url:
                self.assertIn('media/L180009', url, f'Other stream for 마석윗3: {row.get("id")}')

        ch1 = by_name['창현A앞4(1)']
        ch2 = by_name['창현A앞4(2)']
        self.assertEqual(len(ch1), 1)
        self.assertEqual(len(ch2), 1)
        self.assertEqual(ch1[0]['id'], 'L180195')
        self.assertEqual(ch2[0]['id'], 'L180196')
        self.assertIn('media/L180007', ch1[0]['url'])
        self.assertIn('media/L180065', ch2[0]['url'])
        self.assertNotEqual(ch1[0]['url'], ch2[0]['url'])


    def test_gits_ingest_preserves_url_when_popup_temporarily_fails(self):
        from scripts.ingest_gits import merge_gits_catalog

        previous_url = 'https://gitsview.gg.go.kr/6692/previous-token'
        existing = [{
            'id': 'GITS_6692', 'original_id': '6692', 'name': '마석윗3',
            'source': 'GITS', 'url': previous_url, 'backup_urls': [],
        }]
        missing = {'id': 'GITS_6692', 'original_id': '6692', 'name': '마석윗3', 'source': 'GITS'}
        merged, _ = merge_gits_catalog(existing, [missing], '2026-12-31T00:00:00Z')
        self.assertEqual(merged[0]['url'], previous_url)
        self.assertEqual(merged[0]['status'], 'active')

        fresh_url = 'https://gitsview.gg.go.kr/6692/fresh-token'
        merged, _ = merge_gits_catalog(existing, [{**missing, 'url': fresh_url}], '2026-12-31T00:00:00Z')
        self.assertEqual(merged[0]['url'], fresh_url)

        renamed = {**missing, 'name': '다른 카메라'}
        merged, _ = merge_gits_catalog(existing, [renamed], '2026-12-31T00:00:00Z')
        self.assertNotIn('url', merged[0])


if __name__ == '__main__':
    unittest.main()
