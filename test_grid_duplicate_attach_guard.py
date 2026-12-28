import json
import unittest
from pathlib import Path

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
        rows = json.loads((ROOT / 'cctv_data.json').read_text(encoding='utf-8'))
        by_name = {}
        for row in rows:
            by_name.setdefault(row.get('name'), []).append(row)
        self.assertEqual(len(by_name['마석윗3']), 1)
        self.assertEqual(by_name['마석윗3'][0]['id'], 'L180076')
        self.assertIn('media/L180009', by_name['마석윗3'][0]['url'])
        self.assertEqual(len(by_name['창현A앞4(1)']), 1)
        self.assertEqual(len(by_name['창현A앞4(2)']), 1)
        self.assertIn('media/L180007', by_name['창현A앞4(1)'][0]['url'])
        self.assertIn('media/L180065', by_name['창현A앞4(2)'][0]['url'])


if __name__ == '__main__':
    unittest.main()
