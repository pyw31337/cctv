# Oracle 서버(git 저장소 아님)의 /proxy 가 본문 수신 중 끊긴 응답을 재시도하도록 패치. 멱등.
# 사용: ssh ... "python3 - /home/ubuntu/cctv/server/app.py" < ops/patch_proxy_body_retry.py
#       성공하면 sudo systemctl restart cctv
# 종료코드: 0 적용/이미 적용, 2 위치 못 찾음(변경 없음), 3 컴파일 실패(백업 복구).
import py_compile, shutil, sys, time

HELPER = '''PROXY_BODY_ATTEMPTS = 3
PROXY_BODY_RETRY_BUDGET_SECONDS = 10


def fetch_upstream_buffered(url, headers):
    """fetch_upstream plus the whole body. Some CCTV origins (cctvsec.ktict.co.kr)
    drop the connection mid-body at random; repeating the request succeeds."""
    started = time.monotonic()
    for attempt in range(1, PROXY_BODY_ATTEMPTS + 1):
        resp = fetch_upstream(url, headers)
        try:
            body = read_upstream_body(resp)
            # Same state requests leaves after .content, so callers can re-read it.
            resp._content, resp._content_consumed = body, True
            return resp
        except requests.RequestException as exc:
            if (attempt == PROXY_BODY_ATTEMPTS
                    or time.monotonic() - started > PROXY_BODY_RETRY_BUDGET_SECONDS):
                raise
            logger.warning("Proxy body interrupted (%s), retry %d", type(exc).__name__, attempt)
        finally:
            resp.close()
        time.sleep(0.15 * attempt)


'''
ROUTE = "@app.route('/proxy')\n"
OLD = 'resp = fetch_upstream(target_url, build_proxy_headers(target_url))'
NEW = 'resp = fetch_upstream_buffered(target_url, build_proxy_headers(target_url))'
OLD_ERROR = 'return "Proxy unavailable", 502'
NEW_ERROR = 'return "Proxy unavailable", 502, {\'X-Proxy-Error\': type(e).__name__}'


def patch(src):
    """패치한 소스를 돌려준다. 위치를 못 찾으면 None."""
    needed = ('def fetch_upstream(', 'def read_upstream_body(', 'import requests', 'import time', 'logger')
    route = src.find(ROUTE)
    call = src.find(OLD, route)
    if route < 0 or call < 0 or call - route > 4000 or any(n not in src for n in needed):
        return None
    end = src.find('\n@app.route(', call)
    end = len(src) if end < 0 else end
    body = src[route:end].replace(OLD, NEW, 1).replace(OLD_ERROR, NEW_ERROR, 1)
    return src[:route] + HELPER + body + src[end:]


def main(path):
    src = open(path, encoding='utf-8').read()
    if 'def fetch_upstream_buffered' in src:
        print('ALREADY_PATCHED'); return 0
    patched = patch(src)
    if patched is None:
        print('ABORT: /proxy fetch line not found'); return 2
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
