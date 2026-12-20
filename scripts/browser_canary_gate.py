#!/usr/bin/env python3
"""Fail the browser canary on structural regressions or unexplained core-region failures.

- 구조적 회귀(카메라/스트림 중복, 카메라 식별 매핑 오류, 페이지 JS 에러, 패널 미렌더링)는
  어느 지역이든 실패로 판정한다.
- 핵심 지역(수도권·고속도로: guri, namyangju, highway_gyeongbu)의 재생 실패는
  그 실행에서 외부 스트림/프록시 장애(HTTP 4xx/5xx, 연결 거부, startup-timeout 등)가
  네트워크/콘솔 증거로 확인될 때만 경고로 낮춘다. 증거가 없으면 실패로 판정한다.
- 독도·제주·대전·진도처럼 외부 원천 스트림이나 외부 프록시에 의존하는 비핵심 지역의
  장애는 경고로만 기록하고 워크플로를 통과시킨다.
"""

import json
import sys
from pathlib import Path

# 정상 가동이 보장돼야 하는 핵심 지역(수도권·고속도로).
CORE_REGION_KEYS = ("guri", "namyangju", "highway_gyeongbu")


def _is_structural(result):
    panel_count = result.get("panel_count")
    if isinstance(panel_count, (int, float)) and panel_count < 4:
        return True
    return bool(
        result.get("structural_failure")
        or result.get("duplicate_stream_keys")
        or result.get("duplicate_actual_stream_keys")
        or result.get("duplicate_camera_ids")
        or result.get("mapping_errors")
        or result.get("page_errors")
    )


def _has_external_evidence(result):
    return bool(result.get("external_cause") or result.get("external_evidence"))


def _region_detail(result):
    return (
        f"{result.get('key', 'unknown')}="
        f"{result.get('playing_count', 0)}/{result.get('video_count', 0)} video frames, "
        f"panels={result.get('ready_panel_count', 0)}/{result.get('panel_count', 0)}"
    )


def evaluate_report(report):
    """Return (error_message, warnings) for a browser canary report."""
    if not isinstance(report, dict) or not isinstance(report.get("summary"), dict):
        return "browser playback canary report has no summary", []

    summary = report["summary"]
    try:
        checked = int(summary["checked"])
        passed = int(summary["passed"])
        failed = int(summary["failed"])
        service_failed = int(summary.get("service_impact_failed", 0))
        hard_failed = int(summary["hard_failed"])
    except (KeyError, TypeError, ValueError) as error:
        return f"browser playback canary report has invalid summary counts: {error}", []

    if checked == 0:
        return "browser playback canary checked no regions", []

    results = [item for item in report.get("results", []) if isinstance(item, dict)]
    if not results:
        return "browser playback canary report has no per-region results", []

    present_keys = {item.get("key") for item in results}
    missing_core = [key for key in CORE_REGION_KEYS if key not in present_keys]
    if missing_core:
        return (
            "browser playback canary report is missing core regions: "
            f"{', '.join(missing_core)}"
        ), []

    structural_results = [item for item in results if _is_structural(item)]
    if hard_failed > 0 or structural_results:
        js_errors = sum(len(item.get("page_errors") or []) for item in results)
        return (
            "browser playback canary structural regression detected: "
            f"structural={max(hard_failed, len(structural_results))}, "
            f"js-errors={js_errors}, service-impact={service_failed}, passed={passed}"
        ), []

    core_results = [item for item in results if item.get("key") in CORE_REGION_KEYS]
    core_failed = [item for item in core_results if not item.get("ok")]
    core_unexplained = [item for item in core_failed if not _has_external_evidence(item)]
    if core_unexplained:
        details = "; ".join(_region_detail(item) for item in core_unexplained)
        return (
            "browser playback canary core-region playback failure without external outage evidence: "
            f"core-failed={len(core_unexplained)}/{len(core_results)}, "
            f"service-impact={service_failed}, failed={failed}, passed={passed}; "
            f"regions: {details}"
        ), []

    # 남은 실패는 모두 외부 스트림/프록시 장애 증거가 있는 서비스 영향(핵심 지역 포함)이다.
    warnings = [
        _region_detail(item)
        for item in results
        if not item.get("ok")
    ]
    return None, warnings


def failure_message(report):
    message, _ = evaluate_report(report)
    return message


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    path = Path(args[0]) if args else Path("data/browser_canary_report.json")
    if not path.is_file():
        raise SystemExit(f"browser canary did not produce a report: {path}")
    report = json.loads(path.read_text(encoding="utf-8"))
    message, warnings = evaluate_report(report)
    if message:
        raise SystemExit(message)
    for warning in warnings:
        print(f"WARNING: external service-impact playback failure (not failing workflow): {warning}")
    summary = report["summary"]
    print(
        f"browser playback canary passed {summary['passed']} region(s); "
        f"core regions healthy or external-outage verified; "
        f"external service-impact warnings={len(warnings)}"
    )


if __name__ == "__main__":
    main()
