"""LDS §33 모양·밀도 — 320px 한 줄, 원은 원으로, 안쪽 반경, 얇고 넓은 버튼."""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).parent
HTML = (ROOT / "index.html").read_text(encoding="utf-8")
CSS = (ROOT / "css/style.css").read_text(encoding="utf-8")
APP = (ROOT / "js/app.js").read_text(encoding="utf-8")


class MobileShapeDensityTest(unittest.TestCase):
    def test_no_top_header_and_no_login_or_mypage_entry(self):
        self.assertNotIn("brandbar", HTML)
        self.assertNotIn("brandbar", CSS)
        self.assertNotIn('href="me.html"', HTML)
        self.assertNotIn("lets-auth", HTML)
        self.assertNotIn("data-lets-account", HTML)
        self.assertIn("data-lets-noaccount", HTML)

    def test_search_row_stays_on_one_line(self):
        self.assertNotRegex(CSS, r"\.search-row\s*\{[^}]*flex-wrap:\s*wrap")
        self.assertNotRegex(CSS, r"\.search-row \.search-box\s*\{[^}]*flex:\s*1 1 100%")

    def test_info_mark_cannot_be_stretched(self):
        rule = re.search(r"\.info-mark \{([^}]*)\}", HTML).group(1)
        for part in ("width: 20px", "height: 20px", "min-height: 0", "aspect-ratio: 1", "border-radius: 50%"):
            self.assertIn(part, rule)

    def test_clear_button_stays_inside_search_box(self):
        for selectors, body in re.findall(r"([^{}]*)\{([^{}]*)\}", CSS):
            if re.search(r"\.search-clear\s*(,|$)", selectors.strip()) and "position" in body:
                self.assertNotIn("position: relative", body)

    def test_active_tab_radius_is_outer_minus_gap(self):
        self.assertIn("border-radius: calc(var(--lds-r-lg, 16px) - var(--lds-sp-1, 4px))", CSS)

    def test_jam_count_lives_in_highway_tooltip(self):
        self.assertNotIn("highway-traffic-meta\"", HTML)
        self.assertIn("한국도로공사 실시간 소통${observed ? ` ${observed} 기준` : ''}\\n정체 ${jamCount}구간", APP)


    def test_world_body_uses_the_shared_page_width(self):
        rule = re.search(r"\n\.wp-shell \{([^}]*)\}", CSS).group(1)
        self.assertIn("max-width: var(--page-max-width, var(--lds-page-max, 1320px))", rule)
        self.assertNotIn("#world-view .page { padding", CSS)

    def test_star_buttons_burst_stars(self):
        world = (ROOT / "js/world-tour.js").read_text(encoding="utf-8")
        for source in (APP, world):
            self.assertGreater(source.count("data-lds-heart"), 0)
            self.assertEqual(source.count("data-lds-heart"), source.count('data-lds-heart="true" data-lds-burst-shape="star"'))

if __name__ == "__main__":
    unittest.main()
