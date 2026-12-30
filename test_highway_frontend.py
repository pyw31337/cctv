"""Exercise the highway traffic matching code in js/app.js with Node.

The highway section is self-contained, so it is evaluated with small stubs
instead of a browser. Skipped when Node is not installed.
"""

import json
import shutil
import subprocess
import unittest
from pathlib import Path

APP_JS = (Path(__file__).resolve().parent / "js" / "app.js").read_text(encoding="utf-8")
MARKER = "// 10. Highway traffic"

SNAPSHOT = {
    "ok": True,
    "observed_at": "2026-07-21T15:30:00+09:00",
    "stale": False,
    "routes": [
        {"routeName": "경부선", "grade": 2, "avgSpeed": 62, "observed_at": "2026-07-21T15:30:00+09:00"},
        {"routeName": "서해안선", "grade": 1, "avgSpeed": 97, "observed_at": "2026-07-21T15:30:00+09:00"},
    ],
    "sections": [
        {"routeName": "경부선", "conzoneName": "서울TG-양재IC", "conzoneId": "0010CZE900", "grade": 3, "speed": 35,
         "observed_at": "2026-07-21T15:30:00+09:00", "directionCode": "S"},
        {"routeName": "경부선", "conzoneName": "양재IC-서울TG", "conzoneId": "0010CZS900", "grade": 1, "speed": 90,
         "observed_at": "2026-07-21T15:30:00+09:00", "directionCode": "E"},
        {"routeName": "용인서울선", "conzoneName": "고등IC-서판교IC", "conzoneId": "1710CZE010", "grade": 2, "speed": 48,
         "observed_at": "2026-07-21T15:30:00+09:00", "directionCode": "E"},
    ],
}

