import re
import unittest
from pathlib import Path


APP_JS = (Path(__file__).resolve().parent / "js" / "app.js").read_text(encoding="utf-8")


def function_body(name):
    match = re.search(rf"\nfunction {name}\([^)]*\) \{{\n(.*?)\n\}}\n", APP_JS, re.S)
    assert match, f"{name} not found in js/app.js"
    return match.group(1)


class FrontendPlaybackResilienceTests(unittest.TestCase):
    """Guards for behaviour a 9/1 merge once dropped by taking one side of app.js wholesale."""

    def test_same_scene_backups_apply_to_every_source(self):
        body = function_body("ensureDynamicBackups")
        self.assertIn("findSameSceneBackups(cctv, knownUrls)", body)
        # The Jeju-only list may stay, but must not gate the same-scene step.
        before_same_scene = body.split("findSameSceneBackups", 1)[0]
        self.assertNotIn("return;\n", before_same_scene.split("_dynamicFallbacksAdded) return;", 1)[1])
        self.assertIn("backupUrls.concat(sameSceneBackups, nearbyBackups)", body)

    def test_same_scene_match_is_name_and_distance_bounded(self):
        body = function_body("findSameSceneBackups")
        self.assertIn("normalizeCctvSceneName(item.name) === sceneName", body)
        self.assertIn("SAME_SCENE_BACKUP_RADIUS_KM", body)
        self.assertRegex(APP_JS, r"const SAME_SCENE_BACKUP_RADIUS_KM = 0\.08;")

    def test_camera_selection_is_remembered_per_place(self):
        update = function_body("updateNearestCctvs")
        self.assertIn("applySelectionHysteresis(localAware, lat, lng)", update)
        self.assertIn("rememberSelection(selection, state.nearestCctvs, lat, lng)", update)
        self.assertRegex(APP_JS, r"const STICKY_SELECTION_TTL_MS = 30 \* 24 \* 60 \* 60 \* 1000;")
        self.assertIn("localStorage.setItem(STICKY_SELECTION_STORAGE_KEY", function_body("writeStickySelectionStore"))

    def test_dragging_the_map_cannot_overwrite_a_searched_place(self):
        body = function_body("getStickyLocationKey")
        self.assertIn("STICKY_KEYWORD_RADIUS_KM", body)
        self.assertIn("state.keyword", body)

    def test_failover_backup_skips_camera_another_slot_already_shows(self):
        body = function_body("handleStreamFailover")
        # A static per-camera backup list made four failing Jeju slots land on
        # the same two NOWJEJU feeds; the backup step must consult the grid
        # reservations before it commits a camera.
        self.assertIn("hasReservedCctvKey(activeCctv, getManualRetryReservedKeys(failoverPanel))", body)
        self.assertIn("handleStreamFailover(wrapper, cctv, nextIndex + 1)", body)

    def test_failover_backup_restores_panel_identity(self):
        body = function_body("handleStreamFailover")
        # cleanupVideo drops dataset.cctvId; a slot that is already playing a
        # backup must publish that camera again or the canary/restore paths see
        # a panel with no camera.
        self.assertIn("panel.dataset.cctvId = activeCctv.id", body)
        self.assertIn("claimPanelCctv(panel, activeCctv)", body)

    def test_primary_retry_restores_panel_identity(self):
        body = function_body("handleStreamFailover")
        # 고속도로 UTIC 슬롯은 도로공사 영상 토큰이 도착한 뒤 1차 재시도로
        # 재생에 성공한다. 그 경로도 cleanupVideo 뒤에 신원을 되돌려야 한다.
        # 예전에는 복구가 !isRetryingPrimary 안에만 있어, 경부선 4분할에서
        # 영상은 붙었는데 4슬롯 중 3슬롯이 카메라 없는 슬롯으로 남았다.
        self.assertNotRegex(body, r"if \(!isRetryingPrimary\) \{\s*panel\.dataset\.cctvId")
        self.assertIn("panel.dataset.cctvId = activeCctv.id", body)


if __name__ == "__main__":
    unittest.main()
