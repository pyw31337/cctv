#!/usr/bin/env python3
"""Jeju ITS relay for a domestic (home) machine.

Jeju's firewall blocks the cloud servers (Oracle, Fly), but a home connection
is allowed. This tiny HTTP service runs at home, listens on 127.0.0.1 only and
is reached from Oracle through a reverse SSH tunnel. It only talks to
*.jejuits.go.kr and exposes two endpoints:

  /pl?id=<short id>&sid=<stream uuid>
                          token request + HLS playlist (segment URLs rewritten to
                          relative "r?u=<token>" so the caller can proxy them).
                          The short id (e.g. W191) is resolved with the site's
                          current camera list; sid is only a fallback.
  /list                   current camera list [{id, name}] (no stream ids)
  /r?u=<urlsafe-b64 url>  one playlist/segment/key from an allowed Jeju host
  /health

Standard library only. Never logs query strings (they carry stream tokens).
"""
import argparse
import base64
import http.cookiejar
import re
import sys
import threading
import time
import urllib.error
import urllib.parse as up
import urllib.request as ur
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SITE = "https://www.jejuits.go.kr"
PAGE = SITE + "/jido/mainView.do?DEVICE_KIND=CCTV"
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
XHR_HEADERS = {
    "User-Agent": UA,
    "Referer": PAGE,
    "Origin": SITE,
    "X-Requested-With": "XMLHttpRequest",
    "Accept": "application/json, text/javascript, */*; q=0.01",
    "Accept-Language": "ko-KR,ko;q=0.9",
    "Content-Type": "application/x-www-form-urlencoded",
}
SID_RE = re.compile(r"^[0-9a-fA-F-]{36}$")
ALLOWED_PORTS = (None, 443, 7001)
SESSION_MAX_AGE = 20 * 60
TOKEN_TTL = 45
MAX_BODY = 25 * 1024 * 1024
URI_ATTR_RE = re.compile(r'URI="([^"]+)"')
CAMERA_RE = re.compile(r"CctvOpenPop\(\s*'([^']+)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*\)")
SHORT_ID_RE = re.compile(r"^[A-Za-z]\d{1,5}$")
LIST_TTL = 30 * 60


def parse_camera_list(html):
    """{short id: (name, stream uuid)} from the CCTV map page."""
    cameras = {}
    for short, name, sid in CAMERA_RE.findall(html):
        if SID_RE.match(sid):
            cameras[short] = (name, sid)
    return cameras


def b64e(value):
    return base64.urlsafe_b64encode(value.encode("utf-8")).decode("ascii").rstrip("=")


def b64d(value):
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)).decode("utf-8")


def is_allowed_url(url):
    try:
        parsed = up.urlparse(url)
        host = (parsed.hostname or "").lower()
        port = parsed.port
    except ValueError:
        return False
    if parsed.scheme != "https":
        return False
    if not (host == "jejuits.go.kr" or host.endswith(".jejuits.go.kr")):
        return False
    return port in ALLOWED_PORTS


def rewrite_playlist(text, base_url):
    """Point every referenced resource at the relay's /r endpoint (relative)."""
    def wrap(ref):
        return "r?u=" + b64e(up.urljoin(base_url, ref.strip()))

    out = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            out.append(line)
        elif stripped.startswith("#"):
            out.append(URI_ATTR_RE.sub(lambda m: 'URI="%s"' % wrap(m.group(1)), line))
        else:
            out.append(wrap(stripped))
    return "\n".join(out) + "\n"


