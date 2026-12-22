# Oracle 서버(git 저장소 아님)용 멱등 패치. ops/patch_proxy_body_retry.py 적용 후에 쓴다.
#  1) /gits 가 <video src> 로만 제공되는 MP4 카메라(koroad 등)도 찾는다.
#  2) cctvsec 재생목록의 순간적인 404(스트림 재시작)를 재시도한다.
#  3) /proxy 가 MP4 의 Range 요청에 206 으로 답한다(iOS Safari 필수).
# 사용: ssh ... "python3 - /home/ubuntu/cctv/server/app.py" < ops/patch_gits_mp4_and_404.py
#       성공하면 sudo systemctl restart cctv
# 종료코드: 0 적용/이미 적용, 2 위치 못 찾음(변경 없음), 3 컴파일 실패(백업 복구).
import py_compile, shutil, sys, time

MARKER = 'def is_restarting_playlist('
# (이름, 원래 코드, 바꿀 코드, 최소 횟수). 하나라도 없으면 아무것도 바꾸지 않는다.
EDITS = [
    ('playlist 404 helper', 'def fetch_upstream_buffered(url, headers):\n', '''def is_restarting_playlist(resp, url):
    """cctvsec answers 404 for about a second while a stream restarts."""
    parsed = urlparse(url)
    return (resp.status_code == 404
            and (parsed.hostname or '').lower() == 'cctvsec.ktict.co.kr'
            and parsed.path.endswith('.m3u8'))


def fetch_upstream_buffered(url, headers):
''', 1),
    ('playlist 404 retry', '''        try:
            body = read_upstream_body(resp)
            # Same state''', '''        try:
            if attempt < PROXY_BODY_ATTEMPTS and is_restarting_playlist(resp, url):
                time.sleep(0.5 * attempt)
                continue
            body = read_upstream_body(resp)
            # Same state''', 1),
    ('mp4 range', '''        return Response(body, resp.status_code, resp_headers)
    except Exception as e:
        logger.error("Proxy error for''', '''        response = Response(body, resp.status_code, resp_headers)
        if resp.status_code == 200 and content_type.startswith('video/mp4'):
            # iOS Safari only plays MP4 from servers that answer Range with 206.
            response.make_conditional(request.environ, accept_ranges=True, complete_length=len(body))
        return response
    except Exception as e:
        logger.error("Proxy error for''', 1),
    ('gits mp4', '''        match_video = re.search(r'var\\s+videoUrl\\s*=\\s*["\\'](http[^"\\']+)["\\']', html)
''', '''        match_video = (re.search(r'var\\s+videoUrl\\s*=\\s*["\\'](http[^"\\']+)["\\']', html)
                       or re.search(r'<video[^>]+src=["\\'](https?://gitsview\\.gg\\.go\\.kr/[^"\\']+)["\\']', html))
''', 1),
]


def patch(src):
    """(패치한 소스, 못 찾은 항목). 하나라도 못 찾으면 소스는 None."""
    for name, old, new, minimum in EDITS:
        if src.count(old) < minimum:
            return None, name
        src = src.replace(old, new)
    return src, None


def main(path):
    src = open(path, encoding='utf-8').read()
    if MARKER in src:
        print('ALREADY_PATCHED'); return 0
    patched, missing = patch(src)
    if patched is None:
        print('ABORT: not found:', missing); return 2
    bak = path + '.bak.' + time.strftime('%Y%m%d%H%M%S')
    shutil.copy2(path, bak)
    open(path, 'w', encoding='utf-8').write(patched)
    try:
        py_compile.compile(path, doraise=True)
    except Exception as e:
        shutil.copy2(bak, path); print('ABORT: compile failed, restored', e); return 3
    print('PATCHED backup=' + bak)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1]))
