import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parent
APP_JS = (ROOT / "js" / "app.js").read_text(encoding="utf-8")


def function_body(name):
    match = re.search(rf"\nfunction {name}\([^)]*\) \{{\n(.*?)\n\}}\n", APP_JS, re.S)
    assert match, f"{name} not found in js/app.js"
    return match.group(1)


def js_function_block(name):
    """Top-level function block, for Node logic tests (keeps inner indentation)."""
    match = re.search(rf"^function {name}\(.*?^}}\n", APP_JS, re.S | re.M)
    assert match, f"{name} not found in js/app.js"
    return match.group(0)


class KnownUnavailableFailoverTests(unittest.TestCase):
    def test_neobudaegyo_retains_hard_failure_evidence(self):
        cameras = json.loads((ROOT / "cctv_data.json").read_text(encoding="utf-8"))
        camera = next(item for item in cameras if item.get("id") == "E600016")
        self.assertEqual(camera.get("status"), "manual_check")
        self.assertIn("http_404", camera.get("health_reason", ""))

    def test_hard_failures_are_filtered_before_selection(self):
        app_js = APP_JS
        self.assertIn("function isKnownUnavailableCamera", app_js)
        self.assertIn("ranked.filter(cctv => !isKnownUnavailableCamera(cctv))", app_js)

    def test_unavailable_marker_is_not_silently_swapped_for_another_camera(self):
        # 2026-12-24: 하남 스타필드 빨간 마커를 눌렀는데 옛 위치 목록(마석윗3)이
        # 열린 사고. 클릭한 카메라가 '볼 수 없음'이어도 다른 카메라로 몰래 바꾸지
        # 않고 그 카메라의 안내를 연다. 가까운 정상 카메라는 원할 때만 누르는 버튼.
        app_js = APP_JS
        self.assertNotIn("openVideoLayer(fallback)", app_js)
        self.assertIn("function createUnavailableCameraPanel(", app_js)
        self.assertIn("function findNearestPlayableCamera(", app_js)
        self.assertIn("function getCameraUnavailableReason(", app_js)
        self.assertIn("이 카메라 기준 가장 가까운 정상 카메라 보기", app_js)
        open_layer = function_body("openVideoLayer")
        self.assertNotIn("state.nearestCctvs.find", open_layer)
        self.assertNotIn("openVideoLayer(fallback)", open_layer)
        self.assertIn("const knownUnavailable = isKnownUnavailableCamera(cctv);", open_layer)
        self.assertIn("createUnavailableCameraPanel(displayCctv)", open_layer)

    def test_unavailable_panel_shows_camera_identity_and_reason(self):
        body = function_body("createUnavailableCameraPanel")
        for token in ("위치", "출처", "사유", "getCameraUnavailableReason", "formatCameraLocationLabel"):
            self.assertIn(token, body)
        reason = function_body("getCameraUnavailableReason")
        self.assertIn("점검 중", reason)
        self.assertIn("응답 없음", reason)
        self.assertIn("웹 재생 미지원", reason)

    def test_nearest_playable_camera_uses_the_clicked_cameras_coordinates(self):
        body = function_body("findNearestPlayableCamera")
        self.assertIn("getDistance(sourceLat, sourceLng, lat, lng)", body)
        self.assertNotIn("nearestCctvs", body)
        self.assertIn("isKnownUnavailableCamera(candidate)", body)
        self.assertIn("shouldIsolateProblemCamera(candidate)", body)

    def test_restored_grid_cams_do_not_leak_into_map_mode(self):
        # ?cams=는 4분할 그리드 복원용. 지도 탭에서 옛 지역 카메라가 현재 주변
        # 목록(nearestCctvs) 앞에 끼어들지 않게 비영상 모드에서는 무시한다.
        self.assertIn("if (state.mode !== 'video') return;", function_body("restoreInitialCams"))
        share_body = function_body("buildShareUrl")
        self.assertIn("if (state.mode === 'video') {", share_body)
        self.assertIn("params.set('cams', gridIds.join(','))", share_body)

    def test_local_place_priority_requires_proximity_not_keyword_alone(self):
        # '크라운모텔'·'제이헤어' 같은 검색어가 상태에 남아 있어도 지도가 다른
        # 지역이면 옛 지역 카메라를 주변 목록 앞으로 승격하지 않는다.
        crown = function_body("isCrownMotelSearchContext")
        self.assertIn("getDistance(lat, lng, 37.6509, 127.3111)", crown)
        self.assertRegex(crown, r"return crownKeyword && getDistance\(lat, lng, 37\.6509, 127\.3111\) <= 5;")
        jei = function_body("isJeiHairSearchContext")
        self.assertRegex(jei, r"return jeiKeyword && \(getDistance\(lat, lng, 37\.5980, 127\.1432\) <= 5")

    def test_unsupported_stream_is_not_swapped_silently(self):
        # 구형 플레이어(웹 미지원) 카메라도 다른 카메라로 몰래 바꾸지 않는다.
        body = function_body("createVideoElement")
        self.assertNotIn("auto-switching to healthy candidate", body)
        self.assertIn("구형 전용 플레이어만 지원합니다", body)

    def test_failover_anchor_prefers_the_failing_camera(self):
        # 실패한 카메라 기준으로 가까운 후보를 찾는다(지도 중심 기준 X).
        self.assertIn("const anchorLat = Number(currentCctv.lat) || Number(state.center?.lat)", APP_JS)
        self.assertIn("const anchorLng = Number(currentCctv.lng) || Number(state.center?.lng)", APP_JS)

    def test_failover_never_reuses_an_occupied_playback_stream(self):
        app_js = APP_JS
        self.assertIn("keys.push(`playback:${playbackKey}`)", app_js)
        self.assertIn("getActiveGridReservationKeys", app_js)
        self.assertIn("Never relax stream de-duplication", app_js)
        self.assertIn("Revalidate\n    // it at the switch boundary", app_js)

    def test_known_unavailable_youtube_stream_is_excluded_before_selection(self):
        app_js = APP_JS
        self.assertIn("const BLOCKED_YOUTUBE_VIDEO_IDS", app_js)
        self.assertIn("'DSgn-lTHJzM'", app_js)
        self.assertIn("BLOCKED_YOUTUBE_VIDEO_IDS.has(videoId)", app_js)

    def test_cache_version_forces_failover_release(self):
        index_html = (ROOT / "index.html").read_text(encoding="utf-8")
        service_worker = (ROOT / "sw.js").read_text(encoding="utf-8")
        app_version = re.search(r'js/app\.js\?v=([^"\']+)', index_html)
        cache_version = re.search(r"CACHE_VERSION = 'v([^']+)'", service_worker)
        self.assertIsNotNone(app_version)
        self.assertIsNotNone(cache_version)
        self.assertEqual(app_version.group(1), cache_version.group(1))


