import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from camera_health_policy import (
    REASON_SOURCE_MISSING,
    REASON_UTIC_AUDIT,
    REVIEW_STATUS,
    carry_over_audit_flags,
    probe_verdict,
    restore_playable,
)
from scripts.audit_utic_broken import confirm_with_oracle, is_target
from scripts.build_boot_index import main as build_boot_index
from scripts.guard_data_preservation import (
    check_previous,
    preserve_missing_records,
)


class DataPreservationTests(unittest.TestCase):
    def test_partial_refresh_does_not_demote_missing_camera(self):
        current = [{"id": "cam-a", "source": "ITS", "source_id": "a", "status": "active"}]
        previous = [
            {"id": "cam-a", "source": "ITS", "source_id": "a", "status": "active"},
            {"id": "cam-b", "source": "ITS", "source_id": "b", "status": "active", "name": "Old Camera"},
        ]

        added = preserve_missing_records(current, previous)

        self.assertEqual(added, 1)
        self.assertEqual(len(current), 2)
        retained = next(item for item in current if item["id"] == "cam-b")
        self.assertEqual(retained["status"], "active")
        self.assertNotIn("health_reason", retained)
        self.assertTrue(retained["source_missing_since"])
        self.assertEqual(len(check_previous(current, previous, 0.05)), 0)

    def test_source_identity_prevents_duplicate_after_id_alias(self):
        current = [{"id": "canonical-id", "source": "ITS", "source_id": "provider-17"}]
        previous = [{"id": "old-id", "source": "ITS", "source_id": "provider-17"}]

        added = preserve_missing_records(current, previous)

        self.assertEqual(added, 0)
        self.assertEqual(len(current), 1)
        self.assertEqual(len(check_previous(current, previous, 0.05)), 0)


NOW = datetime(2026, 12, 22, tzinfo=timezone.utc)


def check(ok, days_ago=0.5, **extra):
    at = (NOW - timedelta(days=days_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"last_ok": ok, "last_checked_at": at, **extra}


class ProbeVerdictTests(unittest.TestCase):
    def test_verdicts_require_real_evidence(self):
        missing = {"last_category": "gits_source_missing"}
        cases = [
            (check(True), "ok"),
            (check(True, days_ago=5), None),
            (check(True, unverified=True), None),
            (check(True, region="DAEJEON"), None),
            (check(False, consecutive_failures=1, **missing), None),
            (check(False, consecutive_failures=2, **missing), "failing"),
            (check(False, consecutive_failures=9, last_category="timeout"), None),
            (check(False, consecutive_failures=9, last_category="http_error"), None),
            (check(False, success_count=0, failure_count=3, **missing), "failing"),
            (check(False, success_count=50, failure_count=3, **missing), None),
            (None, None),
            ({"last_ok": True}, None),
        ]
        for entry, expected in cases:
            with self.subTest(entry=entry):
                self.assertEqual(probe_verdict(entry, NOW), expected)

    def test_only_verified_cameras_are_restored(self):
        items = [
            {"id": "a", "status": REVIEW_STATUS, "health_reason": REASON_SOURCE_MISSING, "previous_status": "active"},
            {"id": "b", "status": REVIEW_STATUS, "health_reason": REASON_UTIC_AUDIT},
            {"id": "c", "status": REVIEW_STATUS, "health_reason": "operator_note"},
        ]
        checks = {"a": check(True), "c": check(True)}
        self.assertEqual(restore_playable(items, checks, NOW), 1)
        self.assertEqual(items[0], {"id": "a", "status": "active"})
        self.assertEqual([i["status"] for i in items[1:]], [REVIEW_STATUS] * 2)

    def test_refresh_keeps_audit_verdict_until_new_evidence(self):
        previous = [
            {"id": i, "url": "u", "status": REVIEW_STATUS, "health_reason": REASON_UTIC_AUDIT}
            for i in ("same", "moved", "plays")
        ]
        items = [
            {"id": "same", "url": "u", "status": "active"},
            {"id": "moved", "url": "u2", "status": "active"},
            {"id": "plays", "url": "u", "status": "active"},
        ]
        self.assertEqual(carry_over_audit_flags(items, previous, {"plays": check(True)}, NOW), 1)
        self.assertEqual([i["status"] for i in items], [REVIEW_STATUS, "active", "active"])


class AuditSecondOpinionTests(unittest.TestCase):
    def test_new_candidates_are_confirmed_first_within_budget(self):
        cams = [
            {"id": "old", "url": "https://x/a.jsp?cctvid=old", "health_reason": REASON_UTIC_AUDIT, "health_checked_at": "2026"},
            {"id": "new", "url": "https://x/a.jsp?cctvid=new"},
            {"id": "direct", "url": "https://x/a.m3u8"},
        ]
        result = confirm_with_oracle(cams, limit=1, interval=0, probe=lambda url: "ok" if url.endswith("/utic?cctvid=new") else "404")
        self.assertEqual(result, {"new": "ok"})

    def test_daejeon_is_not_audited_through_utic(self):
        url = "https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp?kind=E"
        self.assertFalse(is_target({"id": "E07001", "source": "UTIC", "url": url}))
        self.assertTrue(is_target({"id": "E32009", "source": "UTIC", "url": url}))


class PublishedEvidenceTests(unittest.TestCase):
    def test_boot_index_carries_verdict_and_slim_summary(self):
        now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        bad = {"last_ok": False, "last_checked_at": now, "last_category": "not_found", "consecutive_failures": 3}
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp, "data")
            data.mkdir()
            cams = [{"id": i, "lat": 37.0, "lng": 127.0, "url": "u", "status": "active"} for i in ("ok", "bad", "none")]
            Path(tmp, "cctv_data.json").write_text(json.dumps(cams), encoding="utf-8")
            (data / "status.json").write_text(
                json.dumps({"camera_checks": {"ok": {"last_ok": True, "last_checked_at": now}, "bad": bad}}), encoding="utf-8")
            (data / "quality_summary.json").write_text(json.dumps({"generated_at": now, "cameras": {"x": 1}}), encoding="utf-8")
            build_boot_index(tmp)
            rows = json.loads((data / "boot.json").read_text(encoding="utf-8"))["rows"]
            self.assertEqual({row[0]: row[9] for row in rows}, {"ok": 1, "bad": 2, "none": 0})
            self.assertEqual(json.loads((data / "quality_summary_boot.json").read_text()), {"generated_at": now})


if __name__ == "__main__":
    unittest.main()