HARNESS = r"""
const PUBLIC_PROXY_BASE = 'https://proxy.example';
const NEAREST_RESULT_LIMIT = 100;
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const state = { cctvData: [], nearestCctvs: [], center: { lat: 37.5, lng: 127 }, mode: 'video' };
const $ = () => null;
%(section)s
const snapshot = %(snapshot)s;
const SNAPSHOT_ROUTE_GB = snapshot.routes[0];
highwayTrafficState.data = snapshot;
highwayTrafficState.index = buildHighwayTrafficIndex(snapshot);
highwayTrafficState.fetchedAt = Date.now();
const badge = name => formatHighwayTrafficText(getHighwayTrafficForCctv({ name }));
console.log(JSON.stringify({
    parsed: parseHighwayCctvName('[경부선][부산]경부동탄터널(부산1)'),
    spaced: parseHighwayCctvName('[경부선] 서울TG'),
    localRoad: parseHighwayCctvName('[국도3호선] 어딘가'),
    cityRoad: parseHighwayCctvName('[금남로] 유동사거리'),
    sectionBadge: badge('[경부선] 서울TG'),
    suffixBadge: badge('[경부선]양재'),
    facilityBadge: badge('[용인서울선]고등IC서울'),
    routeBadge: badge('[경부선][부산]경부동탄터널(부산1)'),
    noData: badge('[중앙선]죽령터널'),
    nonHighway: getHighwayTrafficForCctv({ name: '서울역' }),
    html: buildHighwayTrafficBadgeHtml(getHighwayTrafficForCctv({ name: '[경부선] 서울TG' })),
    outdated2h: isHighwayTrafficOutdated(snapshot, Date.parse(snapshot.observed_at) + 2 * 3600 * 1000),
    recent30m: isHighwayTrafficOutdated(snapshot, Date.parse(snapshot.observed_at) + 30 * 60 * 1000),
    noTime: isHighwayTrafficOutdated({ sections: [] }),
    routeSplit: splitHighwayRoutePath([
        { lat: 37.5, lng: 126.8 },
        { lat: 37.51, lng: 126.81 },
        { lat: 37.52, lng: 126.82 },
        { lat: 35.0, lng: 127.0 },
        { lat: 35.01, lng: 127.01 }
    ]).map(segment => segment.length),
    routeSplitShortGap: splitHighwayRoutePath([
        { lat: 37.5, lng: 126.8 },
        { lat: 37.7, lng: 126.8 }
    ]).map(segment => segment.length),
    polylineDecoded: (() => {
        highwayPolylines = { routes: { '경부선': { lines: [[[374600, 1270400], [374200, 1270600], [373500, 1271000]]] } } };
        return getHighwayRoutePolylineLatLngs('경부선');
    })(),
    coloredSegments: (() => {
        const line = [[
            { lat: 37.46, lng: 127.04 },
            { lat: 37.42, lng: 127.06 },
            { lat: 37.10, lng: 127.10 }
        ]];
        const routeCctvs = [
            { name: '[경부선] 서울TG', lat: 37.45, lng: 127.05 }
        ];
        return buildColoredHighwayRouteSegments(line, routeCctvs, 2, 10)
            .map(seg => ({ grade: seg.grade, color: seg.color, len: seg.points.length }));
    })(),
    speedLabelsSection: (() => {
        const pts = [
            { lat: 37.46, lng: 127.04, cctv: { name: '[경부선] 서울TG' } },
            { lat: 37.465, lng: 127.045, cctv: { name: '[경부선] 양재' } }
        ];
        const lines = [[{ lat: 37.46, lng: 127.04 }, { lat: 35.24, lng: 129.09 }]];
        return selectHighwaySpeedLabels('경부선', pts, lines, SNAPSHOT_ROUTE_GB, 8)
            .map(x => ({ scope: x.scope, grade: x.grade, speed: x.speed, label: x.label }));
    })(),
    speedLabelsRouteFallback: (() => {
        const lines = [[{ lat: 37.20, lng: 126.90 }, { lat: 37.10, lng: 126.95 }, { lat: 37.00, lng: 127.00 }]];
        return selectHighwaySpeedLabels('서해안선', [], lines, { routeName: '서해안선', grade: 1, avgSpeed: 97 }, 8)
            .map(x => ({ scope: x.scope, grade: x.grade, speed: x.speed, label: x.label, lat: x.lat, lng: x.lng }));
    })()
}));
"""


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class HighwayFrontendTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        start = APP_JS.index(MARKER)
        script = HARNESS % {"section": APP_JS[start:], "snapshot": json.dumps(SNAPSHOT, ensure_ascii=False)}
        result = subprocess.run(["node", "-"], input=script, capture_output=True, text=True, timeout=30, check=True)
        cls.out = json.loads(result.stdout.strip().splitlines()[-1])

    def test_names_are_parsed_by_route_prefix(self):
        self.assertEqual(self.out["parsed"]["route"], "경부선")
        self.assertEqual(self.out["parsed"]["point"], "경부동탄터널")
        self.assertEqual(self.out["spaced"]["pointKey"], "서울")
        self.assertIsNone(self.out["localRoad"])
        self.assertIsNone(self.out["cityRoad"])

    def test_section_match_shows_worst_direction_with_time(self):
        self.assertEqual(self.out["sectionBadge"], "정체 · 35km/h (26.07.21 (화) 15:30 기준)")
        self.assertEqual(self.out["suffixBadge"], "정체 · 35km/h (26.07.21 (화) 15:30 기준)")
        self.assertEqual(self.out["facilityBadge"], "서행 · 48km/h (26.07.21 (화) 15:30 기준)")

    def test_route_level_fallback(self):
        self.assertEqual(self.out["routeBadge"], "경부선 서행 · 평균 62km/h (26.07.21 (화) 15:30 기준)")

    def test_missing_data_hides_badge(self):
        self.assertEqual(self.out["noData"], "")
        self.assertIsNone(self.out["nonHighway"])

    def test_hours_old_snapshot_is_treated_as_unavailable(self):
        self.assertTrue(self.out["outdated2h"])
        self.assertFalse(self.out["recent30m"])
        self.assertFalse(self.out["noTime"])

    def test_route_polyline_breaks_on_outlier_jump(self):
        # 244km 튄 점이 있어도 직선으로 잇지 않고 앞/뒤 두 토막으로 나눈다.
        self.assertEqual(self.out["routeSplit"], [3, 2])
        self.assertEqual(self.out["routeSplitShortGap"], [2])

    def test_badge_html_has_no_direction_label(self):
        self.assertIn("tone-jam", self.out["html"])
        self.assertNotIn("상행", self.out["html"])
        self.assertNotIn("하행", self.out["html"])

    def test_osm_polyline_latlng_decoding(self):
        lines = self.out["polylineDecoded"]
        self.assertEqual(len(lines), 1)
        self.assertEqual(len(lines[0]), 3)
        self.assertAlmostEqual(lines[0][0]["lat"], 37.46, places=4)
        self.assertAlmostEqual(lines[0][0]["lng"], 127.04, places=4)

    def test_colored_route_segments_apply_section_and_fallback_colors(self):
        segs = self.out["coloredSegments"]
        self.assertEqual(len(segs), 2)
        self.assertEqual(segs[0]["grade"], 3)
        self.assertEqual(segs[0]["color"], "#ef4444")
        self.assertEqual(segs[1]["grade"], 2)
        self.assertEqual(segs[1]["color"], "#f59e0b")

    def test_speed_labels_prioritize_section_and_fallback_to_route_midpoint(self):
        sec = self.out["speedLabelsSection"]
        self.assertEqual(len(sec), 1)
        self.assertEqual(sec[0]["scope"], "section")
        self.assertEqual(sec[0]["grade"], 3)
        self.assertEqual(sec[0]["speed"], 35)

        fb = self.out["speedLabelsRouteFallback"]
        self.assertEqual(len(fb), 1)
        self.assertEqual(fb[0]["scope"], "route")
        self.assertEqual(fb[0]["speed"], 97)
        self.assertEqual(fb[0]["label"], "서해안선")
        self.assertAlmostEqual(fb[0]["lat"], 37.10, places=4)


