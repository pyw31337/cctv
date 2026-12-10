#!/usr/bin/env python3
"""렛츠CCTV 실행 관측 원장 — 카탈로그를 세고, 분석 단계(scripts/analyze_catalog.py)의 지표·품질 경고를 같은 원장에 담는다.

허브가 읽는 data/observability/latest.json 과 관리 화면이 읽는 data/admin/status.json, 분석 결과 data/cctv_analysis.json 을
한 번의 실행에서 만든다. 워크플로 커밋 목록에 없는 새 파일은 CI 에서 스스로 커밋한다(--commit, 기본: GITHUB_ACTIONS 이면 켜짐).
"""
import argparse
import hashlib
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import analyze_catalog  # noqa: E402

parser = argparse.ArgumentParser()
parser.add_argument("--refresh-result", choices=("accepted", "rejected"))
parser.add_argument("--commit", action="store_true", help="생성한 분석·관리 상태 파일을 커밋·푸시")
args = parser.parse_args()
rejected = args.refresh_result == "rejected"
do_commit = args.commit or os.environ.get("GITHUB_ACTIONS") == "true"

now = datetime.now(timezone.utc)
source = ROOT / "cctv_data.json"
items = json.loads(source.read_text(encoding="utf-8"))
if not isinstance(items, list) or not items:
    raise RuntimeError("cctv_data.json has no persisted records")
ids = [str(item.get("id") or item.get("url") or "") for item in items]
unique = len(ids) == len(set(ids))

try:
    analysis = analyze_catalog.build()
    analysis_status = "success" if analysis["ok"] else "degraded"
    analysis_error = None
except Exception as exc:  # 분석 실패가 관측 원장 기록을 막지 않게
    analysis = None
    analysis_status = "failed"
    analysis_error = f"{type(exc).__name__}: {exc}"

stages = {
    "collect": {"status": "degraded" if rejected else "success", "ok": None if rejected else len(items), "artifact": True},
    "analyze": {
        "status": analysis_status,
        "ok": (analysis or {}).get("sections", {}).get("catalog", {}).get("records"),
        "metrics": (analysis or {}).get("metrics_count"),
        "quality_issue_count": ((analysis or {}).get("quality") or {}).get("issue_count"),
        "detail": analysis_error or "카탈로그·재생 가능성·카나리·품질 요약 분석",
        "last_success_at": now.isoformat() if analysis_status == "success" else None,
    },
    "quality": {"status": "success" if unique else "failed", "quality_issue_count": 0 if unique else len(items) - len(set(ids))},
    "publish": {"status": "preserved_previous" if rejected else "success", "artifact": True},
}
counts = {"records": len(items)}
if analysis:
    cat = analysis["sections"].get("catalog") or {}
    play = analysis["sections"].get("playability") or {}
    canary = analysis["sections"].get("canary") or {}
    counts.update({
        "active": cat.get("active"),
        "with_coords": cat.get("with_coords"),
        "duplicate_ids": cat.get("duplicate_ids"),
        "recently_verified_in_app": play.get("recently_verified_in_app"),
        "verified_retention_rate": play.get("verified_retention_rate"),
        "canary_checked": canary.get("cameras_checked"),
        "canary_failed": canary.get("cameras_failed"),
        "quality_issues": (analysis.get("quality") or {}).get("issue_count"),
    })

payload = {
    "schema": "lets_observability_v1", "run_id": f"cctv-{now.strftime('%Y%m%dT%H%M%SZ')}",
    "observed_at": now.isoformat(), "service_id": "cctv", "source": "persisted_cctv_catalog+analysis",
    "stages": stages,
    "counts": counts,
    "artifacts": {"catalog": hashlib.sha256(source.read_bytes()).hexdigest()},
    "analysis": None if analysis is None else {
        "schema": analysis["schema"], "generated_at": analysis["generated_at"],
        "metrics_count": analysis["metrics_count"], "quality": analysis["quality"],
        "sections": analysis["sections"],
    },
    "note": "새 목록이 검증을 통과하지 못해 기존 목록을 보존했습니다." if rejected else "Persisted CCTV catalog snapshot + analysis.",
}
out = ROOT / "data" / "observability" / "latest.json"
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

if analysis:
    (ROOT / "data" / "cctv_analysis.json").write_text(json.dumps(analysis, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    status = analyze_catalog.build_status(analysis)
    admin = ROOT / "data" / "admin" / "status.json"
    admin.parent.mkdir(parents=True, exist_ok=True)
    admin.write_text(json.dumps(status, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"CCTV analysis: {analysis['metrics_count']} metric groups · {analysis['quality']['issue_count']} quality warnings"
          f" · retention {counts.get('verified_retention_rate')} · canary failed {counts.get('canary_failed')}")
    # §20 — 관리 화면·허브가 읽는 일별 누적 원장(data/admin/history.json)도 같은 실행에서 한 점 쌓는다.
    try:
        import admin_history
        admin_history.main([])
        history_ready = True
    except SystemExit:
        history_ready = False
    except Exception as exc:  # noqa: BLE001 — 이력 기록 실패가 관측 원장 기록을 막지 않게
        print(f"::warning::관리 이력 기록 실패: {type(exc).__name__}: {exc}")
        history_ready = False
    if do_commit:
        paths = ["data/cctv_analysis.json", "data/admin/status.json"]
        if history_ready:
            paths.append("data/admin/history.json")
        analyze_catalog.commit(paths, "chore(data): CCTV 분석·관리 상태·일별 원장 갱신 [skip ci]")
else:
    print(f"CCTV analysis failed: {analysis_error}")

print(f"CCTV records observed: {len(items)}")
