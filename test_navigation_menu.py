import unittest
import re
from pathlib import Path


ROOT = Path(__file__).resolve().parent
HTML = (ROOT / "index.html").read_text(encoding="utf-8")
APP_JS = (ROOT / "js" / "app.js").read_text(encoding="utf-8")
CSS = (ROOT / "css" / "style.css").read_text(encoding="utf-8")


class NavigationMenuTests(unittest.TestCase):
    """하단은 검색바 + 4개 모드 탭(4분할·지도·고속도로·세계) 구조다."""

    def test_bottom_bar_has_four_mode_tabs(self):
        self.assertIn('id="mode-tabs"', HTML)
        for tab in ("video", "map", "highway", "world"):
            self.assertIn(f'data-mode-tab="{tab}"', HTML)
        self.assertEqual(len(re.findall(r'data-mode-tab="', HTML)), 4)

    def test_old_menu_drawer_is_gone(self):
        self.assertNotIn('id="app-menu-trigger"', HTML)
        self.assertNotIn('id="app-menu-backdrop"', HTML)
        self.assertNotIn("app-menu", HTML)
        self.assertNotIn(".app-menu", CSS)
        self.assertNotIn('id="segment-control"', HTML)
        self.assertNotIn('id="highway-btn"', HTML)
        self.assertNotIn('id="weather-btn"', HTML)

    def test_current_location_and_weather_exist_once(self):
        # 현재 위치: 검색창 내부 버튼 한 곳.
        self.assertEqual(HTML.count('id="search-location"'), 1)
        self.assertNotIn('id="map-control-location"', HTML)
        self.assertNotIn('id="location-btn"', HTML)
        # 날씨: 지도 우측 버튼 한 곳.
        self.assertEqual(HTML.count('id="map-control-weather"'), 1)

    def test_quality_sort_chips_live_in_the_split_view(self):
        video_view = HTML[HTML.index('id="video-view"'):HTML.index('id="map-view"')]
        for mode in ("nearest", "urban", "traffic", "stability"):
            self.assertIn(f'data-quality-sort="{mode}"', video_view)
        # 드로어가 사라졌으니 칩을 담던 옛 컨테이너도 없다.
        self.assertNotIn("quality-badge-group", HTML)

    def test_tab_clicks_reuse_existing_feature_entry_points(self):
        self.assertIn("function setupModeTabs()", APP_JS)
        self.assertIn("if (tab === 'highway')", APP_JS)
        self.assertIn("openHighwayPanel();", APP_JS)
        self.assertIn("openWorldTourFromMenu();", APP_JS)
        self.assertIn("function setActiveModeTab(tab)", APP_JS)
        self.assertIn("syncModeTabToView();", APP_JS)

    def test_active_tab_is_marked_by_background(self):
        self.assertIn(".mode-tab.is-active { background: var(--accent)", CSS)

    def test_bottom_bar_reserves_space_for_video_grid(self):
        self.assertIn("--bottom-bar-space", CSS)
        self.assertIn("padding: 4px 4px var(--bottom-bar-space)", CSS)

    def test_icon_and_manifest_urls_have_a_release_cache_key(self):
        manifest = (ROOT / "site.webmanifest").read_text(encoding="utf-8")
        icon_version = re.search(r'favicon-16x16\.png\?v=([^"\']+)', HTML)
        self.assertIsNotNone(icon_version)
        version = icon_version.group(1)
        self.assertIn(f"favicon-32x32.png?v={version}", HTML)
        self.assertIn(f"site.webmanifest?v={version}", HTML)
        self.assertIn(f"android-chrome-192x192.png?v={version}", manifest)


if __name__ == "__main__":
    unittest.main()
