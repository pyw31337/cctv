"""Tests for phase-1a /resolve + /healthz (PLAN.md §4.1).

Run from the test-app directory (a copy of the patched server):
    cd /tmp/cctv_test_app
    CCTV_DISABLE_STARTUP_JOBS=1 CCTV_ROOT_DIR=/tmp/cctv_test_app \
      UTIC_API_KEY=test-key /tmp/cctv_test_venv/bin/python -m unittest \
      -v test_resolve

Layout note: the test app is flat (app.py + resolve_contract.py +
probe.py + catalog.py + cctv_runtime.py + highway_traffic.py), mirroring
the Fly.io image. A mini cctv_data.json is written by setUpModule.

Upstream traffic is fully mocked; no live server, no real provider is
contacted. The mock HTTP server on 127.0.0.1 is used only by the probe
tests, with probe.is_safe_probe_target patched to allow loopback for
those tests (the guard itself is tested separately with literal IPs).
"""

import base64
import json
import os
import sys
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote, unquote, urlparse, parse_qs

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

os.environ.setdefault("CCTV_DISABLE_STARTUP_JOBS", "1")
os.environ.setdefault("CCTV_ROOT_DIR", "/tmp/cctv_test_app")
os.environ.setdefault("UTIC_API_KEY", "test-key")

import requests  # noqa: E402

import app as server_app  # noqa: E402
import catalog as catalog_mod  # noqa: E402
import probe as probe_mod  # noqa: E402
import resolve_contract as contract  # noqa: E402
from probe import ProbeCache, ProbeResult, is_safe_probe_target  # noqa: E402

MINI_CATALOG = [
    {
        "id": "E07001", "name": "가수원네거리", "source": "UTIC",
        "original_id": "E07001", "canonical_id": "E07001",
        "url": "https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp"
               "?cctvid=E07001&kind=Z3&cctvip=12345",
        "directUrl": "", "backup_urls": [],
    },
    {
        "id": "GITS_105", "name": "발안IC", "source": "GITS",
        "original_id": "105", "canonical_id": "GITS_105",
        "url": "https://gits.gg.go.kr/web/popup/webCctvPopup.do?cctvId=105",
        "directUrl": "", "backup_urls": [],
    },
    {
        "id": "JEJU_C75", "name": "제주국제공항", "source": "JEJU",
        "original_id": "C75", "canonical_id": "JEJU_C75",
        "url": "", "directUrl": "", "backup_urls": [],
    },
    {
        "id": "DAEJEON_CCTV08", "name": "대전역", "source": "DAEJEON",
        "original_id": "CCTV08", "canonical_id": "DAEJEON_CCTV08",
        "url": "", "directUrl": "", "backup_urls": [],
    },
    {
        "id": "SPATIC_1", "name": "스파틱 테스트", "source": "SPATIC",
        "original_id": "SPATIC_1", "canonical_id": "SPATIC_1",
        "url": "https://spatic.example.com/live.m3u8",
        "directUrl": "https://spatic.example.com/live.m3u8",
        "backup_urls": [],
    },
    {
        "id": "L933067", "name": "별칭 테스트", "source": "UTIC",
        "original_id": "L933067", "canonical_id": "L933067",
        "url": "https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp"
               "?cctvid=L933067&kind=O",
        "directUrl": "", "backup_urls": [],
    },
    {
        "id": "NOURL_1", "name": "주소 없음", "source": "SPATIC",
        "original_id": "NOURL_1", "canonical_id": "NOURL_1",
        "url": "", "directUrl": "", "backup_urls": [],
    },
    {
        "id": "KB_777", "name": "KB 테스트", "source": "KBS",
        "original_id": "777", "canonical_id": "KB_777",
        "url": "https://www.utic.go.kr/map/getGyeonggiCctvUrl.do?cctvIp=777",
        "directUrl": "/kb?cctvip=777",
        "backup_urls": [],
    },
    {
        # Fix 4: KBS row with NO cctvip anywhere; original_id is the
        # cctvIp for getGyeonggiCctvUrl.do. The catalog URL is an expired
        # Wowza-signed URL that must NOT be probed directly.
        "id": "KBS_9954", "name": "KB 원본ID 테스트", "source": "KBS",
        "original_id": "9954", "canonical_id": "KBS_9954",
        "url": "https://kbscctv-cache.loomex.net/lowStream/_definst_/"
               "9954_low.stream/playlist.m3u8?wowzatokenstarttime=100",
        "directUrl": "",
        "backup_urls": [],
    },
    {
        # Fix 5: UTIC row with a direct HLS URL but NO kind — used to be
        # misrouted to the JSP scrape and failed as no_url.
        "id": "L180020", "name": "UTIC 직접 테스트", "source": "UTIC",
        "original_id": "L180020", "canonical_id": "L180020",
        "url": "https://211.57.45.101/media/L180020/chunklist.m3u8",
        "directUrl": "https://211.57.45.101/media/L180020/chunklist.m3u8",
        "backup_urls": [],
    },
]


