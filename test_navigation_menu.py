import unittest
import re
from pathlib import Path


ROOT = Path(__file__).resolve().parent
HTML = (ROOT / "index.html").read_text(encoding="utf-8")
APP_JS = (ROOT / "js" / "app.js").read_text(encoding="utf-8")
CSS = (ROOT / "css" / "style.css").read_text(encoding="utf-8")


class NavigationMenuTests(unittest.TestCase):
    """하단은 검색바 + 5개 탭(주변 영상·지도·고속도로·세계·저장) 구조다."""

    def test_bottom_bar_has_five_mode_tabs(self):
        self.assertIn('id="mode-tabs"', HTML)
        for tab in ("video", "map", "highway", "world", "saved"):
            self.assertIn(f'data-mode-tab="{tab}"', HTML)
        self.assertEqual(len(re.findall(r'data-mode-tab="', HTML)), 5)
        self.assertIn("grid-template-columns: repeat(5, minmax(0, 1fr))", CSS)

    def test_saved_tab_is_a_page_with_deep_link(self):
        self.assertIn('id="saved-view"', HTML)
        self.assertIn('id="saved-list"', HTML)
        self.assertIn("var MODE_TAB_NAMES = ['video', 'map', 'highway', 'world', 'saved'];", APP_JS)
        self.assertIn("function renderSavedPage()", APP_JS)
        self.assertIn("params.set('mode', 'saved')", APP_JS)
        self.assertIn("setupSavedPage(handleSearchResultsClick);", APP_JS)

    def test_bottom_search_hidden_where_page_has_its_own_search(self):
        self.assertIn('body[data-mode="highway"] .header-inner', CSS)
        self.assertIn('body[data-mode="saved"] .header-inner', CSS)
        self.assertIn("function syncSearchBoxToMode(mode, previousMode)", APP_JS)

    def test_sort_choice_lives_only_in_the_split_view(self):
        # 정렬은 4분할 화면 상단 칩 한 곳에서만 고른다(검색 패널의 중복 선택 상자 제거).
        show_history = APP_JS[APP_JS.index("function showSearchHistory()"):APP_JS.index("function renderWorldTourFavoriteSearchItem")]
        self.assertNotIn("renderSearchSortPanel()", show_history)

    def test_weather_layer_toggle_is_not_a_hamburger(self):
        self.assertIn('id="windy-menu-toggle" role="button" tabindex="0" aria-expanded="false"', HTML)
        self.assertIn('<span class="windy-label">날씨 레이어</span>', HTML)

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

    def test_quality_sort_chips_live_in_the_search_row(self):
        # 정렬은 4분할 화면 상단이 아니라 하단 검색줄의 필터 팝오버 안에 있다
        # — '필터 + 검색창' 한 줄로 합쳐 상단 공간을 영상에 내주는 구조.
        header = HTML[HTML.index('<header id="header"'):HTML.index('</header>')]
        video_view = HTML[HTML.index('id="video-view"'):HTML.index('id="map-view"')]
        for mode in ("nearest", "urban", "traffic", "stability"):
            self.assertIn(f'data-quality-sort="{mode}"', header)
            self.assertNotIn(f'data-quality-sort="{mode}"', video_view)
        self.assertIn('id="video-filter-trigger"', header)
        self.assertIn('class="search-row"', header)
        self.assertLess(header.index('id="video-sort-bar"'), header.index('class="search-box"'))
        self.assertNotIn('id="video-sort-bar"', video_view)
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
