# Oracle 서버(git 저장소 아님)의 server/app.py 를 UTIC 추출 함수 방식으로 맞춘다. 멱등.
# 사용: ssh ... "python3 - /home/ubuntu/cctv/server/app.py" < ops/patch_utic_extractor.py
# 종료코드: 0 적용/이미 적용, 2 블록 못 찾음(변경 없음), 3 컴파일 실패(백업 복구).
import py_compile, re, shutil, sys, time

HELPER = 'UTIC_STREAM_PATTERNS = [\n    r\'src="([^"]+\\.m3u8[^"]*)"\',\n    r\'source\\s+src="([^"]+)"\\s+type="application/x-mpegURL"\',\n    r\'var\\s+[lh]url\\s*=\\s*"([^"]+)"\',\n    # 지자체별 템플릿은 `var videoSrc = \'...m3u8\';` 형태로 주소를 넣는다(작은따옴표).\n    r"var\\s+videoSrc\\s*=\\s*[\'\\"]([^\'\\"]+\\.m3u8[^\'\\"]*)[\'\\"]",\n]\nHTML_COMMENT_PATTERN = re.compile(r\'<!--.*?-->\', re.S)\n\n\ndef extract_utic_stream_url(html):\n    """UTIC openDataCctvStream.jsp 응답에서 m3u8 주소를 찾는다. 없으면 None.\n\n    주석 처리된 옛 주소(\'<!-- ... playlist.m3u8 -->\')는 건너뛰기 위해 주석을 먼저 제거한다.\n    """\n    body = HTML_COMMENT_PATTERN.sub(\'\', html or \'\')\n    for pat in UTIC_STREAM_PATTERNS:\n        match = re.search(pat, body)\n        if match:\n            return match.group(1)\n    return extract_utic_concat_stream_url(body)\n\n\n# 여수 템플릿: cctvch 값에 따라 두 서버 중 하나의 주소를 \'cctvId\'와 이어 붙여 만든다.\nUTIC_CONCAT_PATTERN = re.compile(\n    r"var\\s+cctvch\\s*=\\s*Number\\(\\"(\\d+)\\"\\)\\s*;\\s*"\n    r"var\\s+cctvId\\s*=\\s*\\"([^\\"]+)\\"\\s*;\\s*"\n    r"if\\s*\\(\\s*cctvch\\s*<=\\s*(\\d+)\\s*\\)\\s*\\{\\s*"\n    r"videoSrc\\s*=\\s*\'([^\']+)\'\\s*\\+\\s*cctvId\\s*\\+\\s*\'([^\']+)\'\\s*;\\s*\\}\\s*else\\s*\\{\\s*"\n    r"videoSrc\\s*=\\s*\'([^\']+)\'\\s*\\+\\s*cctvId\\s*\\+\\s*\'([^\']+)\'\\s*;"\n)\n\n\ndef extract_utic_concat_stream_url(body):\n    """`videoSrc = \'접두\' + cctvId + \'접미\'` 를 cctvch 조건에 맞게 직접 조립한다. 못 맞추면 None."""\n    match = UTIC_CONCAT_PATTERN.search(body or \'\')\n    if not match:\n        return None\n    cctvch, cctv_id, limit, pre1, suf1, pre2, suf2 = match.groups()\n    url = (pre1 + cctv_id + suf1) if int(cctvch) <= int(limit) else (pre2 + cctv_id + suf2)\n    return url if \'.m3u8\' in url and re.fullmatch(r\'https?://[^\\s\\\'"<>]+\', url) else None\n\n\n'

P = sys.argv[1]
src = open(P, encoding='utf-8').read()
if 'def extract_utic_concat_stream_url' in src:
    print('ALREADY_PATCHED'); sys.exit(0)
base = src.find('General UTIC')
if base < 0:
    print('ABORT: General UTIC block not found'); sys.exit(2)
a = src.find('        html = resp.text\n        patterns = [', base)
b = src.find('        if not real_url:', a) if a >= 0 else -1
if a < 0 or b < 0 or b - a > 1500:
    print('ABORT: inline extraction block not found'); sys.exit(2)
s2 = src[:a] + '        real_url = extract_utic_stream_url(resp.text)\n\n' + src[b:]
m = s2.find("@app.route('/utic')")
if m < 0:
    print('ABORT: /utic route not found'); sys.exit(2)
s2 = s2[:m] + HELPER + s2[m:]
bak = P + '.bak.' + time.strftime('%Y%m%d%H%M%S')
shutil.copy2(P, bak)
open(P, 'w', encoding='utf-8').write(s2)
try:
    py_compile.compile(P, doraise=True)
except Exception as e:
    shutil.copy2(bak, P); print('ABORT: compile failed, restored', e); sys.exit(3)
print('PATCHED backup=' + bak)
