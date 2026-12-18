import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from scripts.browser_canary_gate import failure_message, main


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

    def test_zero_of_four_playback_is_a_visible_service_failure(self):
        report = self.report(
            passed=0,
            failed=1,
            service_failed=1,
            hard_failed=0,
            results=[{
                "key": "guri",
                "ok": False,
                "playing_count": 0,
                "video_count": 4,
                "ready_panel_count": 0,
                "panel_count": 4,
            }],
        )

        message = failure_message(report)

        self.assertIn("service-impact=1", message)
        self.assertIn("guri=0/4 video frames", message)
        self.assertIn("panels=0/4", message)

    def test_gate_command_exits_nonzero_for_zero_playback(self):
        report = self.report(
            passed=0,
            failed=1,
            service_failed=1,
            hard_failed=0,
            results=[{
                "key": "guri",
                "ok": False,
                "playing_count": 0,
                "video_count": 4,
                "ready_panel_count": 0,
                "panel_count": 4,
            }],
        )
        with TemporaryDirectory() as directory:
            path = Path(directory) / "report.json"
            path.write_text(json.dumps(report), encoding="utf-8")
            with self.assertRaises(SystemExit) as raised:
                main([str(path)])

        self.assertIn("guri=0/4 video frames", str(raised.exception))

    def test_structural_regressions_remain_failures(self):
        report = self.report(
            passed=0,
            failed=1,
            service_failed=0,
            hard_failed=1,
            results=[],
        )

        self.assertIn("structural regression", failure_message(report))

    def test_all_regions_passing_is_accepted(self):
        report = self.report(
            passed=1,
            failed=0,
            service_failed=0,
            hard_failed=0,
            results=[{"key": "guri", "ok": True}],
        )

        self.assertIsNone(failure_message(report))


if __name__ == "__main__":
    unittest.main()