def setUpModule():
    # Write the mini catalog into THIS test app's dir (CCTV_ROOT_DIR),
    # not a hardcoded path: the fix test app runs from its own copy.
    root = os.environ.get("CCTV_ROOT_DIR", "/tmp/cctv_test_app")
    path = os.path.join(root, "cctv_data.json")
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(MINI_CATALOG, handle, ensure_ascii=False)


# ---------------------------------------------------------------------------
# Fake upstream responses
# ---------------------------------------------------------------------------

class FakeResponse:
    def __init__(self, status_code=200, text="", url="", headers=None):
        self.status_code = status_code
        self.text = text
        self.url = url
        self.headers = headers or {}
        self.is_redirect = False
        self.is_permanent_redirect = False
        self.raw = None

    def close(self):
        pass

    def json(self):
        return json.loads(self.text) if self.text else {}


def _wowza_token_manifest():
    query = "wowzatokenstarttime=1700000000&wowzatokenendtime=1700000600&wowzatokenhash=abcdef"
    token = base64.b64encode(query.encode()).decode()
    return "#EXTM3U\n#EXT-X-VERSION:3\nchunklist_%s.m3u8\n" % token


def fake_verified_request(method, url, session=None, **kwargs):
    """Stand-in for app.verified_request: answers every provider upstream."""
    VERIFIED_CALLS.append((method, url, session, kwargs.get("timeout")))
    if "gitsview.gg.go.kr" in url and url.endswith("!hls"):
        return FakeResponse(200, "https://gits.example.com/live.m3u8", url=url)
    if url.endswith("!hls"):
        # Z3 token endpoint -> signed m3u8 (plain-http cctvsec host, so the
        # proxy-wrap path is exercised too).
        return FakeResponse(200, "http://cctvsec.ktict.co.kr:8081/sess/abc/playlist.m3u8", url=url)
    if "openDataCctvStream.jsp" in url:
        return FakeResponse(200, '<html><video src="https://utic.example.com/stream.m3u8"></video></html>', url=url)
    if "getGyeonggiCctvUrl.do" in url:
        return FakeResponse(200, "https://kbsapi.loomex.net/v1/api/cctvRequest/777", url=url)
    if "kbsapi.loomex.net" in url:
        return FakeResponse(200, _wowza_token_manifest(), url=url)
    if "getCurFeatureInfo.do" in url:
        return FakeResponse(200, "{}", url=url)
    if "streamUrl.do" in url:
        return FakeResponse(200, '"https://jeju.example.com/live.m3u8"', url=url)
    if "mainView.do" in url:
        return FakeResponse(200, "ok", url=url)
    if "tportal.daejeon.go.kr" in url:
        return FakeResponse(206, "", url=url)
    return FakeResponse(404, "not mocked: " + url, url=url)


def fake_requests_get(url, **kwargs):
    if "gits.gg.go.kr" in url:
        html = '<html><script>$.get("https://gitsview.gg.go.kr/token123!hls");</script></html>'
        return FakeResponse(200, html, url=url)
    return _real_requests_get(url, **kwargs)


_real_requests_get = requests.get


class FakeProbeCache:
    """Probe cache stub: every probed URL is alive."""

    def __init__(self):
        self.calls = []  # (url, session) per verify call

    def verify(self, url, deadline, session=None):
        self.calls.append((url, session))
        return ProbeResult(True, "hls", "test-ok")


# Every verified_request call (method, url, session, timeout) — cleared
# by the tests that assert on resolver/probe session sharing.
VERIFIED_CALLS = []


# ---------------------------------------------------------------------------
# Contract tests (pure stdlib, no Flask)
# ---------------------------------------------------------------------------

