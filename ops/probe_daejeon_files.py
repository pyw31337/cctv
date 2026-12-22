# 대전 영상 파일이 몇 초에 생기고 언제까지 열리는지 국내망(Mac)에서 확인한다. 읽기 전용, 1~2분.
# 영상 서버만 부르고 대전시 목록·주소 API 는 부르지 않는다. 사용: python3 ops/probe_daejeon_files.py
import collections, datetime, subprocess, time
from concurrent.futures import ThreadPoolExecutor

MEDIA = 'https://tportal.daejeon.go.kr:37084'
KST = datetime.timezone(datetime.timedelta(hours=9))


def fetch(paths, extra, limit=80):
    """연결 하나로 차례로 요청한다. [HTTP 코드] — 응답이 없으면 000."""
    args = ['curl', '-sS', *extra, '--connect-timeout', '5', '-m', '10', '-w', '%{http_code}\n']
    for path in paths:
        args += ['-o', '/dev/null', MEDIA + path]
    try:
        run = subprocess.run(args, capture_output=True, text=True, timeout=limit)
        return run.stdout.split(), run.stderr.strip().splitlines()[-1:]
    except subprocess.TimeoutExpired as error:
        return (error.stdout or b'').decode().split(), ['시간 초과로 중단']


def path(stream, stamp):
    folder, name = stream.split('/')
    return f'/{folder}/media/{name}/{name}_{stamp:%Y%m%d.%H%M%S}.000.mp4'


def now():
    return datetime.datetime.now(KST).replace(microsecond=0)


def codes(result):
    return dict(collections.Counter(result))


print('== 1. 같은 파일들을 HEAD 와 GET 으로 (정각 분, 최근 25분)')
for stream in ['02/CTV0042', '01/CTV0003', '02/CTV0077']:
    start = now().replace(second=0)
    stamps = [start - datetime.timedelta(minutes=m) for m in range(26)]
    paths = [path(stream, s) for s in stamps]
    head, _ = fetch(paths, ['-I'])
    get, error = fetch(paths, ['-r', '0-1023'])
    ok = [f'{s:%H:%M}' for s, c in zip(stamps, get) if c in ('200', '206')]
    print('  ', stream, f'{now():%H:%M:%S}', 'HEAD', codes(head), 'GET', codes(get), ok, error)

print('== 2. 초 단위로 훑기 (1분 전 ~ 11분 전)')


def seconds(stream):
    base = now()
    stamps = [base - datetime.timedelta(seconds=s) for s in range(60, 660)]
    result, error = fetch([path(stream, s) for s in stamps], ['-r', '0-1023'])
    ok = [f'{s:%H:%M:%S}' for s, c in zip(stamps, result) if c in ('200', '206')]
    return stream, f'{base:%H:%M:%S}', f'{len(result)}회', codes(result), ok, error


with ThreadPoolExecutor(3) as pool:
    for row in pool.map(seconds, ['02/CTV0042', '01/CTV0001', '02/CTV0080']):
        print('  ', *row)

print('== 3. 이름을 바로잡은 카메라가 열리는지 (정각 분, 최근 30분)')
FIXED = [f'02/CTV{n:04d}' for n in range(41, 51) if n != 47] + ['02/CTV0047_SVR', '02/CTV0047'] \
    + [f'01/CTV{n:04d}' for n in range(41, 45)] + [f'02/CTV{n:04d}' for n in range(78, 84)]


def fixed(stream):
    start = now().replace(second=0)
    stamps = [start - datetime.timedelta(minutes=m) for m in range(1, 31)]
    result, _ = fetch([path(stream, s) for s in stamps], ['-r', '0-1023'], 40)
    return stream, [f'{s:%H:%M}' for s, c in zip(stamps, result) if c in ('200', '206')], codes(result)


with ThreadPoolExecutor(4) as pool:
    for row in pool.map(fixed, FIXED):
        print('  ', *row)
