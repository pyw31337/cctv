import unittest
from pathlib import Path

from scripts.canary_probe import ORACLE_BASE, WORKER_BASE, alternate_probe_candidate, resolve_probe_url


class OracleWorkerFallbackTests(unittest.TestCase):
    def test_oracle_gits_falls_back_to_worker(self):
        cam = {"id": "GITS_6740", "original_id": "6740", "source": "GITS", "url": "https://example.invalid/gits?cctvid=6740"}
        alternate = alternate_probe_candidate(cam, {})
        self.assertIsNotNone(alternate)
        candidate, resolver = alternate
        self.assertEqual(resolver, "worker_gits")
        self.assertEqual(candidate["_probe_url_override"], f"{WORKER_BASE}/gits?id=6740")
        url, resolved, _meta = resolve_probe_url(candidate, {})
        self.assertEqual((url, resolved), (candidate["_probe_url_override"], "worker_gits"))

    def test_worker_z3_cache_falls_back_to_oracle(self):
        cam = {"id": "E1", "source": "UTIC", "url": "https://example.invalid/openDataCctvStream.jsp?kind=Z3&cctvid=E1&cctvip=123"}
        cache = {"fetched": "2999-01-01T00:00:00Z", "data": {"123": "https://example.invalid/stream.m3u8"}}
        alternate = alternate_probe_candidate(cam, cache)
        self.assertIsNotNone(alternate)
        candidate, resolver = alternate
        self.assertEqual(resolver, "oracle_z3")
        self.assertTrue(candidate["_probe_url_override"].startswith(f"{ORACLE_BASE}/utic?kind=Z3"))

    def test_frontend_has_both_fallbacks(self):
        app = (Path(__file__).parent / "js" / "app.js").read_text(encoding="utf-8")
        self.assertIn("gitsWorkerTried", app)
        self.assertIn("${WORKER_PROXY_BASE}/gits?id=", app)
        # worker 대체 경로도 startGitsHls(fallbackUrl) 로 이어지고, hls.js 는 재생 시점에 ensureHls() 가 불러온다
        self.assertIn("startGitsHls(fallbackUrl);", app)
        self.assertIn("function ensureHls()", app)
        self.assertIn("hls.loadSource(streamUrl)", app)
        self.assertIn("${PUBLIC_PROXY_BASE}/utic?${uticSearch}", app)


if __name__ == "__main__":
    unittest.main()
