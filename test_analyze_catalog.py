import unittest

import scripts.analyze_catalog as analyze_catalog


class AnalyzeCatalogTests(unittest.TestCase):
    def test_url_kind_classifies_playback_sources(self):
        self.assertEqual(analyze_catalog.url_kind("https://www.youtube.com/watch?v=abc"), "youtube")
        self.assertEqual(analyze_catalog.url_kind("https://example.com/live/stream.m3u8"), "direct_stream")
        self.assertEqual(analyze_catalog.url_kind("https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp?cctvid=E1"), "utic_proxy")
        self.assertEqual(analyze_catalog.url_kind(""), "empty")
        self.assertEqual(analyze_catalog.url_kind("not a url"), "invalid_scheme")

    def test_sido_of_reads_korean_address_prefix(self):
        self.assertEqual(analyze_catalog.sido_of("서울특별시 구로구 도림로 230"), "서울")
        self.assertEqual(analyze_catalog.sido_of("부산광역시 해운대구"), "부산")
        self.assertEqual(analyze_catalog.sido_of(""), "미상")

    def test_build_reports_every_section_and_quality(self):
        result = analyze_catalog.build()
        self.assertEqual(result["schema"], "lets_cctv_analysis_v1")
        for name in ("catalog", "playability", "canary", "quality_summary"):
            self.assertIn(name, result["sections"])
            self.assertNotIn("error", result["sections"][name])
        self.assertIsInstance(result["quality"]["issue_count"], int)
        self.assertGreater(result["sections"]["catalog"]["records"], 0)

    def test_status_file_matches_hub_schema(self):
        status = analyze_catalog.build_status(analyze_catalog.build())
        self.assertEqual(status["schema"], "lets_service_admin_status_v1")
        self.assertIn(status["overall"]["level"], ("ok", "attn"))
        self.assertTrue(status["kpis"])
        self.assertTrue(status["datasets"])
        self.assertIsInstance(status["issues"], list)


if __name__ == "__main__":
    unittest.main(verbosity=2)
