#!/usr/bin/env python3
"""Idempotent Oracle patch: Jeju relay routes + /jeju redirect to the relay.

Usage: python3 - /home/ubuntu/cctv/server/app.py < ops/patch_jeju_relay.py
Needs JEJU_RELAY_URL (e.g. http://127.0.0.1:8765) in /etc/cctv.env to take
effect; without it the server behaves exactly as before.
"""
import py_compile
import shutil
import sys
import time

path = sys.argv[1] if len(sys.argv) > 1 else "/home/ubuntu/cctv/server/app.py"
src = open(path, encoding="utf-8").read()
if "JEJU_RELAY_URL" in src:
    print("ALREADY_PATCHED")
    sys.exit(0)

SNIPPET = "# === Jeju relay: Jeju ITS blocks cloud IPs, so a home machine fetches for us ===\n# The home relay is reached through a reverse SSH tunnel on 127.0.0.1. When\n# JEJU_RELAY_URL is unset nothing changes.\nJEJU_RELAY_URL = (os.environ.get('JEJU_RELAY_URL') or '').rstrip('/')\nJEJU_SID_PATTERN = re.compile(r'^[0-9a-fA-F-]{36}$')\n\n\ndef _jeju_relay_pass_through(path, params):\n    try:\n        upstream = requests.get(JEJU_RELAY_URL + path, params=params, timeout=(3, 20))\n    except requests.RequestException as exc:\n        logger.warning('Jeju relay unreachable: %s', type(exc).__name__)\n        return 'Jeju relay unavailable', 502\n    if upstream.status_code != 200:\n        return f'Jeju relay error {upstream.status_code}', 502\n    return flask.Response(\n        upstream.content,\n        status=200,\n        content_type=upstream.headers.get('Content-Type', 'application/octet-stream'),\n        headers={\n            'Access-Control-Allow-Origin': '*',\n            'Cache-Control': upstream.headers.get('Cache-Control', 'no-store'),\n        },\n    )\n\n\n@app.route('/jeju-relay/pl')\ndef jeju_relay_playlist():\n    sid = request.args.get('sid', '')\n    if not JEJU_RELAY_URL or not JEJU_SID_PATTERN.match(sid):\n        return 'Bad request', 400\n    return _jeju_relay_pass_through('/pl', {'sid': sid})\n\n\n@app.route('/jeju-relay/r')\ndef jeju_relay_resource():\n    token = request.args.get('u', '')\n    if not JEJU_RELAY_URL or not token:\n        return 'Bad request', 400\n    return _jeju_relay_pass_through('/r', {'u': token})\n\n\n"
ROUTE = "@app.route('/jeju')\n@app.route('/jeju2')\ndef proxy_jeju():"
ANCHOR = "    target_id = mapped_id or short_id\n    cache_keys = {short_id, target_id}\n    if mapped_id:\n        logger.info(f\"Jeju: Mapped {short_id} -> {target_id}\")\n"
BRANCH = ANCHOR + "\n    if JEJU_RELAY_URL and JEJU_SID_PATTERN.match(target_id):\n        return flask.redirect('/jeju-relay/pl?sid=' + quote(target_id))\n"

needed = ["import os", "import re", "import requests", "quote", "logger", "flask"]
missing = [n for n in needed if n not in src]
if missing or src.count(ROUTE) != 1:
    print("ABORT: unexpected app.py layout", missing, src.count(ROUTE))
    sys.exit(2)
out = src.replace(ROUTE, SNIPPET + ROUTE, 1)
i = out.index("def proxy_jeju():")
j = out.find(ANCHOR, i)
if j < 0:
    print("ABORT: proxy_jeju body not as expected")
    sys.exit(2)
out = out[:j] + BRANCH + out[j + len(ANCHOR):]

backup = "%s.bak.%s" % (path, time.strftime("%Y%m%d%H%M%S"))
shutil.copy2(path, backup)
open(path, "w", encoding="utf-8").write(out)
try:
    py_compile.compile(path, doraise=True)
except py_compile.PyCompileError as exc:
    shutil.copy2(backup, path)
    print("ABORT: compile failed, restored", exc)
    sys.exit(3)
print("PATCHED backup=%s" % backup)
