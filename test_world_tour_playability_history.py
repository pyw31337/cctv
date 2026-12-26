import datetime as dt
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import audit_world_tour_playability as audit
from scripts.audit_world_tour_playability import audit_priority, failure_policy, record_attempt, should_prune


class WorldTourPlayabilityHistoryTests(unittest.TestCase):
    def test_five_failed_checks_prune(self):
        now = dt.datetime(2026, 10, 24, tzinfo=dt.timezone.utc)
        history = {"cameras": {}}
        item = {"id": "failed", "title": "Failed", "playbackStatus": "source-only", "sourceOnly": True}
        for _ in range(5):
            record_attempt(history, item, now)
        self.assertTrue(should_prune(history, item, now))

    def test_one_success_prevents_pruning(self):
        now = dt.datetime(2026, 10, 24, tzinfo=dt.timezone.utc)
        history = {"cameras": {}}
        failed = {"id": "recovered", "playbackStatus": "source-only", "sourceOnly": True}
        for _ in range(4):
            record_attempt(history, failed, now)
        record_attempt(history, {"id": "recovered", "playbackStatus": "verified", "playUrl": "https://example.test/live.m3u8"}, now)
        self.assertFalse(should_prune(history, failed, now))

    def _run_five_audits(self, item, evidence):
        with tempfile.TemporaryDirectory() as tmp:
            data_path = Path(tmp) / "world.json"
            history_path = Path(tmp) / "history.json"
            retired_path = Path(tmp) / "retired.json"
            data_path.write_text(json.dumps({"items": [item]}), encoding="utf-8")
            with patch.object(audit, "audit_item", side_effect=lambda value: dict(value)), \
                    patch.object(audit.fc, "collect_evidence", return_value=evidence):
                for _ in range(4):
                    result = audit.run(data_path, history_path, retired_path, max_workers=1)
                    self.assertEqual(result["items"], 1)
                return audit.run(data_path, history_path, retired_path, max_workers=1)

    def test_run_removes_permanent_failure_after_fifth_failed_audit(self):
        item = {"id": "failed", "title": "Failed", "sourceType": "test", "playbackStatus": "source-only", "sourceOnly": True}
        result = self._run_five_audits(item, {"youtube_oembed": 404})  # 영상 삭제 = 영구
        self.assertEqual(result["items"], 0)
        self.assertEqual(result["removedAfterFiveFailedChecks"], 1)

    def test_run_keeps_temporary_and_unknown_failures_hidden_not_removed(self):
        for evidence in ({"youtube_oembed": 200}, {}):  # 라이브 꺼짐(일시) / 원인 불명
            item = {"id": "failed", "title": "Failed", "sourceType": "test", "playbackStatus": "source-only", "sourceOnly": True}
            result = self._run_five_audits(item, evidence)
            self.assertEqual(result["items"], 1)
            self.assertEqual(result["removedAfterFiveFailedChecks"], 0)

    def test_network_errors_do_not_count_toward_removal(self):
        item = {"id": "failed", "title": "Failed", "sourceType": "test", "playbackStatus": "source-only", "sourceOnly": True}
        result = self._run_five_audits(item, {"youtube_oembed": 429})
        self.assertEqual(result["items"], 1)
        self.assertEqual(result["removedAfterFiveFailedChecks"], 0)

    def test_unknown_failure_is_removed_after_two_weeks_hidden(self):
        old = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=20)).isoformat()
        item = {"id": "failed", "title": "Failed", "sourceType": "test", "playbackStatus": "source-only",
                "sourceOnly": True, "hiddenSince": old}
        result = self._run_five_audits(item, {})
        self.assertEqual(result["removedAfterFiveFailedChecks"], 1)

    def test_near_threshold_failure_is_rechecked_before_lower_attempt_failure(self):
        now = dt.datetime.now(dt.timezone.utc)
        history = {"cameras": {}}
        near_threshold = {"id": "four", "title": "Four", "playbackStatus": "source-only", "sourceOnly": True}
        lower_attempt = {"id": "two", "title": "Two", "playbackStatus": "source-only", "sourceOnly": True}
        for _ in range(4):
            record_attempt(history, near_threshold, now)
        for _ in range(2):
            record_attempt(history, lower_attempt, now)
        self.assertLess(audit_priority(near_threshold, history), audit_priority(lower_attempt, history))

    def test_provider_policy_failure_uses_ninety_day_recheck(self):
        now = dt.datetime(2026, 10, 24, tzinfo=dt.timezone.utc)
        history = {"cameras": {}}
        item = {"id": "policy", "playbackStatus": "source-only", "sourceOnly": True, "sourceOnlyReason": "worldcam_detail_page_does_not_expose_public_iframe_hls_or_mp4"}
        for _ in range(5):
            record_attempt(history, item, now)
        policy = failure_policy(item, history, now)
        self.assertEqual(policy["classification"], "provider_policy")
        self.assertEqual(policy["review_interval_days"], 90)

    def test_transient_failure_gets_fast_retry(self):
        now = dt.datetime(2026, 10, 24, tzinfo=dt.timezone.utc)
        history = {"cameras": {}}
        item = {"id": "temporary", "playbackStatus": "source-only", "sourceOnly": True, "sourceOnlyReason": "direct_stream_probe_failed"}
        for _ in range(5):
            record_attempt(history, item, now)
        policy = failure_policy(item, history, now)
        self.assertEqual(policy["classification"], "transient_delivery")
        self.assertEqual(policy["review_interval_days"], 1)

    def test_embed_recheck_success_overwrites_stale_source_site_only(self):
        # 한 번 실패해 source_site_only 로 남은 항목도 embed 재검사가 성공하면
        # 정상 값(trusted_provider_embed)으로 덮어써야 한다.
        item = {
            "id": "aurorainfo-skibotn-all-sky", "title": "Skibotn", "sourceType": "aurorainfo",
            "embedUrl": "https://example.test/embed/widget",
            "playbackStatus": "source-only", "directPlaybackStatus": "source_site_only",
            "sourceOnly": True, "sourceOnlyReason": "embed_url_probe_failed",
        }
        with patch.object(audit, "probe_embed_url", return_value=(True, "http_200_ok")):
            recovered = audit.audit_item(dict(item))
        self.assertEqual(recovered["playbackStatus"], "verified")
        self.assertFalse(recovered["sourceOnly"])
        self.assertEqual(recovered["directPlaybackStatus"], "trusted_provider_embed")
        self.assertNotIn("sourceOnlyReason", recovered)

    def test_embed_recheck_failure_marks_source_site_only(self):
        item = {
            "id": "embed-fail", "title": "Embed Fail", "sourceType": "aurorainfo",
            "embedUrl": "https://example.test/embed/widget",
            "playbackStatus": "verified", "directPlaybackStatus": "trusted_provider_embed",
            "sourceOnly": False,
        }
        with patch.object(audit, "probe_embed_url", return_value=(False, "URLError: reset")):
            failed = audit.audit_item(dict(item))
        self.assertEqual(failed["playbackStatus"], "source-only")
        self.assertTrue(failed["sourceOnly"])
        self.assertEqual(failed["directPlaybackStatus"], "source_site_only")
        self.assertEqual(failed["sourceOnlyReason"], "embed_url_probe_failed")


if __name__ == "__main__":
    unittest.main()
