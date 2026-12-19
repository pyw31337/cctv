import io
import json
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from scripts.browser_canary_gate import evaluate_report, failure_message, main


def core_ok():
    return [
        {"key": "guri", "ok": True},
        {"key": "namyangju", "ok": True},
        {"key": "highway_gyeongbu", "ok": True},
    ]


class BrowserCanaryGateTests(unittest.TestCase):
    def report(self, *, passed, failed, service_failed, hard_failed, results):
        return {
            "results": results,
            "summary": {
                "checked": passed + failed,
                "passed": passed,
                "failed": failed,
                "service_impact_failed": service_failed,
                "hard_failed": hard_failed,
            },
        }

    def test_zero_of_four_playback_in_core_region_is_a_visible_failure(self):
        results = core_ok()
        results[0] = {
            "key": "guri",
            "ok": False,
            "playing_count": 0,
            "video_count": 4,
            "ready_panel_count": 0,
            "panel_count": 4,
        }
        report = self.report(
            passed=2,
            failed=1,
            service_failed=1,
            hard_failed=0,
            results=results,
        )

        message = failure_message(report)

        self.assertIn("core-region playback failure", message)
        self.assertIn("service-impact=1", message)
        self.assertIn("guri=0/4 video frames", message)
        self.assertIn("panels=0/4", message)

    def test_gate_command_exits_nonzero_for_core_zero_playback(self):
        results = core_ok()
        results[0] = {
            "key": "guri",
            "ok": False,
            "playing_count": 0,
            "video_count": 4,
            "ready_panel_count": 0,
            "panel_count": 4,
        }
        report = self.report(
            passed=2,
            failed=1,
            service_failed=1,
            hard_failed=0,
            results=results,
        )
        with TemporaryDirectory() as directory:
            path = Path(directory) / "report.json"
            path.write_text(json.dumps(report), encoding="utf-8")
            with self.assertRaises(SystemExit) as raised:
                main([str(path)])

        self.assertIn("guri=0/4 video frames", str(raised.exception))

    def test_highway_core_region_failure_is_enforced(self):
        results = core_ok()
        results[2] = {
            "key": "highway_gyeongbu",
            "ok": False,
            "playing_count": 3,
            "video_count": 3,
            "ready_panel_count": 3,
            "panel_count": 4,
        }
        report = self.report(
            passed=2,
            failed=1,
            service_failed=1,
            hard_failed=0,
            results=results,
        )

        message = failure_message(report)

        self.assertIn("core-region playback failure", message)
        self.assertIn("highway_gyeongbu=3/3 video frames", message)

    def test_external_region_outages_are_warnings_not_failures(self):
        results = core_ok() + [
            {
                "key": "jeju",
                "ok": False,
                "playing_count": 2,
                "video_count": 2,
                "ready_panel_count": 2,
                "panel_count": 4,
            },
            {
                "key": "daejeon",
                "ok": False,
                "playing_count": 0,
                "video_count": 2,
                "ready_panel_count": 0,
                "panel_count": 4,
            },
            {
                "key": "dokdo",
                "ok": False,
                "playing_count": 0,
                "video_count": 3,
                "ready_panel_count": 0,
                "panel_count": 4,
            },
        ]
        report = self.report(
            passed=3,
            failed=3,
            service_failed=3,
            hard_failed=0,
            results=results,
        )

        message, warnings = evaluate_report(report)
        self.assertIsNone(message)
        self.assertEqual(len(warnings), 3)
        self.assertTrue(any(item.startswith("jeju=") for item in warnings))
        self.assertTrue(any(item.startswith("daejeon=") for item in warnings))

        with TemporaryDirectory() as directory:
            path = Path(directory) / "report.json"
            path.write_text(json.dumps(report), encoding="utf-8")
            stdout = io.StringIO()
            with redirect_stdout(stdout):
                main([str(path)])
        output = stdout.getvalue()
        self.assertIn("WARNING: external service-impact playback failure", output)
        self.assertIn("external service-impact warnings=3", output)

    def test_structural_regressions_remain_failures(self):
        report = self.report(
            passed=0,
            failed=1,
            service_failed=0,
            hard_failed=1,
            results=core_ok(),
        )

        self.assertIn("structural regression", failure_message(report))

    def test_duplicate_camera_ids_in_results_remain_failures(self):
        results = core_ok()
        results[1] = {
            "key": "namyangju",
            "ok": False,
            "playing_count": 4,
            "video_count": 4,
            "ready_panel_count": 4,
            "panel_count": 4,
            "duplicate_camera_ids": ["1234"],
        }
        report = self.report(
            passed=2,
            failed=1,
            service_failed=0,
            hard_failed=0,
            results=results,
        )

        self.assertIn("structural regression", failure_message(report))

    def test_missing_core_region_is_rejected(self):
        report = self.report(
            passed=2,
            failed=0,
            service_failed=0,
            hard_failed=0,
            results=core_ok()[:2],
        )

        self.assertIn("missing core regions: highway_gyeongbu", failure_message(report))

    def test_no_regions_checked_is_rejected(self):
        report = self.report(
            passed=0,
            failed=0,
            service_failed=0,
            hard_failed=0,
            results=[],
        )

        self.assertIn("checked no regions", failure_message(report))

    def test_all_regions_passing_is_accepted(self):
        report = self.report(
            passed=3,
            failed=0,
            service_failed=0,
            hard_failed=0,
            results=core_ok(),
        )

        self.assertIsNone(failure_message(report))


if __name__ == "__main__":
    unittest.main()
