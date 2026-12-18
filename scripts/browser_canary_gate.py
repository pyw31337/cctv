#!/usr/bin/env python3
"""Fail the browser canary on structural or playback service-impact failures."""

import json
import sys
from pathlib import Path


def failure_message(report):
    if not isinstance(report, dict) or not isinstance(report.get("summary"), dict):
        return "browser playback canary report has no summary"

    summary = report["summary"]
    try:
        checked = int(summary["checked"])
        passed = int(summary["passed"])
        failed = int(summary["failed"])
        service_failed = int(summary["service_impact_failed"])
        hard_failed = int(summary["hard_failed"])
    except (KeyError, TypeError, ValueError) as error:
        return f"browser playback canary report has invalid summary counts: {error}"

    if checked == 0:
        return "browser playback canary checked no regions"
    if hard_failed > 0:
        return (
            "browser playback canary structural regression detected: "
            f"structural={hard_failed}, service-impact={service_failed}, passed={passed}"
        )
    if service_failed > 0 or failed > 0:
        details = []
        for result in report.get("results", []):
            if not isinstance(result, dict) or result.get("ok"):
                continue
            structural = (
                result.get("duplicate_stream_keys")
                or result.get("duplicate_camera_ids")
                or result.get("mapping_errors")
            )
            if structural:
                continue
            details.append(
                f"{result.get('key', 'unknown')}="
                f"{result.get('playing_count', 0)}/{result.get('video_count', 0)} video frames, "
                f"panels={result.get('ready_panel_count', 0)}/{result.get('panel_count', 0)}"
            )
        suffix = f"; regions: {', '.join(details)}" if details else ""
        return (
            "browser playback canary service-impact failure: "
            f"service-impact={service_failed}, failed={failed}, passed={passed}{suffix}"
        )
    return None


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    path = Path(args[0]) if args else Path("data/browser_canary_report.json")
    if not path.is_file():
        raise SystemExit(f"browser canary did not produce a report: {path}")
    report = json.loads(path.read_text(encoding="utf-8"))
    message = failure_message(report)
    if message:
        raise SystemExit(message)
    print(f"browser playback canary passed {report['summary']['passed']} region(s); service-impact failures=0")


if __name__ == "__main__":
    main()