@unittest.skipUnless(shutil.which("node"), "node 필요")
class UnavailableCameraLogicTests(unittest.TestCase):
    def run_node(self, script):
        out = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=30, check=True)
        return json.loads(out.stdout.strip().splitlines()[-1])

    def test_nearest_playable_camera_ignores_stale_nearest_list(self):
        script = "\n".join([
            "const state = {",
            "  center: { lat: 37.564311, lng: 127.173402 },",
            "  nearestCctvs: [{ id: 'STALE_MASEOP', name: '마석윗3', lat: 37.6560774, lng: 127.1292395 }],",
            "  cctvData: [",
            "    { id: 'STALE_MASEOP', name: '마석윗3', lat: 37.6560774, lng: 127.1292395 },",
            "    { id: 'L903721', name: '스타필드동측', lat: 37.543724, lng: 127.226, _probeVerdict: 2, status: 'manual_check', health_reason: 'utic_audit_http_404' },",
            "    { id: 'FAR_OK', name: '먼 정상', lat: 37.60, lng: 127.30 },",
            "    { id: 'GITS_61064', name: '덕풍6교 서측', lat: 37.53854, lng: 127.2293, _probeVerdict: 1 }",
            "  ]",
            "};",
            "const shouldExcludeCctv = c => c.id === 'EXCLUDED';",
            "const isUnsupportedBrowserStream = c => false;",
            "const isKnownUnavailableCamera = c => c.id === 'L903721';",
            "const shouldIsolateProblemCamera = c => c.id === 'L903721';",
            js_function_block("getDistance"),
            js_function_block("findNearestPlayableCamera"),
            "const found = findNearestPlayableCamera(state.cctvData[1]);",
            "console.log(JSON.stringify(found && { id: found.cctv.id, km: Number(found.distanceKm.toFixed(3)) }));",
        ])
        result = self.run_node(script)
        self.assertEqual(result["id"], "GITS_61064")
        self.assertLess(result["km"], 1.0)

    def test_unavailable_reason_labels(self):
        script = "\n".join([
            "const state = { cctvData: [] };",
            "const isUnsupportedBrowserStream = c => c.id === 'LEGACY';",
            "const cctvHasUrl = c => Boolean(c.url);",
            js_function_block("getCameraUnavailableReason"),
            "const out = [",
            "  getCameraUnavailableReason({ id: 'A', url: 'https://x/a', status: 'manual_check', health_reason: 'utic_audit_http_404' }).label,",
            "  getCameraUnavailableReason({ id: 'B', url: 'https://x/b', status: 'manual_check', health_reason: 'maintenance' }).label,",
            "  getCameraUnavailableReason({ id: 'LEGACY', url: 'https://x/c', status: 'active' }).label,",
            "  getCameraUnavailableReason({ id: 'C', status: 'active', _noUrl: true }).label,",
            "  getCameraUnavailableReason({ id: 'D', _boot: true, status: 'manual_check', health_reason: 'utic_audit_http_404' }).label",
            "];",
            "console.log(JSON.stringify(out));",
        ])
        self.assertEqual(self.run_node(script), ["응답 없음", "점검 중", "웹 재생 미지원", "영상 주소 없음", "응답 없음"])

    def test_crown_motel_priority_only_applies_near_maseok(self):
        script = "\n".join([
            "const getCurrentSearchContextKeyword = () => '크라운모텔';",
            js_function_block("getDistance"),
            js_function_block("isCrownMotelSearchContext"),
            "console.log(JSON.stringify([",
            "  isCrownMotelSearchContext(37.564311, 127.173402),",
            "  isCrownMotelSearchContext(37.6509, 127.3111)",
            "]));",
        ])
        self.assertEqual(self.run_node(script), [False, True])


if __name__ == "__main__":
    unittest.main()