class HighwayCardNavigationTests(unittest.TestCase):
    """고속도로 카드의 3가지 동선(노선→지도 속도뷰, 영상→4분할, 노선명→상세)을 검증한다."""

    def setUp(self):
        root = Path(__file__).resolve().parent
        self.js = (root / "js" / "app.js").read_text(encoding="utf-8")
        self.css = (root / "css" / "style.css").read_text(encoding="utf-8")

    def test_card_name_is_explicit_detail_button(self):
        self.assertIn('<button type="button" class="highway-route-card-name" data-hw-card-action="detail"', self.js)
        self.assertIn('data-hw-card-action="video"', self.js)
        self.assertIn('data-hw-card-action="route"', self.js)

    def test_card_actions_route_to_map_video_and_detail(self):
        ui_block = self.js[self.js.index("function initHighwayTrafficUi()"):]
        self.assertIn("showHighwayRouteCctvs(routeName, actionBtn, 'video')", ui_block)
        self.assertIn("showHighwayRouteCctvs(routeName, actionBtn, 'map')", ui_block)
        self.assertIn("openHighwayRouteDetail(routeName)", ui_block)

    def test_video_action_forces_four_split_mode(self):
        sel_block = self.js[self.js.index("function applyHighwayCctvSelection("):self.js.index("async function showHighwayRouteCctvs(")]
        self.assertIn("applySplitMode('4')", sel_block)

    def test_map_route_url_state_and_speed_pill_styles(self):
        self.assertIn("state.highwayInitialMapRoute", self.js)
        self.assertIn("if (state.mode === 'map' && state.highwayRouteActive && state.highwayRouteName)", self.js)
        self.assertIn(".highway-map-speed-pill", self.css)
        self.assertIn(".highway-route-map-legend", self.css)


class HighwayTokenNoticeTests(unittest.TestCase):
    """도로공사 영상 토큰 지연 안내는 소통 설명(meta)을 덮지 않는 별도 배너다."""

    def setUp(self):
        root = Path(__file__).resolve().parent
        self.html = (root / "index.html").read_text(encoding="utf-8")
        self.js = (root / "js" / "app.js").read_text(encoding="utf-8")
        self.css = (root / "css" / "style.css").read_text(encoding="utf-8")

    def test_notice_is_its_own_banner_next_to_the_meta_line(self):
        self.assertIn('id="highway-token-notice"', self.html)
        self.assertIn('id="highway-token-notice-meta"', self.html)
        self.assertIn('id="highway-token-retry"', self.html)
        self.assertIn("role=\"status\"", self.html)
        self.assertIn(".highway-token-notice", self.css)

    def test_notice_does_not_replace_the_traffic_meta(self):
        self.assertNotIn("영상 선택을 일시 중단했습니다", self.js)
        self.assertIn("function renderHighwayTokenNotice()", self.js)
        self.assertIn("한국도로공사 실시간 소통", self.js)

    def test_notice_retries_and_clears_itself(self):
        self.assertIn("const HIGHWAY_TOKEN_RETRY_MS = 60000;", self.js)
        self.assertIn("function refreshHighwayTokenCache()", self.js)
        self.assertIn("clearHighwayTokenRetry()", self.js)
        self.assertIn("setTimeout", self.js)




