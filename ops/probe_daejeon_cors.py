# 대전 영상 주소 API 를 웹페이지에서 직접 부를 수 있는지(CORS) 국내망(Mac)에서 확인한다. 읽기 전용.
# 사용: python3 ops/probe_daejeon_cors.py   (표준 라이브러리와 curl 만 사용)
import collections, json, re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

API = 'https://traffic.daejeon.go.kr/web-service/api/v1/traffic/'
MEDIA = 'https://tportal.daejeon.go.kr:37084'
ORIGIN = ['-H', 'Origin: https://pyw31337.github.io']
JSON = ['-H', 'Content-Type: application/json']
REFERER = ['-H', 'Referer: https://traffic.daejeon.go.kr/traffic/cctv']
OURS = ['-H', 'Referer: https://pyw31337.github.io/']


def curl(url, *extra, timeout=12):
    out = subprocess.run(['curl', '-sS', '-i', '-m', str(timeout), '--connect-timeout', '5', '-A', 'Mozilla/5.0', *extra, url],
                         capture_output=True)
    head, _, body = out.stdout.partition(b'\r\n\r\n')
    while body.startswith(b'HTTP/'):
        head, _, body = body.partition(b'\r\n\r\n')
    return head.decode('latin-1'), body


def brief(head):
    lines = head.split('\r\n')
    keep = [l for l in lines[1:] if re.match(r'(access-control|content-type|content-length|location|allow|accept-ranges|x-frame)', l, re.I)]
    return ' | '.join(lines[:1] + keep)


def public(url):
    for ip, folder in (('118', '01'), ('119', '02')):
        url = url.replace(f'http://210.99.67.{ip}', f'{MEDIA}/{folder}')
    return url


print('== 0. Referer 에 따라 목록 응답이 달라지는지')
items = []
for name, extra in (('대전 사이트', REFERER), ('우리 사이트', OURS), ('없음', [])):
    head, body = curl(API + 'getCctvList', '-X', 'POST', *JSON, *extra, '-d', '{}', timeout=20)
    print(f' {name}:', brief(head) or '응답 없음', f'{len(body)}바이트', body[:120])
    try:
        data = json.loads(body)
        items = items or (data if isinstance(data, list) else data.get('list', []))
    except ValueError:
        pass
if not items:
    sys.exit('목록을 받지 못해 여기서 멈춥니다.')
payload = lambda item: json.dumps([{'cctvUrl': item['cctvUrl']}])
one = next(i for i in items if i['matrixinId'] == 'CCTV42')

print('== 1. CORS')
print(' 목록 POST   ', brief(curl(API + 'getCctvList', '-X', 'POST', *JSON, *ORIGIN, *OURS, '-d', '{}', timeout=20)[0]))
print(' 사전 요청   ', brief(curl(API + 'getCctvVideoUrl', '-X', 'OPTIONS', *ORIGIN, '-H', 'Access-Control-Request-Method: POST',
                             '-H', 'Access-Control-Request-Headers: content-type')[0]))
for name, extra in (('JSON POST', JSON), ('단순 POST', ['-H', 'Content-Type: text/plain'])):
    head, body = curl(API + 'getCctvVideoUrl', '-X', 'POST', *ORIGIN, *OURS, *extra, '-d', payload(one))
    print(f' {name}   ', brief(head), '=>', body[:200])

print('== 2. 재생목록 직접 열기')
for path in ('/02/media/CTV0042/chunklist.m3u8', '/02/media/CTV0042/playlist.m3u8', '/02/media/CTV0042/'):
    head, body = curl(MEDIA + path, *ORIGIN)
    print(' ', path, brief(head), '=>', body[:500])


def check(item):
    head, body = curl(API + 'getCctvVideoUrl', '-X', 'POST', *JSON, *REFERER, '-d', payload(item))
    url = public(body.decode('utf-8', 'replace').strip().strip('"'))
    if not url.startswith(MEDIA):
        return item, 'API 실패 ' + head.split('\r\n')[0], url[:80]
    vhead, video = curl(url, *ORIGIN, *OURS, '-r', '0-1023')
    ok = b'ftyp' in video[:64]
    return item, '재생 가능' if ok else '영상 ' + vhead.split('\r\n')[0], url if ok else url + ' ' + brief(vhead)


print('== 3. 전체 카메라를 API 주소로 열기')
with ThreadPoolExecutor(6) as pool:
    results = list(pool.map(check, items))
print(' ', collections.Counter(r[1] for r in results).most_common())
for item, state, url in [r for r in results if r[1] == '재생 가능'][:6] + [r for r in results if r[1] != '재생 가능'][:12]:
    print('  ', item['matrixinId'], state, url)
good = next((r for r in results if r[1] == '재생 가능'), None)
if good:
    print('  영상 응답:', brief(curl(good[2], *ORIGIN, *OURS, '-r', '0-1023')[0]))
print('== 4. 번호와 폴더 이름이 다른 카메라')
odd = []
for i in items:
    m = re.search(r'192\.168\.12\.(\d+)/media/([^/]+)/', i['cctvUrl'])
    n = int(re.search(r'\d+', i['matrixinId'])[0])
    if not m or m[2] != f'CTV{n:04d}' or (m[1] == '101') != (n < 51):
        odd.append((i['matrixinId'], m and (m[1], m[2])))
print('  ', odd)
print('== 5. 파일 생성 간격 (최근 6분, 초 단위 확인)')
import datetime
KST = datetime.timezone(datetime.timedelta(hours=9))


def cadence(path):
    now = datetime.datetime.now(KST).replace(microsecond=0)
    stamps = [now - datetime.timedelta(seconds=s) for s in range(20, 380)]
    name = path.split('/')[1]
    args = []
    for t in stamps:
        args += ['-o', '/dev/null', f'{MEDIA}/{path[:2]}/media/{name}/{name}_{t:%Y%m%d.%H%M%S}.000.mp4']
    codes = subprocess.run(['curl', '-sS', '-I', '--connect-timeout', '5', '--max-time', '60', '-w', '%{http_code}\n', *args],
                           capture_output=True, text=True).stdout.split()
    return path, f'{now:%H:%M:%S}', f'{len(codes)}회', [f'{t:%H:%M:%S}' for t, c in zip(stamps, codes) if c == '200']


with ThreadPoolExecutor(3) as pool:
    for row in pool.map(cadence, ['02/CTV0042', '01/CTV0001', '02/CTV0080']):
        print('  ', *row)
