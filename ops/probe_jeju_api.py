# Oracle 서버에서 /jeju 가 하는 요청(제주 ITS streamUrl.do)을 그대로 재현해 응답 종류를 본다. 읽기 전용.
# 사용: ssh ... "/home/ubuntu/cctv/venv/bin/python -" < ops/probe_jeju_api.py
import re, requests

H = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Referer": "https://www.jejuits.go.kr/jido/mainView.do?DEVICE_KIND=CCTV",
    "Origin": "https://www.jejuits.go.kr",
    "Accept": "application/json, text/javascript, */*; q=0.01",
    "Accept-Language": "ko-KR,ko;q=0.9",
    "Content-Type": "application/x-www-form-urlencoded",
    "X-Requested-With": "XMLHttpRequest",
}
IDS = ['30263538-28af-b3e3-4659-99bc12132b4c', 'ed8b4e50-ce47-6332-39b3-4f351d6a4546', '9ada97bc-eaa6-3af5-730b-eca9960ea816']


def brief(text):
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", text))[:170]


s = requests.Session()
try:
    r = s.get("https://www.jejuits.go.kr/jido/mainView.do?DEVICE_KIND=CCTV", headers=H, timeout=(3, 8))
    print("mainView", r.status_code, "cookies:", sorted(s.cookies.keys()), "|", brief(r.text)[:80])
except Exception as e:
    print("mainView error", e)
for did in IDS:
    try:
        r = s.post("https://www.jejuits.go.kr/jido/streamUrl.do", data={"DEVICE_ID": did}, headers=H, timeout=(3, 12))
        t = r.text.strip().strip('"')
        kind = "URL" if t.startswith("http") else "NOT-URL"
        print("streamUrl", did[:8], r.status_code, kind, "|", (t.split('?')[0][:70] if kind == "URL" else brief(t)))
    except Exception as e:
        print("streamUrl error", did[:8], e)