class HighwayP0UxAuditTests(unittest.TestCase):
    """P0 사용성 점검(F1: 노선 상세 뒤로가기·스크롤 복원, F2: 지도 속도 배지 픽셀 겹침 방지) 검증."""

    def setUp(self):
        root = Path(__file__).resolve().parent
        self.js = (root / "js" / "app.js").read_text(encoding="utf-8")

    def test_f1_detail_pushes_history_and_restores_list_scroll(self):
        self.assertIn("function pushHighwayDetailHistory(routeName)", self.js)
        detail_fn = self.js[
            self.js.index("function openHighwayRouteDetail("):self.js.index("function enterHighwayPage(")
        ]
        self.assertIn("pushHighwayDetailHistory(routeName)", detail_fn)
        self.assertIn("state.highwayListScrollTop", detail_fn)
        self.assertIn("pageEl.scrollTop = savedScroll", detail_fn)

    def test_f2_speed_label_pixel_collision_and_zoom_limits(self):
        # Extract pure layout helpers and execute in Node to verify collision avoidance
        start = self.js.index("function getHighwaySpeedLabelLimit(")
        end = self.js.index("function refreshHighwayRouteSpeedLabels(")
        snippet = self.js[start:end]
        script = snippet + """
const cands = [
  { lat: 36.45, lng: 127.43, grade: 3, speed: 28, label: '신탄진', scope: 'section' },
  { lat: 36.44, lng: 127.44, grade: 2, speed: 52, label: '금강', scope: 'section' },
  { lat: 36.44, lng: 127.44, grade: 1, speed: 88, label: '옥천', scope: 'section' },
  { lat: 36.44, lng: 127.44, grade: 1, speed: 92, label: '영동', scope: 'section' },
  { lat: 37.45, lng: 127.05, grade: 1, speed: 95, label: '양재', scope: 'section' },
];
const proj = (c) => ({ x: c.lat > 37 ? 200 : 150, y: c.lat > 37 ? 120 : 300 });
const placed = layoutHighwaySpeedLabels(cands, proj, {
  maxLabels: 5,
  isMobile: true,
  viewport: { width: 390, height: 700 },
  avoidRects: [{ left: 0, right: 100, top: 0, bottom: 100 }]
});
// 3 candidates share (150, 300) -> max 3 slots exist, 4th overlapping one must be hidden
const sameSpot = placed.filter(p => p.screenX === 150 && p.screenY === 300);
console.log(JSON.stringify({
  totalPlaced: placed.length,
  sameSpotCount: sameSpot.length,
  sameSpotAnchors: sameSpot.map(p => p.yAnchor),
  mobileOverviewLimit: getHighwaySpeedLabelLimit(true, 11),
  mobileZoomedLimit: getHighwaySpeedLabelLimit(true, 7),
  desktopOverviewLimit: getHighwaySpeedLabelLimit(false, 11),
  desktopZoomedLimit: getHighwaySpeedLabelLimit(false, 7),
}));
"""
        result = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=15, check=True)
        out = json.loads(result.stdout.strip().splitlines()[-1])
        # Only 3 slots exist at identical pixel coords so the 4th overlapping lower-priority pill is dropped
        self.assertEqual(out["sameSpotCount"], 3)
        self.assertEqual(len(set(out["sameSpotAnchors"])), 3)
        self.assertEqual(out["totalPlaced"], 4)
        self.assertLessEqual(out["mobileOverviewLimit"], 5)
        self.assertGreater(out["mobileZoomedLimit"], out["mobileOverviewLimit"])
        self.assertGreater(out["desktopZoomedLimit"], out["desktopOverviewLimit"])