class ContractTest(unittest.TestCase):
    def test_success_payload_shape(self):
        payload = contract.success_payload(
            "E07001", "E07001", "https://x/y.m3u8", "hls", "z3",
            "2026-12-11T07:00:00Z", cache_age_min=12, expires_in_s=110)
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["cache_age_min"], 12)
        self.assertEqual(payload["expires_in_s"], 110)
        self.assertEqual(payload["resolver"], "z3")

    def test_success_payload_omits_z3_only_fields(self):
        payload = contract.success_payload(
            "GITS_105", "GITS_105", "https://x/y.m3u8", "hls", "gits",
            "2026-12-11T07:00:00Z")
        self.assertNotIn("cache_age_min", payload)
        self.assertNotIn("expires_in_s", payload)

    def test_failure_payload_all_reasons(self):
        for reason in contract.REASONS:
            payload = contract.failure_payload("E07001", "E07001", reason)
            self.assertEqual(payload["status"], "failed")
            self.assertEqual(payload["reason"], reason)
            self.assertIn("message", payload)
            self.assertIsInstance(payload["retryable"], bool)
            if payload["retryable"]:
                self.assertIn("retry_after_s", payload)
            else:
                self.assertNotIn("retry_after_s", payload)

    def test_failure_payload_fallback(self):
        payload = contract.failure_payload(
            "E07001", "E07001", "upstream_down",
            fallback_direct_url="https://direct.example.com/x.m3u8")
        self.assertEqual(payload["fallback"]["direct_url"],
                         "https://direct.example.com/x.m3u8")

    def test_unknown_reason_falls_back_to_unknown(self):
        payload = contract.failure_payload("E07001", "E07001", "not-a-reason")
        self.assertEqual(payload["reason"], "unknown")

    def test_infer_url_kind(self):
        self.assertEqual(contract.infer_url_kind("https://x/a.m3u8?k=1"), "hls")
        self.assertEqual(contract.infer_url_kind("https://x/a.mp4"), "mp4")
        self.assertEqual(contract.infer_url_kind("https://www.youtube.com/watch?v=1"), "youtube")
        self.assertEqual(contract.infer_url_kind("https://x/stream"), "redirect")

    def test_deadline(self):
        deadline = contract.Deadline(8.0)
        self.assertFalse(deadline.expired())
        self.assertGreater(deadline.remaining(), 7.0)
        self.assertAlmostEqual(deadline.timeout_for(3.0), 3.0)
        short = contract.Deadline(0.05)
        time.sleep(0.06)
        self.assertTrue(short.expired())
        with self.assertRaises(TimeoutError):
            short.check()
        with self.assertRaises(ValueError):
            contract.Deadline(0)


# ---------------------------------------------------------------------------
# Probe tests (mock HTTP server on loopback; guard patched for these only)
# ---------------------------------------------------------------------------

class MockHandler(BaseHTTPRequestHandler):
    # Every request the mock server receives: (method, path, referer-or-None).
    # Tests clear this before asserting on probe session/header behaviour.
    calls = []

    def log_message(self, *args):
        pass

    def do_GET(self):
        MockHandler.calls.append(("GET", self.path, self.headers.get("Referer")))
        if self.path == "/master.m3u8":
            # Master playlist whose first entry is a VARIANT playlist.
            body = (b"#EXTM3U\n#EXT-X-VERSION:3\n"
                    b"#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=720x480\n"
                    b"variant.m3u8?x=1\n")
            self._send(200, body, "application/vnd.apple.mpegurl")
        elif self.path == "/variant.m3u8?x=1":
            body = b"#EXTM3U\n#EXT-X-VERSION:3\nseg0.ts\n"
            self._send(200, body, "application/vnd.apple.mpegurl")
        elif self.path == "/master404.m3u8":
            body = (b"#EXTM3U\n#EXT-X-VERSION:3\n"
                    b"#EXT-X-STREAM-INF:BANDWIDTH=2800000\n"
                    b"missing-variant.m3u8\n")
            self._send(200, body, "application/vnd.apple.mpegurl")
        elif self.path == "/deep1.m3u8":
            body = b"#EXTM3U\n#EXT-X-VERSION:3\ndeep2.m3u8\n"
            self._send(200, body, "application/vnd.apple.mpegurl")
        elif self.path == "/deep2.m3u8":
            body = b"#EXTM3U\n#EXT-X-VERSION:3\ndeep3.m3u8\n"
            self._send(200, body, "application/vnd.apple.mpegurl")
        elif self.path == "/deep3.m3u8":
            body = b"#EXTM3U\n#EXT-X-VERSION:3\nseg0.ts\n"
            self._send(200, body, "application/vnd.apple.mpegurl")
        elif self.path == "/good.m3u8":
            body = b"#EXTM3U\n#EXT-X-VERSION:3\nseg0.ts\n"
            self._send(200, body, "application/vnd.apple.mpegurl")
        elif self.path == "/seg0.ts":
            self._send(200, b"\x00" * 188, "video/MP2T")
        elif self.path == "/empty.m3u8":
            self._send(200, b"#EXTM3U\n", "application/vnd.apple.mpegurl")
        elif self.path == "/notplaylist.m3u8":
            self._send(200, b"<html>not a playlist</html>", "text/html")
        elif self.path == "/clip.mp4":
            self._send(200, b"\x00" * 16, "video/mp4")
        elif self.path == "/missing.m3u8":
            self._send(404, b"nope", "text/plain")
        else:
            self._send(404, b"nope", "text/plain")

    def do_HEAD(self):
        MockHandler.calls.append(("HEAD", self.path, self.headers.get("Referer")))
        if self.path == "/clip.mp4":
            self._send(200, b"", "video/mp4")
        else:
            self._send(404, b"", "text/plain")

    def _send(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)


