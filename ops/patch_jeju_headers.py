#!/usr/bin/env python3
"""Idempotent patch for the Oracle server's /jeju route.

Usage (from a machine with the SSH key):
  git show origin/main:ops/patch_jeju_headers.py | ssh ... 'python3 - /home/ubuntu/cctv/server/app.py'
Makes get_jeju_headers() match the browser's XHR and opens the session on
/jido/mainView.do?DEVICE_KIND=CCTV (the bare path is a 404). Backs up first.
"""
import py_compile
import re
import shutil
import sys
import time

path = sys.argv[1] if len(sys.argv) > 1 else "/home/ubuntu/cctv/server/app.py"
src = open(path, encoding="utf-8").read()
if "JEJU_MAP_PAGE_URL" in src:
    print("ALREADY_PATCHED")
    sys.exit(0)

NEW = '''JEJU_MAP_PAGE_URL = "https://www.jejuits.go.kr/jido/mainView.do?DEVICE_KIND=CCTV"


def get_jeju_headers():
    return {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Referer": JEJU_MAP_PAGE_URL,
        "Origin": "https://www.jejuits.go.kr",
        "Accept": "application/json, text/javascript, */*; q=0.01",
        "Accept-Language": "ko-KR,ko;q=0.9",
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest",
    }
'''
pat = re.compile(r"def get_jeju_headers\(\):\n    return \{.*?\n    \}\n", re.S)
m = pat.search(src)
if not m:
    print("ABORT: get_jeju_headers not found")
    sys.exit(2)
out = src[:m.start()] + NEW + src[m.end():]
# session-open calls: a quoted bare mainView.do URL on its own argument line
out, n = re.subn(r"^(\s+)['\"]https://www\.jejuits\.go\.kr/jido/mainView\.do['\"],\n", r"\1JEJU_MAP_PAGE_URL,\n", out, flags=re.M)
if n == 0:
    print("ABORT: no session-open call found")
    sys.exit(2)
backup = "%s.bak.%s" % (path, time.strftime("%Y%m%d%H%M%S"))
shutil.copy2(path, backup)
open(path, "w", encoding="utf-8").write(out)
try:
    py_compile.compile(path, doraise=True)
except py_compile.PyCompileError as exc:
    shutil.copy2(backup, path)
    print("ABORT: compile failed, restored", exc)
    sys.exit(3)
print("PATCHED session_calls=%d backup=%s" % (n, backup))
