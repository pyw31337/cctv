import json
from pathlib import Path

ROOT = Path(__file__).parent
APP = (ROOT / 'js' / 'app.js').read_text(encoding='utf-8')


def test_attach_boundary_blocks_duplicate_of_other_panel():
    assert 'function isDuplicateOfOtherPanel(panel, cctv)' in APP
    assert 'if (isDuplicateOfOtherPanel(panel, cctv))' in APP
    assert 'Skip duplicate attach' in APP


def test_claim_distinct_slot_checks_same_id():
    assert '!claimed.ids.has(cctv.id)' in APP


def test_direction_suffix_is_kept_for_scene_name():
    assert "replace(/\\((\\d+)\\)/g, '방향$1')" in APP


def test_maseok_and_changhyeon_catalog_rows_are_not_duplicates():
    rows = json.loads((ROOT / 'cctv_data.json').read_text(encoding='utf-8'))
    by_name = {}
    for row in rows:
        by_name.setdefault(row.get('name'), []).append(row)
    assert len(by_name['마석윗3']) == 1
    assert by_name['마석윗3'][0]['id'] == 'L180076'
    assert 'media/L180009' in by_name['마석윗3'][0]['url']
    assert len(by_name['창현A앞4(1)']) == 1
    assert len(by_name['창현A앞4(2)']) == 1
    assert 'media/L180007' in by_name['창현A앞4(1)'][0]['url']
    assert 'media/L180065' in by_name['창현A앞4(2)'][0]['url']