class RecordingSession:
    """Minimal requests-like session delegating to real requests, recording
    every call. Proves the probe uses the shared session for all hops."""

    def __init__(self):
        self.calls = []  # (method, url)

    def get(self, url, **kwargs):
        self.calls.append(("GET", url))
        return requests.get(url, **kwargs)

    def head(self, url, **kwargs):
        self.calls.append(("HEAD", url))
        return requests.head(url, **kwargs)

    def close(self):
        pass


class ProbeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls._real_guard = probe_mod.is_safe_probe_target
        probe_mod.is_safe_probe_target = lambda url: True  # loopback only for tests

    @classmethod
    def tearDownClass(cls):
        probe_mod.is_safe_probe_target = cls._real_guard
        cls.server.shutdown()
        cls.server.server_close()

    def base(self, path):
        return "http://127.0.0.1:%d%s" % (self.port, path)

    def test_playlist_and_segment_ok(self):
        result = probe_mod.verify_playable_url(
            self.base("/good.m3u8"), contract.Deadline(8.0))
        self.assertTrue(result.ok, result.detail)
        self.assertEqual(result.kind, "hls")

    def test_playlist_404(self):
        result = probe_mod.verify_playable_url(
            self.base("/missing.m3u8"), contract.Deadline(8.0))
        self.assertFalse(result.ok)
        self.assertIn("playlist-http-404", result.detail)

    def test_playlist_empty(self):
        result = probe_mod.verify_playable_url(
            self.base("/empty.m3u8"), contract.Deadline(8.0))
        self.assertFalse(result.ok)
        self.assertIn("playlist-empty", result.detail)

    def test_not_a_playlist(self):
        result = probe_mod.verify_playable_url(
            self.base("/notplaylist.m3u8"), contract.Deadline(8.0))
        self.assertFalse(result.ok)
        self.assertIn("not-a-playlist", result.detail)

    def test_mp4_head_ok(self):
        result = probe_mod.verify_playable_url(
            self.base("/clip.mp4"), contract.Deadline(8.0))
        self.assertTrue(result.ok, result.detail)
        self.assertEqual(result.kind, "mp4")

    def test_youtube_not_probed(self):
        result = probe_mod.verify_playable_url(
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ", contract.Deadline(8.0))
        self.assertFalse(result.ok)
        self.assertEqual(result.detail, "not-probed")

    def test_guard_rejects_loopback_and_private(self):
        self.assertFalse(is_safe_probe_target("http://127.0.0.1/x.m3u8"))
        self.assertFalse(is_safe_probe_target("http://10.0.0.1/x.m3u8"))
        self.assertFalse(is_safe_probe_target("http://localhost/x.m3u8"))
        self.assertFalse(is_safe_probe_target("ftp://example.com/x.m3u8"))
        self.assertTrue(is_safe_probe_target("http://8.8.8.8/x.m3u8"))

    def test_probe_cache(self):
        cache = ProbeCache(ttl_s=60)
        deadline = contract.Deadline(8.0)
        first = cache.verify(self.base("/good.m3u8"), deadline)
        second = cache.verify(self.base("/good.m3u8"), deadline)
        self.assertIs(first, second)  # same cached object
        stale = ProbeCache(ttl_s=0.01)
        stale.verify(self.base("/good.m3u8"), deadline)
        time.sleep(0.02)
        self.assertIsNone(stale.get(self.base("/good.m3u8")))

    # --- probe-fix: variant playlists are GET-followed, not HEADed ------

    def test_variant_playlist_followed_by_get(self):
        # Master -> variant (GET) -> seg0.ts (HEAD 404 -> ranged GET).
        result = probe_mod.verify_playable_url(
            self.base("/master.m3u8"), contract.Deadline(8.0))
        self.assertTrue(result.ok, result.detail)
        self.assertEqual(result.detail, "playlist+segment-ok")

    def test_variant_404_is_typed_failure(self):
        result = probe_mod.verify_playable_url(
            self.base("/master404.m3u8"), contract.Deadline(8.0))
        self.assertFalse(result.ok)
        self.assertIn("variant-http-404", result.detail)

    def test_variant_nesting_beyond_two_is_failure(self):
        # deep1 -> deep2 -> deep3 would need 3 follows; cap is 2.
        result = probe_mod.verify_playable_url(
            self.base("/deep1.m3u8"), contract.Deadline(8.0))
        self.assertFalse(result.ok)
        self.assertIn("variant-too-deep", result.detail)

    def test_referer_rules(self):
        # Only cctvsec gets the its.go.kr Referer (mirrors /proxy).
        self.assertEqual(
            probe_mod._referer_for("http://cctvsec.ktict.co.kr:8081/a/b.m3u8"),
            "https://its.go.kr/")
        self.assertIsNone(
            probe_mod._referer_for("https://gitsview.gg.go.kr/a/b.m3u8"))
        self.assertIsNone(
            probe_mod._referer_for("https://example.com/a/b.m3u8"))
        headers = probe_mod._probe_headers("http://cctvsec.ktict.co.kr:8081/a.m3u8")
        self.assertEqual(headers["Referer"], "https://its.go.kr/")
        self.assertIn("User-Agent", headers)

    def test_probe_uses_shared_session_for_all_hops(self):
        session = RecordingSession()
        MockHandler.calls.clear()
        result = probe_mod.verify_playable_url(
            self.base("/master.m3u8"), contract.Deadline(8.0), session=session)
        self.assertTrue(result.ok, result.detail)
        expected = [
            ("GET", self.base("/master.m3u8")),
            ("GET", self.base("/variant.m3u8?x=1")),
            ("HEAD", self.base("/seg0.ts")),
            ("GET", self.base("/seg0.ts")),
        ]
        self.assertEqual(session.calls, expected)
        # The mock server saw exactly the session's calls: no hop went
        # through bare requests.* on a separate connection.
        server_calls = [(m, self.base(p)) for (m, p, _r) in MockHandler.calls]
        self.assertEqual(server_calls, expected)
        # No Referer is sent to non-cctvsec hosts.
        self.assertTrue(all(r is None for (_m, _p, r) in MockHandler.calls))


# ---------------------------------------------------------------------------
# Catalog tests (synthetic mini catalog)
# ---------------------------------------------------------------------------

class CatalogTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = os.environ.get("CCTV_ROOT_DIR", "/tmp/cctv_test_app")
        cls.catalog = catalog_mod.Catalog(os.path.join(root, "cctv_data.json"))

    def test_available_and_count(self):
        self.assertTrue(self.catalog.available)
        self.assertEqual(self.catalog.row_count, len(MINI_CATALOG))

    def test_lookup_by_id(self):
        row = self.catalog.lookup("E07001")
        self.assertIsNotNone(row)
        self.assertEqual(row["source"], "UTIC")

    def test_alias_resolution(self):
        # cctv_runtime.KNOWN_CAMERA_ID_ALIASES: L933066 -> L933067
        row = self.catalog.lookup("L933066")
        self.assertIsNotNone(row)
        self.assertEqual(row["id"], "L933067")
        self.assertEqual(self.catalog.canonical_id("L933066"), "L933067")

    def test_unknown_id(self):
        self.assertIsNone(self.catalog.lookup("DOES_NOT_EXIST"))

    def test_provider_hints_z3(self):
        hints = self.catalog.provider_hints(self.catalog.lookup("E07001"))
        self.assertEqual(hints["source"], "UTIC")
        self.assertEqual(hints["kind"], "Z3")
        self.assertEqual(hints["cctvip"], "12345")
        self.assertEqual(hints["cctvid"], "E07001")

    def test_provider_hints_direct(self):
        hints = self.catalog.provider_hints(self.catalog.lookup("SPATIC_1"))
        self.assertEqual(hints["source"], "SPATIC")
        self.assertEqual(hints["direct_url"], "https://spatic.example.com/live.m3u8")

    def test_provider_hints_cctv_ip_param(self):
        # The UTIC getGyeonggiCctvUrl API spells the same value cctvIp.
        row = {"id": "X1", "source": "KBS",
               "url": "https://www.utic.go.kr/map/getGyeonggiCctvUrl.do?cctvIp=777",
               "directUrl": ""}
        hints = self.catalog.provider_hints(row)
        self.assertEqual(hints["cctvip"], "777")

    def test_provider_hints_kbs_row_without_cctvip(self):
        # Fix 4 input: a KBS row whose URL carries no cctvip. Its
        # original_id is the cctvIp; provider_hints stores it as cctvid.
        hints = self.catalog.provider_hints(self.catalog.lookup("KBS_9954"))
        self.assertEqual(hints["source"], "KBS")
        self.assertEqual(hints["cctvip"], "")
        self.assertEqual(hints["cctvid"], "9954")

    def test_provider_hints_utic_direct_row_has_no_kind(self):
        # Fix 5 input: direct HLS URL, kind empty.
        hints = self.catalog.provider_hints(self.catalog.lookup("L180020"))
        self.assertEqual(hints["source"], "UTIC")
        self.assertEqual(hints["kind"], "")
        self.assertEqual(hints["direct_url"],
                         "https://211.57.45.101/media/L180020/chunklist.m3u8")

    def test_missing_file_is_unavailable_not_fatal(self):
        root = os.environ.get("CCTV_ROOT_DIR", "/tmp/cctv_test_app")
        missing = catalog_mod.Catalog(os.path.join(root, "no-such-catalog.json"))
        self.assertFalse(missing.available)
        self.assertEqual(missing.row_count, 0)
        self.assertIsNone(missing.lookup("E07001"))


# ---------------------------------------------------------------------------
# Patched-app tests (Flask test client, mocked upstreams)
# ---------------------------------------------------------------------------

class ResolveAppTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._orig_verified = server_app.verified_request
        cls._orig_requests_get = requests.get
        cls._orig_probe_cache = server_app._PROBE_CACHE
        server_app.verified_request = fake_verified_request
        requests.get = fake_requests_get
        server_app._PROBE_CACHE = FakeProbeCache()
        # Fresh Z3 map: one entry, fetched just now.
        now = datetime.now(timezone.utc).replace(tzinfo=None)
        server_app._z3_cache["data"] = {"12345": "http://cctvsec.ktict.co.kr:8081/app/12345"}
        server_app._z3_cache["data_fetched"] = now
        server_app._z3_cache["fetched"] = now
        server_app._z3_cache["source"] = "test"
        server_app._z3_cache["local_mtime"] = None
        cls.client = server_app.app.test_client()

    @classmethod
    def tearDownClass(cls):
        server_app.verified_request = cls._orig_verified
        requests.get = cls._orig_requests_get
        server_app._PROBE_CACHE = cls._orig_probe_cache

    def test_missing_cctv_param_is_400(self):
        resp = self.client.get("/resolve")
        self.assertEqual(resp.status_code, 400)

    def test_healthz_ok_with_fresh_cache(self):
        resp = self.client.get("/healthz")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["z3_cache_entries"], 1)
        self.assertEqual(body["resolvers"]["z3"], "ok")
        self.assertTrue(body["catalog_available"])
        self.assertEqual(body["catalog_rows"], len(MINI_CATALOG))

    def test_healthz_down_when_cache_empty(self):
        saved = dict(server_app._z3_cache)
        try:
            server_app._z3_cache["data"] = {}
            server_app._z3_cache["data_fetched"] = None
            server_app._z3_cache["fetched"] = None
            resp = self.client.get("/healthz")
            body = resp.get_json()
            self.assertFalse(body["ok"])
            self.assertEqual(body["resolvers"]["z3"], "down")
        finally:
            server_app._z3_cache.update(saved)

    def test_resolve_z3_ok(self):
        resp = self.client.get("/resolve?cctv=E07001")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["status"], "ok", body)
        self.assertEqual(body["resolver"], "z3")
        self.assertEqual(body["url_kind"], "hls")
        # Plain-http cctvsec URL is proxy-wrapped (client normalization).
        self.assertTrue(body["playable_url"].startswith(
            "https://158.179.194.163.sslip.io/proxy?url="), body["playable_url"])
        self.assertEqual(body["expires_in_s"], 110)
        self.assertIsNotNone(body.get("cache_age_min"))
        self.assertIsNotNone(body.get("verified_at"))

    def test_resolve_z3_missing_appurl_fresh_cache_is_no_url(self):
        # Uncatalogued id: hints come from the client query string only.
        resp = self.client.get("/resolve?cctv=ZZZ999&kind=Z3&cctvip=99999")
        body = resp.get_json()
        self.assertEqual(body["status"], "failed", body)
        self.assertEqual(body["reason"], "no_url")

    def test_resolve_z3_missing_appurl_stale_cache_is_token_stale(self):
        saved = dict(server_app._z3_cache)
        try:
            old = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=2)
            server_app._z3_cache["data_fetched"] = old
            server_app._z3_cache["fetched"] = old
            resp = self.client.get("/resolve?cctv=ZZZ999&kind=Z3&cctvip=99999")
            body = resp.get_json()
            self.assertEqual(body["reason"], "token_stale", body)
            self.assertTrue(body["retryable"])
            self.assertEqual(body["retry_after_s"], 60)
        finally:
            server_app._z3_cache.update(saved)

    def test_resolve_gits_ok(self):
        resp = self.client.get("/resolve?cctv=GITS_105")
        body = resp.get_json()
        self.assertEqual(body["status"], "ok", body)
        self.assertEqual(body["resolver"], "gits")
        self.assertEqual(body["playable_url"], "https://gits.example.com/live.m3u8")

    def test_resolve_utic_jsp_ok(self):
        resp = self.client.get("/resolve?cctv=L933067")
        body = resp.get_json()
        self.assertEqual(body["status"], "ok", body)
        self.assertEqual(body["resolver"], "utic")
        self.assertEqual(body["playable_url"], "https://utic.example.com/stream.m3u8")

    def test_resolve_kb_ok(self):
        resp = self.client.get("/resolve?cctv=KB_777")
        body = resp.get_json()
        self.assertEqual(body["status"], "ok", body)
        self.assertEqual(body["resolver"], "kbs")
        self.assertIn("kbscctv-cache.loomex.net", body["playable_url"])
        self.assertIn("wowzatokenstarttime=", body["playable_url"])

    def test_resolve_jeju_ok(self):
        resp = self.client.get("/resolve?cctv=JEJU_C75")
        body = resp.get_json()
        self.assertEqual(body["status"], "ok", body)
        self.assertEqual(body["resolver"], "jeju")
        self.assertEqual(body["playable_url"], "https://jeju.example.com/live.m3u8")

    def test_resolve_daejeon_ok(self):
        resp = self.client.get("/resolve?cctv=DAEJEON_CCTV08")
        body = resp.get_json()
        self.assertEqual(body["status"], "ok", body)
        self.assertEqual(body["resolver"], "daejeon")
        self.assertEqual(body["url_kind"], "mp4")
        self.assertIn("tportal.daejeon.go.kr", body["playable_url"])

    def test_resolve_direct_ok(self):
        resp = self.client.get("/resolve?cctv=SPATIC_1")
        body = resp.get_json()
        self.assertEqual(body["status"], "ok", body)
        self.assertEqual(body["resolver"], "direct")
        self.assertEqual(body["playable_url"], "https://spatic.example.com/live.m3u8")

    def test_resolve_alias_to_canonical(self):
        resp = self.client.get("/resolve?cctv=L933066")
        body = resp.get_json()
        self.assertEqual(body["canonical_id"], "L933067")
        self.assertEqual(body["status"], "ok", body)

    def test_resolve_no_url(self):
        resp = self.client.get("/resolve?cctv=NOURL_1")
        body = resp.get_json()
        self.assertEqual(body["status"], "failed")
        self.assertEqual(body["reason"], "no_url")
        self.assertFalse(body["retryable"])

    def test_resolve_unknown_id_no_url(self):
        resp = self.client.get("/resolve?cctv=DOES_NOT_EXIST")
        body = resp.get_json()
        self.assertEqual(body["status"], "failed")
        self.assertEqual(body["reason"], "no_url")

    def test_resolve_upstream_down_when_probe_fails(self):
        saved_cache = server_app._PROBE_CACHE

        class FailingProbe:
            def verify(self, url, deadline, session=None):
                return ProbeResult(False, "hls", "playlist-http-404")

        try:
            server_app._PROBE_CACHE = FailingProbe()
            resp = self.client.get("/resolve?cctv=GITS_105")
            body = resp.get_json()
            self.assertEqual(body["status"], "failed", body)
            self.assertEqual(body["reason"], "upstream_down")
            self.assertTrue(body["retryable"])
        finally:
            server_app._PROBE_CACHE = saved_cache

    # --- probe-fix: raw probe URL, shared session, dispatch fixes --------

    def test_resolve_z3_probes_raw_url_not_proxy_wrapped(self):
        # Fix 1: the probe sees the raw cctvsec URL; only the payload's
        # playable_url is proxy-wrapped for the browser.
        server_app._PROBE_CACHE.calls.clear()
        resp = self.client.get("/resolve?cctv=E07001")
        body = resp.get_json()
        self.assertEqual(body["status"], "ok", body)
        self.assertEqual(body["resolver"], "z3")
        self.assertTrue(body["playable_url"].startswith(
            "https://158.179.194.163.sslip.io/proxy?url="), body["playable_url"])
        self.assertEqual(len(server_app._PROBE_CACHE.calls), 1)
        probed_url, _session = server_app._PROBE_CACHE.calls[0]
        self.assertEqual(probed_url,
                         "http://cctvsec.ktict.co.kr:8081/sess/abc/playlist.m3u8")
        self.assertNotIn("sslip.io", probed_url)

    def test_resolve_shares_one_session_between_resolver_and_probe(self):
        # Fix 1: the !hls fetch and the probe use the SAME session object.
        VERIFIED_CALLS.clear()
        server_app._PROBE_CACHE.calls.clear()
        resp = self.client.get("/resolve?cctv=E07001")
        self.assertEqual(resp.get_json()["status"], "ok")
        hls_calls = [c for c in VERIFIED_CALLS if c[1].endswith("!hls")]
        self.assertEqual(len(hls_calls), 1)
        fetch_session = hls_calls[0][2]
        self.assertIsNotNone(fetch_session)
        self.assertIsInstance(fetch_session, requests.Session)
        self.assertEqual(len(server_app._PROBE_CACHE.calls), 1)
        probe_session = server_app._PROBE_CACHE.calls[0][1]
        self.assertIs(probe_session, fetch_session)

    def test_resolve_kb_fallback_uses_original_id_as_cctvip(self):
        # Fix 4: KBS_9954 has no cctvip; its original_id (9954) is used
        # to fetch a fresh token instead of probing the expired catalog URL.
        resp = self.client.get("/resolve?cctv=KBS_9954")
        body = resp.get_json()
        self.assertEqual(body["status"], "ok", body)
        self.assertEqual(body["resolver"], "kbs")
        self.assertIn("9954_low.stream", body["playable_url"])
        self.assertIn("wowzatokenstarttime=", body["playable_url"])

    def test_resolve_utic_direct_row_goes_direct_not_jsp(self):
        # Fix 5: kind-less UTIC row with a direct .m3u8 URL.
        VERIFIED_CALLS.clear()
        resp = self.client.get("/resolve?cctv=L180020")
        body = resp.get_json()
        self.assertEqual(body["status"], "ok", body)
        self.assertEqual(body["resolver"], "direct")
        self.assertEqual(
            body["playable_url"],
            "https://211.57.45.101/media/L180020/chunklist.m3u8")
        jsp_calls = [c for c in VERIFIED_CALLS
                     if "openDataCctvStream.jsp" in c[1]]
        self.assertEqual(jsp_calls, [])

    def test_resolve_jsp_timeout_is_10s_not_5s(self):
        # Fix 3: the JSP read timeout matches the legacy /utic route (10s).
        VERIFIED_CALLS.clear()
        resp = self.client.get("/resolve?cctv=L933067")
        self.assertEqual(resp.get_json()["status"], "ok")
        jsp_calls = [c for c in VERIFIED_CALLS
                     if "openDataCctvStream.jsp" in c[1]]
        self.assertEqual(len(jsp_calls), 1)
        timeout = jsp_calls[0][3]
        self.assertEqual(timeout[0], 2.0)
        self.assertGreater(timeout[1], 5.0)  # old value was 5.0
        self.assertLessEqual(timeout[1], 8.0)  # 8s resolve deadline

    def test_probe_failure_logs_detail(self):
        # Fix 6: a failed probe logs its detail so a session 403 can be
        # told apart from a dead upstream in Fly logs.
        saved_cache = server_app._PROBE_CACHE

        class FailingProbe:
            def verify(self, url, deadline, session=None):
                return ProbeResult(False, "hls", "variant-http-403")

        try:
            server_app._PROBE_CACHE = FailingProbe()
            with self.assertLogs(server_app.logger, level="WARNING") as logs:
                resp = self.client.get("/resolve?cctv=GITS_105")
            self.assertEqual(resp.get_json()["reason"], "upstream_down")
            self.assertTrue(
                any("variant-http-403" in line for line in logs.output),
                logs.output)
        finally:
            server_app._PROBE_CACHE = saved_cache

    def test_legacy_utic_agrees_with_resolve(self):
        resp = self.client.get("/utic?kind=Z3&cctvid=E07001&cctvip=12345")
        self.assertEqual(resp.status_code, 302)
        location = resp.headers["Location"]
        self.assertTrue(location.startswith("/proxy?url="), location)
        target = unquote(parse_qs(urlparse(location).query)["url"][0])
        self.assertEqual(target, "http://cctvsec.ktict.co.kr:8081/sess/abc/playlist.m3u8")

    def test_legacy_gits_kb_jeju_daejeon_agree(self):
        resp = self.client.get("/gits?cctvip=105")
        self.assertEqual(resp.status_code, 302)
        self.assertIn("gits.example.com", unquote(resp.headers["Location"]))
        # Legacy /kb reaches the kbsapi manifest through fetch_upstream,
        # whose SSRF guard resolves the hostname via DNS. The fake
        # kbsapi.loomex.net host does not resolve in this sandbox, so stub
        # fetch_upstream for this test only (the /resolve path uses a
        # bounded direct fetch instead and needs no stub).
        orig_fetch_upstream = server_app.fetch_upstream

        def fake_fetch_upstream(url, headers, attempts=3, max_redirects=5):
            if "kbsapi.loomex.net" in url:
                return FakeResponse(200, _wowza_token_manifest(), url=url)
            return orig_fetch_upstream(url, headers, attempts, max_redirects)

        server_app.fetch_upstream = fake_fetch_upstream
        try:
            resp = self.client.get("/kb?cctvip=777")
        finally:
            server_app.fetch_upstream = orig_fetch_upstream
        self.assertEqual(resp.status_code, 302)
        self.assertIn("kbscctv-cache.loomex.net", unquote(resp.headers["Location"]))
        resp = self.client.get("/jeju?id=JEJU_C75")
        self.assertEqual(resp.status_code, 302)
        self.assertEqual(resp.headers["Location"], "https://jeju.example.com/live.m3u8")
        resp = self.client.get("/daejeon?id=DAEJEON_CCTV08")
        self.assertEqual(resp.status_code, 302)
        self.assertIn("tportal.daejeon.go.kr", resp.headers["Location"])

    def test_resolve_rate_limit(self):
        saved = server_app.RATE_LIMIT_MAX_REQUESTS
        try:
            server_app.RATE_LIMIT_MAX_REQUESTS = 3
            server_app.rate_limit_buckets.clear()
            statuses = [self.client.get("/resolve?cctv=SPATIC_1").status_code
                        for _ in range(5)]
            self.assertEqual(statuses[:3], [200, 200, 200])
            self.assertIn(429, statuses[3:])
        finally:
            server_app.RATE_LIMIT_MAX_REQUESTS = saved
            server_app.rate_limit_buckets.clear()


if __name__ == "__main__":
    unittest.main(verbosity=2)