class JejuSession:
    def __init__(self):
        self.lock = threading.Lock()
        self.opened_at = 0.0
        self.opener = None
        self.tokens = {}
        self.cameras = {}
        self.cameras_at = 0.0

    def camera_list(self):
        if self.cameras and time.time() - self.cameras_at < LIST_TTL:
            return self.cameras
        opener = self._ensure()
        html = opener.open(ur.Request(PAGE, headers={"User-Agent": UA}), timeout=20).read().decode("utf-8", "ignore")
        cameras = parse_camera_list(html)
        if cameras:
            self.cameras, self.cameras_at = cameras, time.time()
        return self.cameras

    def _open_session(self):
        jar = http.cookiejar.CookieJar()
        opener = ur.build_opener(ur.HTTPCookieProcessor(jar))
        opener.open(ur.Request(PAGE, headers={"User-Agent": UA}), timeout=20).read(2000)
        self.opener, self.opened_at = opener, time.time()

    def _ensure(self, force=False):
        with self.lock:
            if force or self.opener is None or time.time() - self.opened_at > SESSION_MAX_AGE:
                self._open_session()
            return self.opener

    def token_url(self, sid):
        cached = self.tokens.get(sid)
        if cached and time.time() - cached[1] < TOKEN_TTL:
            return cached[0]
        for attempt in (0, 1):
            opener = self._ensure(force=bool(attempt))
            req = ur.Request(SITE + "/jido/streamUrl.do", data=("DEVICE_ID=" + sid).encode(),
                             headers=XHR_HEADERS)
            url = opener.open(req, timeout=20).read().decode("utf-8", "ignore").strip().strip('"')
            if url.startswith("https://") and is_allowed_url(url):
                self.tokens[sid] = (url, time.time())
                return url
        raise RuntimeError("no stream url")


SESSION = JejuSession()


def fetch(url):
    req = ur.Request(url, headers={"User-Agent": UA})
    with ur.urlopen(req, timeout=20) as resp:
        return resp.status, resp.headers.get("Content-Type", ""), resp.read(MAX_BODY)


def looks_like_playlist(url, ctype, body):
    path = up.urlparse(url).path.lower()
    return path.endswith(".m3u8") or "mpegurl" in ctype.lower() or body[:7] == b"#EXTM3U"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "jeju-relay"

    def log_message(self, fmt, *args):  # never log query strings (tokens)
        sys.stderr.write("%s %s\n" % (self.command, self.path.split("?")[0]))

    def _send(self, status, body=b"", ctype="text/plain; charset=utf-8", extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _playlist(self, url, body):
        text = rewrite_playlist(body.decode("utf-8", "ignore"), url)
        self._send(200, text.encode("utf-8"), "application/vnd.apple.mpegurl", {"Cache-Control": "no-store"})

    def do_GET(self):
        parsed = up.urlparse(self.path)
        query = up.parse_qs(parsed.query)
        try:
            if parsed.path == "/health":
                return self._send(200, b"ok")
            if parsed.path == "/pl":
                sid = (query.get("sid") or [""])[0]
                short = (query.get("id") or [""])[0]
                if short:
                    if not SHORT_ID_RE.match(short):
                        return self._send(400, b"bad id")
                    live = SESSION.camera_list().get(short)
                    if live:
                        sid = live[1]
                if not SID_RE.match(sid):
                    return self._send(404 if short else 400, b"unknown camera")
                url = SESSION.token_url(sid)
                status, ctype, body = fetch(url)
                if status != 200:
                    return self._send(502, b"upstream status")
                return self._playlist(url, body)
            if parsed.path == "/list":
                import json
                data = [{"id": k, "name": v[0]} for k, v in sorted(SESSION.camera_list().items())]
                return self._send(200, json.dumps(data, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")
            if parsed.path == "/r":
                url = b64d((query.get("u") or [""])[0])
                if not is_allowed_url(url):
                    return self._send(403, b"host not allowed")
                status, ctype, body = fetch(url)
                if looks_like_playlist(url, ctype, body):
                    return self._playlist(url, body)
                return self._send(200, body, ctype or "application/octet-stream", {"Cache-Control": "max-age=30"})
            return self._send(404, b"not found")
        except (BrokenPipeError, ConnectionResetError):
            return None
        except urllib.error.HTTPError as exc:
            return self._send(502, ("upstream http %s" % exc.code).encode())
        except Exception as exc:  # noqa: BLE001 - report, never crash the service
            sys.stderr.write("error %s\n" % type(exc).__name__)
            return self._send(502, b"relay error")

    do_HEAD = do_GET


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    server = ThreadingHTTPServer((args.bind, args.port), Handler)
    sys.stderr.write("jeju relay on %s:%d\n" % (args.bind, args.port))
    server.serve_forever()


if __name__ == "__main__":
    main()
