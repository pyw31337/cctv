# Oracle 서버(git 저장소 아님)의 /utic 가 Oracle IP 를 막는 호스트(순천 등)를 직접 리다이렉트하도록 패치. 멱등.
# 사용: ssh ... "python3 - /home/ubuntu/cctv/server/app.py" < ops/patch_utic_direct.py
# 종료코드: 0 적용/이미 적용, 2 블록 못 찾음(변경 없음), 3 컴파일 실패(백업 복구).
import py_compile, shutil, sys, time

HELPER = '# Oracle(클라우드) IP 를 막지만 브라우저는 받아 주는 서버(CORS *)는 프록시를 거치지 않고\n# 사용자 브라우저가 원본에서 직접 받도록 리다이렉트한다. 예: 순천시(its.sc.go.kr:4443).\nUTIC_DIRECT_HOSTS = {\n    host.strip().lower()\n    for host in (os.environ.get(\'UTIC_DIRECT_HOSTS\') or \'its.sc.go.kr\').split(\',\')\n    if host.strip()\n}\n\n\ndef utic_playback_target(real_url):\n    """UTIC 에서 뽑은 주소를 클라이언트가 따라갈 곳으로 바꾼다(직접 허용 호스트의 https 는 그대로)."""\n    parsed = urlparse(real_url or \'\')\n    if parsed.scheme == \'https\' and (parsed.hostname or \'\').lower() in UTIC_DIRECT_HOSTS:\n        return real_url\n    return f"/proxy?url={quote(real_url)}"\n\n\n'

P = sys.argv[1]
src = open(P, encoding='utf-8').read()
if 'def utic_playback_target' in src:
    print('ALREADY_PATCHED'); sys.exit(0)
base = src.find('General UTIC')
old = 'return flask.redirect(f"/proxy?url={quote(real_url)}")'
i = src.find(old, base) if base >= 0 else -1
m = src.find("@app.route('/utic')")
if i < 0 or m < 0 or i - base > 4000:
    print('ABORT: redirect line or /utic route not found'); sys.exit(2)
for name in ('import os', 'from urllib.parse import'):
    if name not in src:
        print('ABORT: missing', name); sys.exit(2)
s2 = src[:i] + 'return flask.redirect(utic_playback_target(real_url))' + src[i + len(old):]
m = s2.find("@app.route('/utic')")
s2 = s2[:m] + HELPER + s2[m:]
bak = P + '.bak.' + time.strftime('%Y%m%d%H%M%S')
shutil.copy2(P, bak)
open(P, 'w', encoding='utf-8').write(s2)
try:
    py_compile.compile(P, doraise=True)
except Exception as e:
    shutil.copy2(bak, P); print('ABORT: compile failed, restored', e); sys.exit(3)
print('PATCHED backup=' + bak)
