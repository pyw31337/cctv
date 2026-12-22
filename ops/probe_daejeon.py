# 대전 카메라를 국내 가정망(Mac)에서 열어 보는 읽기 전용 점검. 표준 라이브러리와 curl 만 쓴다.
# 서버(GitHub·Oracle)에서는 대전시 서버에 접속이 안 돼 상태를 알 수 없다.
# 사용(cctv 폴더): python3 ops/probe_daejeon.py
import collections, datetime, json, re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urlparse

OFFSETS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 1]  # js/app.js 와 같은 순서
KST = datetime.timezone(datetime.timedelta(hours=9))


def curl(url, *extra, timeout=8):
    """(HTTP 코드, curl 종료코드, 본문). TLS 인증서를 검증한다 — 브라우저와 같은 조건."""
    out = subprocess.run(['curl', '-sS', '-m', str(timeout), '--connect-timeout', '5', '-A', 'Mozilla/5.0',
                          '-w', '\n%{http_code}', *extra, url], capture_output=True)
    body, _, code = out.stdout.rpartition(b'\n')
    return int(code or 0), out.returncode, body


def stream_of(cam):
    url = cam.get('url') or ''
    query = parse_qs(urlparse(url).query)
    number = re.search(r'(\d+)$', (query.get('cctvpasswd') or [cam.get('original_id') or cam['id']])[0])
    if not number:
        return None
    ip = (query.get('cctvip') or [''])[0]
    folder = {'118': '01', '119': '02'}.get(ip) or ('01' if int(number[1]) < 51 else '02')
    return folder, 'CTV' + number[1].zfill(4)


def probe(stream):
    folder, name = stream
    seen = []
    now = datetime.datetime.now(KST)
    for offset in OFFSETS:
        stamp = (now - datetime.timedelta(minutes=offset)).strftime('%Y%m%d.%H%M00')
        code, exit_code, body = curl(f'https://tportal.daejeon.go.kr:37084/{folder}/media/{name}/{name}_{stamp}.000.mp4', '-r', '0-1023')
        if code in (200, 206) and b'ftyp' in body[:64]:
            return f'재생 가능(offset {offset}분)'
        seen.append(code or f'curl{exit_code}')
        if not code:
            break
    return '실패 ' + ','.join(str(s) for s in dict.fromkeys(seen))


def main():
    cams = [c for c in json.load(open('cctv_data.json', encoding='utf-8'))
            if c.get('source') == 'DAEJEON_ITS' or str(c.get('id')).startswith('E07')]
    code, exit_code, body = curl('https://traffic.daejeon.go.kr/web-service/api/v1/traffic/getCctvList', '-X', 'POST',
                                 '-H', 'Content-Type: application/json', '-H', 'Referer: https://traffic.daejeon.go.kr/traffic/cctv',
                                 '-d', '{}', timeout=20)
    print(f'목록 API: HTTP {code} curl {exit_code} {len(body)}바이트')
    try:
        data = json.loads(body)
        items = data if isinstance(data, list) else data.get('list', [])
        live = {str(i.get('matrixinId')) for i in items}
        ours = {str(c.get('original_id')) for c in cams if c['source'] == 'DAEJEON_ITS'}
        print(f'  현재 {len(live)}대 / 우리 {len(ours)}대 / 새로 생김 {sorted(live - ours)[:20]} / 사라짐 {sorted(ours - live)[:20]}')
    except ValueError:
        print('  본문:', body[:120])
    streams = collections.defaultdict(list)
    for cam in cams:
        streams[stream_of(cam)].append(cam['id'])
    streams.pop(None, None)
    order = sorted(streams)
    first = [probe(s) for s in order[:3]]
    if all('curl' in r for r in first):
        print('영상 서버 접속 불가:', first, '(curl 28=시간 초과, 60=인증서, 35/56=연결 끊김)')
        return 1
    with ThreadPoolExecutor(8) as pool:
        results = first + list(pool.map(probe, order[3:]))
    print('영상', len(order), '개:', collections.Counter(re.sub(r'\(.*', '', r) for r in results).most_common())
    print('지연:', collections.Counter(r for r in results if r.startswith('재생')).most_common())
    print('안 되는 카메라:', [(s[0] + '/' + s[1], r) for s, r in zip(order, results) if not r.startswith('재생')])
    return 0


if __name__ == '__main__':
    sys.exit(main())
