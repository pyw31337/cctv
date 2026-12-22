# 사용자 Mac(국내 IP)에서 실행: 제주 ITS 사이트의 스트림 주소 획득 흐름을 조사하고 독도 직접 접속을 비교한다.
# 읽기 전용. 쿠키·토큰 값은 출력하지 않는다.   사용: python3 - < ops/research_jeju_flow.py
import http.cookiejar, re, ssl, urllib.parse as up, urllib.request as ur

BASE = "https://www.jejuits.go.kr"
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
DOKDO_ALL = ['https://kbscctv-cache.loomex.net/lowStream/_definst_/9957_low.stream/playlist.m3u8?wowzatokenendtime=1796839200&wowzatokenstarttime=1796752800&wowzatokenhash=MCHAj5LqhcX0BlVoGxZ3Lnqo8CX5ssB7-Qd3QRGtYlE=', 'https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp?cctvid=L933070&cctvName=%EA%B2%BD%EB%B6%81+%EC%9A%B8%EB%A6%89+%EC%A0%80%EB%8F%99%ED%95%AD&kind=KB&cctvip=9987&id=N1IdQ9UD0nR7muiNeqLh4bgWZjdDCgISUwUd435dk9o%3D']
DOKDO = [u for u in DOKDO_ALL if 'utic.go.kr' not in u]
SAMPLES = [('C1', '30263538-28af-b3e3-4659-99bc12132b4c'), ('C10', 'ed8b4e50-ce47-6332-39b3-4f351d6a4546'), ('C11', '9ada97bc-eaa6-3af5-730b-eca9960ea816'), ('C12', 'c9366a48-33e3-c5de-447c-b2b8b7e0b118')]
jar = http.cookiejar.CookieJar()
op = ur.build_opener(ur.HTTPCookieProcessor(jar), ur.HTTPSHandler(context=ssl.create_default_context()))


def req(url, data=None, headers=None, timeout=15):
    h = {"User-Agent": UA, "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "Accept-Language": "ko-KR,ko;q=0.9"}
    h.update(headers or {})
    r = ur.Request(url, data=data.encode() if data else None, headers=h)
    try:
        x = op.open(r, timeout=timeout)
        return x.status, x.geturl(), x.headers.get("Content-Type", ""), x.read(400000).decode("utf8", "ignore")
    except ur.HTTPError as e:
        return e.code, url, e.headers.get("Content-Type", "") if e.headers else "", e.read(4000).decode("utf8", "ignore")
    except Exception as e:
        return 0, url, "", str(e)[:100]


def brief(t, n=160):
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", t))[:n]


print("=== 1) 메인 페이지")
for path in ("/jido/mainView.do", "/jido/", "/"):
    s, u, ct, body = req(BASE + path)
    title = re.search(r"<title>(.*?)</title>", body, re.S)
    print(path, s, ct[:30], len(body), "title:", brief(title.group(1), 60) if title else "-", "| cookies:", len(jar))
    if s == 200 and len(body) > 3000:
        main = body
        break
else:
    main = body

print("=== 2) 페이지/스크립트에서 스트림 관련 코드")
hits = []
srcs = re.findall(r'<script[^>]+src=["\']([^"\']+)["\']', main)
pages = {"main": main}
for sc in srcs[:14]:
    if sc.startswith("//"):
        sc = "https:" + sc
    full = up.urljoin(BASE + "/jido/", sc)
    if "jejuits.go.kr" not in full:
        continue
    s, u, ct, body = req(full)
    if s == 200:
        pages[sc.split("?")[0][-40:]] = body
for name, body in pages.items():
    for m in re.finditer(r"streamUrl|stremid|getCurFeatureInfo|DEVICE_ID|hls|m3u8|\.stream|wowza", body, re.I):
        a = max(0, m.start() - 70)
        hits.append((name, re.sub(r"\s+", " ", body[a:m.end() + 110])))
        if len([h for h in hits if h[0] == name]) >= 5:
            break
seen = set()
for name, line in hits[:24]:
    if line in seen:
        continue
    seen.add(line)
    print("[%s] %s" % (name, line[:200]))

print("=== 3) streamUrl.do 시험 (세션 쿠키 %d개)" % len(jar))
for short, uid in SAMPLES:
    s, u, ct, body = req(BASE + "/jido/streamUrl.do", data="DEVICE_ID=" + uid,
                         headers={"Referer": BASE + "/jido/mainView.do", "X-Requested-With": "XMLHttpRequest", "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"})
    t = body.strip().strip('"')
    kind = ("URL host=" + up.urlparse(t).netloc) if t.startswith("http") else ("TEXT " + brief(t, 50))
    print(short, uid[:8], s, kind)

print("=== 4) 독도 직접 접속 (Mac 기준)")
for d in DOKDO:
    s, u, ct, body = req(d, timeout=12)
    print(up.urlparse(d).netloc, s, ct[:30], "EXTM3U" if body.startswith("#EXTM3U") else brief(body, 50))
