"""브라우저 재생 검증(scripts/browser_canary.mjs)의 경부선 셀렉터 가드.

2026-12 상단 메뉴 개편으로 고속도로 팝업(`#highway-btn`, `.highway-route-item`)이
사라졌는데 canary는 옛 셀렉터를 계속 눌러 30초 타임아웃으로만 끝났다. 그동안
경부선(고속도로 노선) 경로는 검증되지 않았고, 재생 실패가 드러날 자리가 없었다.
이 테스트는 canary가 지금 UI의 노선 재생 경로를 실제로 눌렀는지, 그리고 그
셀렉터가 앱 소스에 아직 존재하는지를 함께 확인한다.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CANARY = (ROOT / "scripts" / "browser_canary.mjs").read_text(encoding="utf-8")
INDEX_HTML = (ROOT / "index.html").read_text(encoding="utf-8")
APP_JS = (ROOT / "js" / "app.js").read_text(encoding="utf-8")
CANARY_GATE = (ROOT / "scripts" / "browser_canary_gate.py").read_text(encoding="utf-8")


class BrowserCanaryHighwaySelectorTests(unittest.TestCase):
    def test_canary_no_longer_uses_the_removed_highway_popup(self):
        self.assertNotIn("#highway-btn", CANARY)
        self.assertNotIn("highway-route-item", CANARY)

    def test_canary_walks_the_current_route_playback_path(self):
        # 1) 상단 메뉴의 고속도로 탭
        self.assertIn('#mode-tabs [data-mode-tab="highway"]', CANARY)
        # 2) 노선 카드
        self.assertIn(".highway-route-card[data-hw-route=", CANARY)
        # 3) 카드 안의 '영상' 액션
        self.assertIn('[data-hw-card-action="video"]', CANARY)

    def test_selectors_still_exist_in_the_app(self):
        self.assertRegex(INDEX_HTML, r'data-mode-tab="highway"')
        self.assertIn('class="highway-route-card"', APP_JS)
        self.assertIn('data-hw-route="${escapeHtml(route.routeName)}"', APP_JS)
        self.assertIn('data-hw-card-action="video"', APP_JS)

    def test_canary_waits_for_the_route_selection_to_reach_the_grid(self):
        # 노선 선택이 그리드에 반영되기 전에 지표를 읽으면 직전 '주변' 결과를
        # 경부선 결과로 보고하게 된다. 복귀 배너 + 패널 교체를 기다린다.
        self.assertIn("waitForFunction(({ before, route }) =>", CANARY)
        self.assertIn("precip-restore-banner", CANARY)


    def test_only_structural_and_unexplained_core_failures_are_enforced(self):
        # 구조적 회귀와, 외부 장애 증거가 없는 핵심 지역 실패만 CI 실패로 본다.
        # 핵심 지역이라도 네트워크/콘솔 증거로 외부 스트림·프록시 장애가 확인되면 경고.
        self.assertIn("CORE_REGION_KEYS = ['guri', 'namyangju', 'highway_gyeongbu']", CANARY)
        self.assertIn("payload.summary.hard_failed > 0 || coreUnexplained.length > 0", CANARY)
        self.assertNotIn("payload.summary.service_impact_failed > 0", CANARY)
        self.assertIn("external_cause", CANARY)
        self.assertIn("page_errors", CANARY)
        self.assertIn("CORE_REGION_KEYS", CANARY_GATE)
        self.assertIn("core-region playback failure without external outage evidence", CANARY_GATE)
        self.assertIn("external_cause", CANARY_GATE)
        self.assertIn("external service-impact warnings", CANARY_GATE)


if __name__ == "__main__":
    unittest.main()
