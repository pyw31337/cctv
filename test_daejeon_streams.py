import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

from camera_health_policy import (
    REASON_SOURCE_MISSING, REASON_UTIC_AUDIT, REVIEW_STATUS, carry_over_audit_flags, restore_playable,
)
from daejeon_streams import apply_stream_names, build_url, stream_for
from scripts import sentinel

ROOT = Path(__file__).resolve().parent
STAMP = '20261222.200000'
UTIC = 'https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp?cctvid=E07&kind=E&cctvip={}&cctvch=1&id={}&cctvpasswd={}'
EXPECTED = {
    'CCTV08': ('01', 'CTV0008'), 'CCTV41': ('02', 'CTV0041'), 'CCTV47': ('02', 'CTV0047_SVR'),
    'CCTV51': ('02', 'CTV0051'), 'CCTV78': ('01', 'CTV0041'), 'CCTV81': ('01', 'CTV0044'),
    'CCTV82': ('02', 'CTV0078'), 'CCTV87': ('02', 'CTV0083'),
}


class DaejeonStreamTests(unittest.TestCase):
    def test_numbers_map_to_the_confirmed_folder_and_name(self):
        for camera, stream in EXPECTED.items():
            self.assertEqual(stream_for(camera), stream, camera)
        self.assertEqual(stream_for('CCTV08', 'http://192.168.12.102/media/CTV0099/chunklist.m3u8'), ('02', 'CTV0099'))
        self.assertIsNone(stream_for('unknown'))

    def test_every_camera_has_its_own_stream(self):
        self.assertEqual(len({stream_for(f'CCTV{n:02d}') for n in range(1, 88)}), 87)

    def test_stored_urls_are_corrected_once(self):
        items = [
            {'id': 'DAEJEON_CCTV84', 'source': 'DAEJEON_ITS', 'original_id': 'CCTV84', 'url': build_url('01', 'CTV0084', STAMP)},
            {'id': 'E07058', 'source': 'UTIC', 'url': UTIC.format(119, 'CCTV47', 'CTV0047')},
            {'id': 'L1', 'source': 'UTIC', 'url': UTIC.format(119, 'CCTV47', 'CTV0047')},
        ]
        self.assertEqual(apply_stream_names(items), 2)
        self.assertEqual(items[0]['url'], build_url('02', 'CTV0080', STAMP))
        self.assertTrue(items[1]['url'].endswith('=CTV0047_SVR'))
        self.assertEqual(apply_stream_names(items), 0)

    def test_unprovable_flags_are_released_and_not_carried(self):
        url = UTIC.format(118, 'CCTV08', 'CTV0008')
        flagged = [
            {'id': 'E07001', 'source': 'UTIC', 'url': url, 'status': REVIEW_STATUS, 'health_reason': REASON_UTIC_AUDIT},
            {'id': 'D', 'source': 'DAEJEON_ITS', 'status': REVIEW_STATUS, 'health_reason': REASON_SOURCE_MISSING},
            {'id': 'M', 'source': 'DAEJEON_ITS', 'status': REVIEW_STATUS, 'health_reason': 'reviewed_by_hand'},
            {'id': 'E32009', 'source': 'UTIC', 'url': url, 'status': REVIEW_STATUS, 'health_reason': REASON_UTIC_AUDIT},
        ]
        previous = [dict(item) for item in flagged]
        self.assertEqual(restore_playable(flagged, {}), 2)
        self.assertEqual([item['status'] for item in flagged], ['active', 'active', REVIEW_STATUS, REVIEW_STATUS])
        self.assertEqual(carry_over_audit_flags(flagged[:1], previous, {}), 0)

    def test_sentinel_uses_the_stored_stream(self):
        cam = {'id': 'DAEJEON_CCTV78', 'original_id': 'CCTV78', 'url': build_url('01', 'CTV0041', STAMP)}
        name = sentinel.get_daejeon_stream_id(cam)
        self.assertEqual((sentinel.get_daejeon_media_path(cam, name), name), ('01', 'CTV0041'))

    @unittest.skipUnless(shutil.which('node'), 'node 없음')
    def test_app_uses_the_same_stream(self):
        source = (ROOT / 'js' / 'app.js').read_text(encoding='utf-8')
        names = ['getUrlParam', 'normalizeDaejeonStreamId', 'parseDaejeonMediaUrl', 'getDaejeonStreamId', 'getDaejeonMediaPath']
        parts = [re.search(rf'^function {n}\(.*?^}}', source, re.S | re.M).group(0) for n in names]
        cases = [(build_url(*stream, STAMP), camera, list(stream)) for camera, stream in EXPECTED.items()]
        cases.append((UTIC.format(119, 'CCTV47', 'CTV0047_SVR'), 'E07058', ['02', 'CTV0047_SVR']))
        cases.append((UTIC.format(118, 'CTV0044', 'CTV0044'), 'E07073', ['01', 'CTV0044']))
        # 캐시에 남은 예전 데이터: 51번 이상이 01 폴더로 적혀 있다.
        cases.append((build_url('01', 'CTV0060', STAMP), 'CCTV60', ['02', 'CTV0060']))
        script = "const window = { location: { origin: 'https://pyw31337.github.io' } };\n" + '\n'.join(parts) + f'''
const out = {json.dumps(cases)}.map(([url, id]) => {{
  const name = getDaejeonStreamId({{ original_id: id, id }}, url, id);
  return [getDaejeonMediaPath(url, '', name), name];
}});
console.log(JSON.stringify(out));'''
        run = subprocess.run(['node', '-e', script], capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout), [case[2] for case in cases])


    def test_app_searches_far_enough_back(self):
        # 국내망 확인에서 가장 최근 파일이 25분 전인 카메라가 있었다(CTV0045).
        source = (ROOT / 'js' / 'app.js').read_text(encoding='utf-8')
        minutes = int(re.search(r'DAEJEON_MP4_SEARCH_MINUTES = (\d+);', source).group(1))
        self.assertGreaterEqual(minutes, 40)
        self.assertIn('length: DAEJEON_MP4_SEARCH_MINUTES - 1 }, (_, i) => i + 2), 1]', source)

if __name__ == '__main__':
    unittest.main()