class HighwayP1UxAuditTests(unittest.TestCase):
    """P1 사용성 점검 11건(F3~F13) 반영 검증."""

    def setUp(self):
        root = Path(__file__).resolve().parent
        self.js = (root / "js" / "app.js").read_text(encoding="utf-8")
        self.css = (root / "css" / "style.css").read_text(encoding="utf-8")
        self.html = (root / "index.html").read_text(encoding="utf-8")

    def test_f3_hide_and_restore_search_marker_in_route_view(self):
        show_fn = self.js[self.js.index("async function showHighwayRouteOnMap("):self.js.index("const HIGHWAY_INITIALS")]
        clear_fn = self.js[self.js.index("function clearHighwayRouteView("):self.js.index("function getHighwayRoutePlayableCctvs(")]
        self.assertIn("state.searchMarker.setMap(null)", show_fn)
        self.assertIn("state.searchMarker.setMap(map)", clear_fn)

    def test_f4_f5_route_map_card_has_back_button_strip_and_jam_jump(self):
        card_fn = self.js[self.js.index("function renderHighwayRouteMapCard("):self.js.index("function renderHighwayRoutePointChips(")]
        self.assertIn("highway-route-map-card-back", card_fn)
        self.assertIn("노선 목록", card_fn)
        self.assertIn("highway-route-strip", card_fn)
        self.assertIn("정체 구간으로", card_fn)
        self.assertIn("highway-route-map-card-jam", card_fn)

    def test_f6_f7_highway_card_labels_icons_and_44px_buttons(self):
        self.assertIn("<span>4분할 영상</span>", self.js)
        self.assertIn("<span>지도로 보기</span>", self.js)
        self.assertIn("min-height: 44px;", self.css)
        self.assertIn(".highway-route-card-action.is-route", self.css)

    def test_f8_f9_f10_highway_4split_banner_mobile_2x2_and_url_route(self):
        self.assertIn("노선 목록으로", self.js)
        self.assertIn("returnToHighwayListFromVideo", self.js)
        self.assertIn("state.activeHighwayVideoRoute", self.js)
        self.assertIn("state.highwayInitialVideoRoute", self.js)
        self.assertIn("body.highway-video-active #video-filter-trigger", self.css)
        self.assertIn("grid-template-columns: repeat(2, minmax(0, 1fr));", self.css)
        self.assertIn("body.has-restore-banner .video-grid", self.css)

    def test_f11_slow_stream_10s_retry_and_swap_buttons(self):
        load_fn = self.js[self.js.index("function bindStreamLoadingIndicator("):self.js.index("function getStreamLoadingCopy(")]
        self.assertIn("연결이 늦어지고 있어요", load_fn)
        self.assertIn("다시 시도", load_fn)
        self.assertIn("다른 카메라", load_fn)
        self.assertIn("10000", load_fn)

    def test_f12_map_legend_and_visible_precip_label(self):
        self.assertIn('id="map-marker-legend"', self.html)
        self.assertIn('id="map-legend-toggle"', self.html)
        self.assertNotIn('<span class="kma-precip-toggle-label" style="display:none;">강수</span>', self.html)
        self.assertIn('<span class="kma-precip-toggle-label">강수</span>', self.html)

    def test_f13_video_layer_more_menu_2line_title_esc_and_swipe(self):
        self.assertIn('id="video-layer-more"', self.js)
        self.assertIn('id="video-layer-more-menu"', self.js)
        self.assertIn("if (e.key !== 'Escape') return;", self.js)
        self.assertIn("if (dy > 80 && dx < 60)", self.js)
        self.assertIn("-webkit-line-clamp: 2;", self.css)




