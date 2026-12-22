# 대전 교통센터 사이트가 영상 주소를 얻는 방법과 파일 생성 주기를 국내망(Mac)에서 조사한다. 읽기 전용.
# 사용: python3 ops/probe_daejeon_api.py   (표준 라이브러리와 curl 만 사용)
import datetime, json, re, subprocess
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urljoin

SITE = 'https://traffic.daejeon.go.kr'
API = SITE + '/web-service/api/v1/traffic/'
KST = datetime.timezone(datetime.timedelta(hours=9))
FAILING = [('01', 1), ('01', 2), ('01', 6), ('01', 33), ('02', 47), ('02', 51), ('02', 84)]
WORKING = [('01', 3), ('02', 42), ('01', 42), ('02', 77)]


def curl(url, *extra, timeout=10):
    out = subprocess.run(['curl', '-sSL', '-m', str(timeout), '--connect-timeout', '5', '-A', 'Mozilla/5.0',
                          '-e', SITE + '/traffic/cctv', '-w', '\n%{http_code}', *extra, url], capture_output=True)
    body, _, code = out.stdout.rpartition(b'\n')
    return int(code or 0), body.decode('utf-8', 'replace')


def post(name, payload):
    return curl(API + name, '-X', 'POST', '-H', 'Content-Type: application/json', '-d', json.dumps(payload))


def minutes_present(stream):
    """최근 40분 중 'HHMM00' 파일이 있는 분 단위 지연값."""
    folder, number = stream
    name = f'CTV{number:04d}'
    now = datetime.datetime.now(KST)
    args = []
    for back in range(0, 41):
        stamp = (now - datetime.timedelta(minutes=back)).strftime('%Y%m%d.%H%M00')
        args += ['-o', '/dev/null', f'https://tportal.daejeon.go.kr:37084/{folder}/media/{name}/{name}_{stamp}.000.mp4']
    out = subprocess.run(['curl', '-sS', '-I', '-m', '40', '--connect-timeout', '5', '-w', '%{http_code}\n', *args],
                         capture_output=True, text=True).stdout.split()
    return f'{folder}/{name}', now.strftime('%H:%M:%S'), [i for i, code in enumerate(out) if code == '200']


print('== 1. 목록 항목 예시')
code, text = post('getCctvList', {})
data = json.loads(text)
items = data if isinstance(data, list) else data.get('list', [])
wanted = {f'CCTV{n:02d}' for _, n in FAILING + WORKING}
for item in items:
    if item.get('matrixinId') in wanted:
        print(json.dumps(item, ensure_ascii=False))

print('== 2. 사이트 코드에서 영상 주소를 만드는 부분')
code, page = curl(SITE + '/traffic/cctv')
seen, queue, hits = set(), [urljoin(SITE, s) for s in re.findall(r'(?:src|href)="([^"]+\.js[^"]*)"', page)], 0
print('  페이지', code, '스크립트', len(queue))
while queue and len(seen) < 80 and hits < 12:
    batch = [u for u in dict.fromkeys(queue) if u not in seen and u.startswith(SITE)][:8]
    queue = [u for u in queue if u not in batch and u not in seen]
    if not batch:
        break
    seen.update(batch)
    with ThreadPoolExecutor(8) as pool:
        for url, (_code, js) in zip(batch, pool.map(curl, batch)):
            for m in re.finditer(r'getCctvVideoUrl|37084|\.000\.mp4|tportal', js):
                if hits < 12:
                    hits += 1
                    print(f'  [{url.rsplit("/", 1)[-1][:40]}]', js[max(0, m.start() - 260):m.end() + 420].replace('\n', ' '), '\n')
            queue += [urljoin(url, c) for c in re.findall(r'["\']((?:\./|/|assets/|js/|static/)[\w./-]+\.js)["\']', js)]
print('  확인한 스크립트', len(seen))

print('== 3. getCctvVideoUrl 시험')
sample = next((i for i in items if i.get('matrixinId') == 'CCTV01'), items[0])
for payload in [{}, sample, {'matrixinId': 'CCTV01'}, {'cctvId': 'CCTV01'}, {'id': 'CCTV01'}]:
    code, text = post('getCctvVideoUrl', payload)
    print('  ', list(payload)[:6], '->', code, text[:260].replace('\n', ' '))

print('== 4. 최근 40분 파일 (분 단위 지연)')
with ThreadPoolExecutor(4) as pool:
    for row in pool.map(minutes_present, FAILING + WORKING):
        print('  ', *row)
