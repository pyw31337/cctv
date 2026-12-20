import io
import json
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from scripts.browser_canary_gate import evaluate_report, failure_message, main


def region(key, *, ok=True, playing=4, videos=4, ready=4, panels=4, **extra):
    item = {
        "key": key,
        "ok": ok,
        "playing_count": playing,
        "video_count": videos,
        "ready_panel_count": ready,
        "panel_count": panels,
        "page_errors": [],
        "external_cause": False,
        "external_evidence": [],
        "duplicate_stream_keys": [],
        "duplicate_actual_stream_keys": [],
        "duplicate_camera_ids": [],
        "mapping_errors": [],
    }
    item.update(extra)
    return item


def core_ok():
    return [
        region("guri"),
        region("namyangju"),
        region("highway_gyeongbu"),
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

    def test_core_playback_failure_without_external_evidence_fails(self):
        results = core_ok()
        results[0] = region("guri", ok=False, playing=0, ready=0)
        report = self.report(passed=2, failed=1, service_failed=1, hard_failed=0, results=results)

        message = failure_message(report)

        self.assertIn("core-region playback failure without external outage evidence", message)
        self.assertIn("service-impact=1", message)
        self.assertIn("guri=0/4 video frames", message)
        self.assertIn("panels=0/4", message)

    def test_gate_command_exits_nonzero_for_unexplained_core_failure(self):
        results = core_ok()
        results[0] = region("guri", ok=False, playing=0, ready=0)
        report = self.report(passed=2, failed=1, service_failed=1, hard_failed=0, results=results)
        with TemporaryDirectory() as directory:
            path = Path(directory) / "report.json"
            path.write_text(json.dumps(report), encoding="utf-8")
            with self.assertRaises(SystemExit) as raised:
                main([str(path)])

        self.assertIn("guri=0/4 video frames", str(raised.exception))

    def test_core_failure_with_external_outage_evidence_is_a_warning(self):
        results = core_ok()
        results[0] = region(
            "guri",
            ok=False,
            playing=2,
            ready=2,
            external_cause=True,
            external_evidence=[
                "500 https://158.179.194.163.sslip.io/utic?cctvid=E910533",
                "net::ERR_CONNECTION_REFUSED https://cctvsec.ktict.co.kr:8082/x.mp4",
            ],
        )
        report = self.report(passed=2, failed=1, service_failed=1, hard_failed=0, results=results)

        message, warnings = evaluate_report(report)
        self.assertIsNone(message)
        self.assertEqual(len(warnings), 1)
        self.assertIn("guri=2/4 video frames", warnings[0])

        with TemporaryDirectory() as directory:
            path = Path(directory) / "report.json"
            path.write_text(json.dumps(report), encoding="utf-8")
            stdout = io.StringIO()
            with redirect_stdout(stdout):
                main([str(path)])
        output = stdout.getvalue()
        self.assertIn("WARNING: external service-impact playback failure", output)
        self.assertIn("external service-impact warnings=1", output)

    def test_highway_core_failure_with_external_evidence_is_a_warning(self):
        results = core_ok()
        results[2] = region(
            "highway_gyeongbu",
            ok=False,
            playing=0,
            videos=2,
            ready=0,
            external_cause=True,
            external_evidence=["startup-timeout"],
        )
        report = self.report(passed=2, failed=1, service_failed=1, hard_failed=0, results=results)

        self.assertIsNone(failure_message(report))

    def test_core_failure_with_page_js_error_is_structural(self):
        results = core_ok()
        results[1] = region(
            "namyangju",
            ok=False,
            playing=0,
            ready=0,
            external_cause=True,
            external_evidence=["500 https://example.invalid/stream"],
            page_errors=["TypeError: Cannot read properties of null"],
        )
        report = self.report(passed=2, failed=1, service_failed=1, hard_failed=1, results=results)

        message = failure_message(report)
        self.assertIn("structural regression", message)
        self.assertIn("js-errors=1", message)

    def test_structural_regressions_remain_failures(self):
        report = self.report(passed=0, failed=1, service_failed=0, hard_failed=1, results=core_ok())

        self.assertIn("structural regression", failure_message(report))

    def test_duplicate_camera_ids_in_results_remain_failures(self):
        results = core_ok()
        results[1] = region("namyangju", ok=False, duplicate_camera_ids=["1234"])
        report = self.report(passed=2, failed=1, service_failed=0, hard_failed=0, results=results)

        self.assertIn("structural regression", failure_message(report))

    def test_missing_panel_slots_is_structural(self):
        results = core_ok()
        results[0] = region("guri", ok=False, panels=2, ready=2, playing=2, external_cause=True,
                            external_evidence=["net::ERR_CONNECTION_REFUSED"])
        report = self.report(passed=2, failed=1, service_failed=1, hard_failed=0, results=results)

        self.assertIn("structural regression", failure_message(report))

    def test_external_region_outages_are_warnings_not_failures(self):
        results = core_ok() + [
            region("jeju", ok=False, playing=2, videos=2, ready=2),
            region("daejeon", ok=False, playing=0, videos=3, ready=0),
            region("dokdo", ok=False, playing=0, videos=3, ready=0),
        ]
        report = self.report(passed=3, failed=3, service_failed=3, hard_failed=0, results=results)

        message, warnings = evaluate_report(report)
        self.assertIsNone(message)
        self.assertEqual(len(warnings), 3)
        self.assertTrue(any(item.startswith("jeju=") for item in warnings))
        self.assertTrue(any(item.startswith("daejeon=") for item in warnings))

    def test_missing_core_region_is_rejected(self):
        report = self.report(passed=2, failed=0, service_failed=0, hard_failed=0, results=core_ok()[:2])

        self.assertIn("missing core regions: highway_gyeongbu", failure_message(report))

    def test_no_regions_checked_is_rejected(self):
        report = self.report(passed=0, failed=0, service_failed=0, hard_failed=0, results=[])

        self.assertIn("checked no regions", failure_message(report))

    def test_all_regions_passing_is_accepted(self):
        report = self.report(passed=3, failed=0, service_failed=0, hard_failed=0, results=core_ok())

        self.assertIsNone(failure_message(report))


if __name__ == "__main__":
    unittest.main()