class HighwayP2UxAuditTests(unittest.TestCase):
    """P2 사용성 점검 8건(F14~F21) 반영 검증."""

    def setUp(self):
        root = Path(__file__).resolve().parent
        self.js = (root / "js" / "app.js").read_text(encoding="utf-8")
        self.css = (root / "css" / "style.css").read_text(encoding="utf-8")
        self.html = (root / "index.html").read_text(encoding="utf-8")

    def test_f14_detail_hides_list_header_and_search(self):
        self.assertIn(".page-highway.is-detail .page-head", self.css)
        self.assertIn(".page-highway.is-detail .page-tools", self.css)
        self.assertIn("detail.closest('.page-highway')?.classList.add('is-detail')", self.js)
        self.assertIn("detail.closest('.page-highway')?.classList.remove('is-detail')", self.js)

    def test_f15_f16_section_order_narrow_rows_and_gray_unknown(self):
        self.assertIn("function orderHighwayRouteSections(", self.js)
        self.assertIn("const tone = HIGHWAY_GRADE_META[section.grade]?.tone || 'unknown';", self.js)
        self.assertIn(".highway-grade-pill.tone-unknown", self.css)
        self.assertIn(".highway-detail-rows {\n    max-width: 680px;", self.css)

    def test_f17_unified_cctv_counts_across_list_detail_map(self):
        self.assertIn("CCTV ${route.cctvs.length}대 (재생 ${playableCount}대)", self.js)
        self.assertIn("CCTV ${totalCctvCount}대 (재생 ${playableCctvCount}대)", self.js)

    def test_f18_sort_chips_and_stable_ordering_before_traffic(self):
        self.assertIn('id="highway-route-sort"', self.html)
        self.assertIn('data-hw-sort="major"', self.html)
        self.assertIn('data-hw-sort="congestion"', self.html)
        self.assertIn('data-hw-sort="name"', self.html)

        start = self.js.index("function sortHighwayRoutes(")
        end = self.js.index("// F15: 노선 상세 구간 소통을")
        snippet = self.js[start:end]
        script = snippet + """
const sample = [
  { routeName: '짧은선', cctvs: [1, 2], summary: { grade: 3, avgSpeed: 22 } },
  { routeName: '경부선', cctvs: [1, 2, 3, 4, 5], summary: { grade: 2, avgSpeed: 55 } },
  { routeName: '강원선', cctvs: [1, 2, 3], summary: { grade: 1, avgSpeed: 95 } },
];
console.log(JSON.stringify({
  major: sortHighwayRoutes(sample, 'major', true).map(r => r.routeName),
  congBeforeTraffic: sortHighwayRoutes(sample, 'congestion', false).map(r => r.routeName),
  congAfterTraffic: sortHighwayRoutes(sample, 'congestion', true).map(r => r.routeName),
  byName: sortHighwayRoutes(sample, 'name', true).map(r => r.routeName),
}));
"""
        result = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=15, check=True)
        out = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(out["major"], ["경부선", "강원선", "짧은선"])
        self.assertEqual(out["congBeforeTraffic"], ["경부선", "강원선", "짧은선"])
        self.assertEqual(out["congAfterTraffic"], ["짧은선", "경부선", "강원선"])
        self.assertEqual(out["byName"], ["강원선", "경부선", "짧은선"])

    def test_f19_map_route_switcher_and_kmh_units(self):
        self.assertIn("highway-route-map-switcher", self.js)
        self.assertIn("highway-route-map-select", self.js)
        self.assertIn("km/h</b>", self.js)

    def test_f20_world_page_bottom_clearance(self):
        self.assertIn(".page-world {\n    padding-bottom: calc(156px + env(safe-area-inset-bottom, 0px))", self.css)

    def test_f21_saved_empty_shortcuts_and_highway_favorites(self):
        self.assertIn('data-saved-action="highway"', self.js)
        self.assertIn('data-saved-action="world"', self.js)
        self.assertIn("function toggleHighwayRouteFavorite(", self.js)
        self.assertIn("고속도로 노선 보기", self.js)
        self.assertIn("세계 라이브 보기", self.js)




class UnifiedPageLayoutSystemTests(unittest.TestCase):
    """고속도로 메뉴 기준 고속도로·세계·저장 3페이지 가로폭·페이지 양식 통일 검증."""

    def setUp(self):
        root = Path(__file__).resolve().parent
        self.css = (root / "css" / "style.css").read_text(encoding="utf-8")
        self.html = (root / "index.html").read_text(encoding="utf-8")

    def test_shared_page_layout_tokens_exist(self):
        self.assertIn("--page-max-width: var(--lds-page-max, 1320px);", self.css)
        self.assertIn("--page-pad-x: 20px;", self.css)
        self.assertIn("--page-surface-bg:", self.css)
        self.assertIn("--page-surface-radius:", self.css)

    def test_highway_world_saved_share_same_max_width(self):
        self.assertNotIn(".saved-list { max-width: 720px;", self.css)
        self.assertIn(".highway-route-list,", self.css)
        self.assertIn(".world-list,", self.css)
        self.assertIn(".saved-list {", self.css)
        self.assertIn("max-width: var(--page-max-width);", self.css)

    def test_three_pages_use_unified_page_shell_and_eyebrow_header(self):
        for cls in ("page page-highway", "page page-world", "page page-saved"):
            self.assertIn(cls, self.html)
        self.assertIn(".page-saved .saved-section-body {", self.css)
        self.assertIn("grid-template-columns: repeat(2, minmax(0, 1fr));", self.css)


if __name__ == "__main__":
    unittest.main()
