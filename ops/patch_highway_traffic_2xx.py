# Oracle 서버(git 저장소 아님)의 /highway-traffic 이 도로공사의 HTTP 202 응답도 받도록 패치. 멱등.
# 2026-12-23 09:18 부터 data.ex.co.kr 이 정상 본문을 200 대신 202 로 준다.
# 사용: ssh ... "python3 - /home/ubuntu/cctv/server/app.py" < ops/patch_highway_traffic_2xx.py
#       성공하면 sudo systemctl restart cctv
# 종료코드: 0 적용/이미 적용, 2 위치 못 찾음(변경 없음), 3 컴파일 실패(백업 복구).
import py_compile, shutil, sys, time

OLD = "    if response.status_code != 200:\n        raise UpstreamError(f'data.ex.co.kr"
NEW = "    if not 200 <= response.status_code < 300:\n        raise UpstreamError(f'data.ex.co.kr"


def patch(src):
    """패치한 소스를 돌려준다. 위치를 못 찾으면 None."""
    return src.replace(OLD, NEW) if src.count(OLD) == 1 else None


def main(path):
    src = open(path, encoding='utf-8').read()
    if NEW in src:
        print('ALREADY_PATCHED'); return 0
    patched = patch(src)
    if patched is None:
        print('ABORT: highway traffic status check not found'); return 2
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
