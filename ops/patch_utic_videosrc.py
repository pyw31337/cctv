# Oracle 서버(git 저장소 아님)의 server/app.py 에 UTIC var videoSrc 추출 수정만 적용한다.
# 사용: ssh ... "python3 - /home/ubuntu/cctv/server/app.py" < ops/patch_utic_videosrc.py
# 블록을 못 찾으면 아무것도 바꾸지 않고 종료(코드 2), 컴파일 실패 시 백업으로 복구(코드 3).
import re, sys, shutil, py_compile, time
P = sys.argv[1]
src = open(P, encoding='utf-8').read()
if 'videoSrc' in src and 'HTML_COMMENT' in src or "var\\s+videoSrc" in src:
    print('ALREADY_PATCHED'); sys.exit(0)
base = src.find('General UTIC')
if base < 0:
    print('ABORT: General UTIC block not found'); sys.exit(2)
pat_old = "r'var\\s+[lh]url\\s*=\\s*\"([^\"]+)\"'\n        ]"
i = src.find(pat_old, base)
if i < 0:
    print('ABORT: patterns list not found'); sys.exit(2)
pat_new = ("r'var\\s+[lh]url\\s*=\\s*\"([^\"]+)\"',\n"
           "            r\"var\\s+videoSrc\\s*=\\s*['\\\"]([^'\\\"]+\\.m3u8[^'\\\"]*)['\\\"]\"\n        ]")
s2 = src[:i] + pat_new + src[i + len(pat_old):]
j = s2.find('match = re.search(pat, html)', i)
if j < 0:
    print('ABORT: search call not found'); sys.exit(2)
old = 'match = re.search(pat, html)'
new = "match = re.search(pat, re.sub(r'<!--.*?-->', '', html, flags=re.S))"
s2 = s2[:j] + new + s2[j + len(old):]
bak = P + '.bak.' + time.strftime('%Y%m%d%H%M%S')
shutil.copy2(P, bak)
open(P, 'w', encoding='utf-8').write(s2)
try:
    py_compile.compile(P, doraise=True)
except Exception as e:
    shutil.copy2(bak, P); print('ABORT: compile failed, restored', e); sys.exit(3)
print('PATCHED backup=' + bak)
