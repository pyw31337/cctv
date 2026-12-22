import importlib.util
import threading
import unittest
import urllib.error
import urllib.parse as up
import urllib.request as ur
from http.server import ThreadingHTTPServer
from pathlib import Path

spec = importlib.util.spec_from_file_location("jeju_relay", Path(__file__).parent / "ops" / "jeju_relay" / "relay.py")
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)

SID = "30263538-28af-b3e3-4659-99bc12132b4c"
BASE = "https://media5.jejuits.go.kr:7001/live/abc/playlist.m3u8?tk=SECRET"


class PureTests(unittest.TestCase):
    def test_allowlist(self):
        ok = relay.is_allowed_url
        self.assertTrue(ok("https://media5.jejuits.go.kr:7001/a.ts"))
        self.assertTrue(ok("https://www.jejuits.go.kr/x"))
        self.assertFalse(ok("http://media5.jejuits.go.kr:7001/a.ts"))
        self.assertFalse(ok("https://evil.example.com/a.ts"))
        self.assertFalse(ok("https://jejuits.go.kr.evil.com/a.ts"))
        self.assertFalse(ok("https://media5.jejuits.go.kr:8080/a.ts"))
        self.assertFalse(ok("file:///etc/passwd"))

    def test_b64_roundtrip(self):
        u = "https://media5.jejuits.go.kr:7001/live/a b/seg_1.ts?x=1&y=2"
        self.assertEqual(relay.b64d(relay.b64e(u)), u)

    def test_rewrite_relative_and_absolute_and_key(self):
        text = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:2.0,\nseg_1.ts?t=1\n#EXTINF:2.0,\nhttps://media5.jejuits.go.kr:7001/live/abc/seg_2.ts\n'
        out = relay.rewrite_playlist(text, BASE).splitlines()
        self.assertEqual(out[0], "#EXTM3U")
        self.assertTrue(out[3].startswith("r?u="))
        self.assertEqual(relay.b64d(out[3][4:]), "https://media5.jejuits.go.kr:7001/live/abc/seg_1.ts?t=1")
        self.assertEqual(relay.b64d(out[5][4:]), "https://media5.jejuits.go.kr:7001/live/abc/seg_2.ts")
        key = out[1].split('URI="')[1].rstrip('"')
        self.assertEqual(relay.b64d(key[4:]), "https://media5.jejuits.go.kr:7001/live/abc/key.bin")

    def test_playlist_detection(self):
        self.assertTrue(relay.looks_like_playlist("https://h/x.m3u8", "", b""))
        self.assertTrue(relay.looks_like_playlist("https://h/x", "", b"#EXTM3U\n"))
        self.assertFalse(relay.looks_like_playlist("https://h/x.ts", "video/mp2t", b"\x47"))


class HandlerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.calls = []
        playlist = b"#EXTM3U\n#EXTINF:2,\nseg_1.ts\n"

        class FakeSession:
            def token_url(self_inner, sid):
                cls.calls.append(("token", sid))
                return BASE

            def camera_list(self_inner):
                return {"W191": ("테스트교차로", SID)}

        def fake_fetch(url):
            cls.calls.append(("fetch", url))
            if url.endswith(".ts") or ".ts?" in url:
                return 200, "video/mp2t", b"\x47" * 188
            return 200, "application/vnd.apple.mpegurl", playlist

        cls._old = (relay.SESSION, relay.fetch)
        relay.SESSION, relay.fetch = FakeSession(), fake_fetch
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), relay.Handler)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        relay.SESSION, relay.fetch = cls._old

    def get(self, path):
        try:
            with ur.urlopen("http://127.0.0.1:%d%s" % (self.port, path), timeout=5) as r:
                return r.status, r.headers, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e.read()

    def test_health(self):
        self.assertEqual(self.get("/health")[0], 200)

    def test_playlist_flow_then_segment(self):
        status, headers, body = self.get("/pl?sid=" + SID)
        self.assertEqual(status, 200)
        self.assertIn("mpegurl", headers["Content-Type"])
        line = [l for l in body.decode().splitlines() if l.startswith("r?u=")][0]
        status, headers, seg = self.get("/" + line)
        self.assertEqual((status, len(seg)), (200, 188))

    def test_short_id_resolved_from_live_list(self):
        self.calls.clear()
        status, headers, body = self.get("/pl?id=W191")
        self.assertEqual(status, 200)
        self.assertIn(("token", SID), self.calls)

    def test_live_list_wins_over_stale_sid(self):
        self.calls.clear()
        stale = "00000000-0000-0000-0000-000000000000"
        self.get("/pl?id=W191&sid=" + stale)
        self.assertIn(("token", SID), self.calls)
        self.assertNotIn(("token", stale), self.calls)

    def test_unknown_short_id_without_sid_is_404(self):
        self.assertEqual(self.get("/pl?id=W999")[0], 404)

    def test_list_endpoint_hides_stream_ids(self):
        status, headers, body = self.get("/list")
        self.assertEqual(status, 200)
        self.assertIn("W191", body.decode())
        self.assertNotIn(SID, body.decode())

    def test_parse_camera_list(self):
        html = "<a onclick=\"jidoJS.CctvOpenPop('C50', '탐라천문대사거리', '%s')\">x</a><a onclick=\"jidoJS.CctvOpenPop('C51', 'bad', 'not-a-uuid')\">" % SID
        self.assertEqual(relay.parse_camera_list(html), {"C50": ("탐라천문대사거리", SID)})

    def test_bad_sid_rejected(self):
        self.assertEqual(self.get("/pl?sid=../../etc")[0], 400)

    def test_disallowed_host_rejected(self):
        self.assertEqual(self.get("/r?u=" + relay.b64e("https://example.com/x.ts"))[0], 403)
        self.assertNotIn(("fetch", "https://example.com/x.ts"), self.calls)


if __name__ == "__main__":
    unittest.main()


class ServerPatchSyncTests(unittest.TestCase):
    """The Oracle patch embeds the same relay code that lives in server/app.py."""

    def test_patch_snippet_is_in_app(self):
        import ast
        patch = (Path(__file__).parent / "ops" / "patch_jeju_relay.py").read_text(encoding="utf-8")
        tree = ast.parse(patch)
        snippet = next(n.value.value for n in tree.body
                       if isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") == "SNIPPET")
        app = (Path(__file__).parent / "server" / "app.py").read_text(encoding="utf-8")
        self.assertIn(snippet, app)
        self.assertIn("return flask.redirect('/jeju-relay/pl?' + urlencode(relay_query))", app)

    def test_relay_inert_without_env(self):
        app = (Path(__file__).parent / "server" / "app.py").read_text(encoding="utf-8")
        self.assertIn("JEJU_RELAY_URL = (os.environ.get('JEJU_RELAY_URL') or '').rstrip('/')", app)
        self.assertIn("    if JEJU_RELAY_URL:\n        relay_query = {}", app)
