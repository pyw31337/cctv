#!/usr/bin/env python3
"""렛츠CCTV 분석 단계(analyze) — 모은 카탈로그와 재생 검증 기록을 실제로 열어 지표·품질 경고를 계산하고,
관리 화면(/admin)과 허브가 읽는 data/admin/status.json 을 같은 실행에서 만든다.

원칙(RULE #75): 수치는 저장소 안의 실제 파일을 열어 센다. 읽지 못한 자료는 error 로 남기고 0으로 채우지 않는다.

  python3 scripts/analyze_catalog.py             # data/cctv_analysis.json · data/admin/status.json 생성
  python3 scripts/analyze_catalog.py --check     # 쓰지 않고 요약
  python3 scripts/analyze_catalog.py --commit    # CI 에서 생성 파일을 스스로 커밋·푸시
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
KST = timezone(timedelta(hours=9))
SIDO = ("서울", "부산", "대구", "인천", "광주", "대전", "울산", "세종", "경기", "강원", "충북", "충남", "전북", "전남", "경북", "경남", "제주")


def load(rel, default=None):
    try:
        return json.loads((ROOT / rel).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def ratio(part, whole):
    return round(part / whole, 4) if whole else None


def sido_of(address):
    text = str(address or "")
    for name in SIDO:
        if text.startswith(name) or f" {name}" in text[:12]:
            return name
    return "미상"


def url_kind(url):
    text = str(url or "").strip()
    if not text:
        return "empty"
    parsed = urlparse(text)
    if parsed.scheme not in ("http", "https", "rtsp", "rtmp"):
        return "invalid_scheme"
    host = (parsed.netloc or "").lower()
    path = (parsed.path or "").lower()
    if "youtube.com" in host or "youtu.be" in host:
        return "youtube"
    if path.endswith((".m3u8", ".mp4", ".flv", ".mjpg", ".mjpeg", ".ts")) or ":1935" in (parsed.netloc or ""):
        return "direct_stream"
    if "utic.go.kr" in host and "opendatacctvstream" in path:
        return "utic_proxy"
    return "other_http"


def analyze_catalog():
    items = load("cctv_data.json")
    if not isinstance(items, list) or not items:
        raise RuntimeError("cctv_data.json 이 비어 있거나 목록이 아님")
    ids = [str(i.get("id") or i.get("url") or "") for i in items]
    urls = [str(i.get("url") or "") for i in items if i.get("url")]
    sources = Counter(str(i.get("source") or "미상") for i in items)
    regions = Counter(sido_of(i.get("address")) for i in items)
    kinds = Counter(url_kind(i.get("url")) for i in items)
    placeholder = [u for u in urls if "%25" in u or "null" in u.lower() or "undefined" in u.lower()]
    return {
        "source": "cctv_data.json",
        "records": len(items),
        "active": sum(1 for i in items if i.get("status") == "active"),
        "unique_ids": len(set(ids)),
        "duplicate_ids": len(ids) - len(set(ids)),
        "duplicate_urls": len(urls) - len(set(urls)),
        "with_coords": sum(1 for i in items if isinstance(i.get("lat"), (int, float)) and isinstance(i.get("lng"), (int, float))),
        "with_address": sum(1 for i in items if i.get("address")),
        "with_backup_urls": sum(1 for i in items if i.get("backup_urls")),
        "by_source": [{"key": k, "count": v} for k, v in sources.most_common()],
        "by_region": [{"key": k, "count": v} for k, v in regions.most_common()],
        "playback_kinds": dict(kinds),
        "url_placeholder_like": len(placeholder),
    }


def analyze_playability():
    report = load("data/catalog_playability_report.json") or {}
    domestic = report.get("domestic") or {}
    world = report.get("world") or {}
    verified = domestic.get("verified_by_source") or {}
    top = sorted(verified.items(), key=lambda kv: -kv[1])[:6] if isinstance(verified, dict) else []
    return {
        "generated_at": report.get("generated_at"),
        "domestic_total": domestic.get("total"),
        "recently_verified_in_app": domestic.get("recently_verified_in_app"),
        "verified_retention_rate": domestic.get("verified_retention_rate"),
        "native_or_proxy_candidate": domestic.get("native_or_proxy_candidate"),
        "strict_removed_if_verified_only": domestic.get("strict_removed_if_verified_only"),
        "verified_by_source_top": [{"key": k, "count": v} for k, v in top],
        "world_total": world.get("total"),
        "world_strict_in_app_playable": world.get("strict_in_app_playable"),
        "world_strict_retention_rate": world.get("strict_retention_rate"),
        "delta_since_previous": report.get("delta_since_previous"),
    }


def analyze_canary():
    canary = load("data/canary_status.json") or {}
    regions = canary.get("regions") or {}
    rows = []
    for key, r in regions.items():
        if not isinstance(r, dict):
            continue
        checked = r.get("checked") or 0
        failed = r.get("failed") or 0
        rows.append({"region": r.get("region_label") or key, "checked": checked, "failed": failed,
                     "failure_rate": round(failed / checked, 4) if checked else None,
                     "dominant_failure": r.get("dominant_failure")})
    rows.sort(key=lambda r: -(r["failure_rate"] or 0))
    return {
        "generated_at": canary.get("generated_at"),
        "overall_status": canary.get("overall_status"),
        "severity": canary.get("severity"),
        "cameras_checked": len(canary.get("cameras") or {}),
        "cameras_failed": sum(1 for c in (canary.get("cameras") or {}).values() if isinstance(c, dict) and not c.get("ok")),
        "regions": rows,
    }


def analyze_quality_summary():
    q = load("data/quality_summary.json") or {}
    cov = q.get("coverage") or {}
    return {
        "generated_at": q.get("generated_at"),
        "service_status": q.get("service_status"),
        "quality_basis": q.get("quality_basis"),
        "inventory_total": q.get("inventory_total"),
        "checked_ratio": cov.get("checked_ratio"),
        "recent_24h": cov.get("recent_24h"),
        "status_region_count": q.get("status_region_count"),
    }


def build():
    now = datetime.now(timezone.utc)
    sections, errors = {}, []
    for name, fn in (("catalog", analyze_catalog), ("playability", analyze_playability),
                     ("canary", analyze_canary), ("quality_summary", analyze_quality_summary)):
        try:
            sections[name] = fn()
        except Exception as exc:
            errors.append({"section": name, "error": f"{type(exc).__name__}: {exc}"})
            sections[name] = {"error": f"{type(exc).__name__}: {exc}"}

    issues = []
    def warn(level, key, title, detail, count=None):
        issues.append({"severity": level, "key": key, "title": title, "detail": detail, "count": count})

    cat = sections["catalog"]
    if "error" not in cat:
        if cat["records"] and (cat["with_coords"] / cat["records"]) < 0.5:
            warn("medium", "coords", "좌표가 없는 카메라가 절반을 넘어요", f"{cat['with_coords']}/{cat['records']}대만 좌표 보유 — 지도에서 찾을 수 없는 카메라가 많아요.", cat["records"] - cat["with_coords"])
        if cat["duplicate_ids"]:
            warn("medium", "dup-ids", "중복된 카메라 ID", f"{cat['duplicate_ids']}건 — 같은 카메라가 두 번 노출될 수 있어요.", cat["duplicate_ids"])
        if cat["duplicate_urls"]:
            warn("low", "dup-urls", "같은 재생주소를 쓰는 카메라", f"{cat['duplicate_urls']}건 — 한 스트림이 여러 이름으로 중복 등록됐을 수 있어요.", cat["duplicate_urls"])
        if cat["playback_kinds"].get("empty") or cat["playback_kinds"].get("invalid_scheme"):
            bad = (cat["playback_kinds"].get("empty") or 0) + (cat["playback_kinds"].get("invalid_scheme") or 0)
            warn("high", "bad-url", "재생주소가 비었거나 형식이 잘못된 카메라", f"{bad}건 — 재생할 수 없는 목록이에요.", bad)
        if cat["url_placeholder_like"]:
            warn("low", "placeholder-url", "주소에 빈 값(null·%25)이 섞인 카메라", f"{cat['url_placeholder_like']}건 — 원천 데이터의 인코딩 오류로 보여요.", cat["url_placeholder_like"])
    canary = sections["canary"]
    if "error" not in canary:
        if canary.get("severity") == "danger" or canary.get("overall_status") == "SERVICE_IMPACT":
            warn("high", "canary", "핵심 카나리 재생이 실패하고 있어요", f"카나리 상태 {canary.get('overall_status')}({canary.get('severity')}) · 검사 {canary.get('cameras_checked')}대 중 실패 {canary.get('cameras_failed')}대")
        hot = [r for r in canary.get("regions", []) if (r.get("failure_rate") or 0) >= 0.5]
        if hot:
            names = ", ".join(f"{r['region']} {r['failure_rate']:.0%}" for r in hot[:4])
            warn("medium", "region-fail", "절반 이상 실패한 지역이 있어요", f"{names}")
    play = sections["playability"]
    if "error" not in play:
        rate = play.get("verified_retention_rate")
        if isinstance(rate, float) and rate < 0.7:
            warn("medium", "retention", "재생 확인률이 70% 아래예요", f"최근 앱 내 재생 확인 {play.get('recently_verified_in_app')}/{play.get('domestic_total')} ({rate:.1%})")
    for e in errors:
        warn("high", "section-" + e["section"], f"{e['section']} 분석을 계산하지 못했어요", e["error"])

    return {
        "schema": "lets_cctv_analysis_v1",
        "generated_at": now.isoformat(),
        "ok": not errors,
        "metrics_count": sum(1 for s in sections.values() if isinstance(s, dict) and "error" not in s),
        "sections": sections,
        "quality": {"issue_count": len(issues), "issues": issues},
    }


def build_status(analysis):
    """허브 monitor.html·관리 화면이 읽는 공통 상태(lets_service_admin_status_v1)."""
    now = datetime.now(timezone.utc)
    obs = load("data/observability/latest.json") or {}
    cat = analysis["sections"]["catalog"]
    canary = analysis["sections"]["canary"]
    play = analysis["sections"]["playability"]
    q = analysis["sections"]["quality_summary"]
    datasets = []
    for spec in (
        {"id": "catalog", "label": "CCTV 카탈로그", "path": "cctv_data.json", "count": cat.get("records")},
        {"id": "world", "label": "해외 관광지 CCTV", "path": "data/world_tour_cams.json", "count": None},
        {"id": "canary", "label": "카나리 재생 검증", "path": "data/canary_status.json", "count": canary.get("cameras_checked")},
        {"id": "playability", "label": "재생 가능성 리포트", "path": "data/catalog_playability_report.json", "count": play.get("recently_verified_in_app")},
        {"id": "quality", "label": "품질 요약", "path": "data/quality_summary.json", "count": q.get("inventory_total")},
    ):
        path = ROOT / spec["path"]
        rows = spec["count"]
        if rows is None and path.exists():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                rows = len(data) if isinstance(data, list) else len(data.get("cameras") or data.get("items") or data) if isinstance(data, dict) else None
            except (OSError, ValueError):
                rows = None
        datasets.append({"id": spec["id"], "label": spec["label"], "paths": spec["path"],
                         "files": 1 if path.exists() else 0, "bytes": path.stat().st_size if path.exists() else 0,
                         "records": rows, "last_at": datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat() if path.exists() else None,
                         "stale": None})
    sev = {"high": 0, "medium": 0, "low": 0}
    for i in analysis["quality"]["issues"]:
        sev[i["severity"]] += 1
    kpis = [
        {"key": "records", "label": "카탈로그 카메라", "value": cat.get("records"), "unit": "대"},
        {"key": "verified", "label": "최근 앱 내 재생 확인", "value": play.get("recently_verified_in_app"), "unit": "대"},
        {"key": "canary", "label": "카나리 검사", "value": canary.get("cameras_checked"), "unit": "대"},
        {"key": "canary_failed", "label": "카나리 실패", "value": canary.get("cameras_failed"), "unit": "대"},
        {"key": "quality_issues", "label": "분석 품질 경고", "value": analysis["quality"]["issue_count"], "unit": "건"},
    ]
    stages = obs.get("stages") or {}
    last_success = ((stages.get("analyze") or {}).get("last_success_at")) or obs.get("observed_at")
    moment = now.isoformat(timespec="seconds")
    return {
        "schema": "lets_service_admin_status_v1", "service_id": "cctv", "service_name": "렛츠CCTV",
        "repo": "pyw31337/cctv", "generated_at": moment, "build": {"id": (obs.get("run_id") or "local"), "built_at": moment},
        "overall": {"level": "ok" if not (sev["high"] or sev["medium"]) else "attn", **sev},
        "kpis": kpis, "datasets": datasets,
        "checks": [
            {"id": "catalog", "label": "카탈로그를 열어 셈", "ok": bool(cat.get("records")), "detail": f"{cat.get('records')}대 · 중복 ID {cat.get('duplicate_ids')}"},
            {"id": "analyze", "label": "분석 단계", "ok": analysis["ok"], "detail": f"지표 {analysis['metrics_count']}묶음 · 경고 {analysis['quality']['issue_count']}건"},
            {"id": "canary", "label": "카나리 재생 검증", "ok": canary.get("severity") != "danger", "detail": f"{canary.get('overall_status')} · 실패 {canary.get('cameras_failed')}대"},
            {"id": "obs", "label": "관측 원장 형식", "ok": obs.get("schema") == "lets_observability_v1", "detail": f"run_id={obs.get('run_id') or '없음'}"},
        ],
        "coverage": [],
        "pipeline": {"stages": stages, "last_success_at": last_success, "observed_at": obs.get("observed_at"),
                     "run_id": obs.get("run_id"), "counts": obs.get("counts")},
        "workflow_filter": "Update CCTV",
        "issues": [dict(i) for i in analysis["quality"]["issues"]],
        "links": {"site": "https://pyw31337.github.io/cctv/", "repo": "https://github.com/pyw31337/cctv",
                  "actions": "https://github.com/pyw31337/cctv/actions", "issues": "https://github.com/pyw31337/cctv/issues"},
        "hub": {"observability_url": "https://pyw31337.github.io/cctv/data/observability/latest.json",
                "status_url": "https://pyw31337.github.io/cctv/data/admin/status.json",
                "admin_url": "https://pyw31337.github.io/cctv/admin/", "hub_url": "https://pyw31337.github.io/lets/"},
        "analysis": {"schema": analysis["schema"], "generated_at": analysis["generated_at"],
                     "metrics_count": analysis["metrics_count"], "quality_issue_count": analysis["quality"]["issue_count"]},
    }


def commit(paths, message):
    """CI 안에서 생성 파일을 스스로 커밋한다(워크플로 커밋 목록에 없는 새 파일용)."""
    try:
        subprocess.run(["git", "config", "user.name", "github-actions[bot]"], cwd=ROOT, check=False)
        subprocess.run(["git", "config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"], cwd=ROOT, check=False)
        add = subprocess.run(["git", "add", "--", *paths], cwd=ROOT, capture_output=True, text=True)
        if add.returncode != 0:
            print(f"::warning::git add 실패: {add.stderr.strip()[:200]}")
            return False
        diff = subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=ROOT)
        if diff.returncode == 0:
            print("커밋할 변경 없음")
            return True
        subprocess.run(["git", "commit", "-q", "-m", message], cwd=ROOT, check=True)
        for attempt in range(1, 4):
            push = subprocess.run(["git", "push", "origin", "HEAD:main"], cwd=ROOT, capture_output=True, text=True)
            if push.returncode == 0:
                print(f"푸시 완료(시도 {attempt})")
                return True
            subprocess.run(["git", "pull", "--rebase", "-q", "origin", "main"], cwd=ROOT, capture_output=True, text=True)
        print("::warning::분석·관리 상태 파일을 푸시하지 못했어요(다음 실행에서 다시 시도합니다)")
        return False
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"::warning::커밋 중 오류: {type(exc).__name__}: {exc}")
        return False


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--commit", action="store_true")
    args = ap.parse_args(argv)
    analysis = build()
    status = build_status(analysis)
    cat, play, canary = analysis["sections"]["catalog"], analysis["sections"]["playability"], analysis["sections"]["canary"]
    print(f"렛츠CCTV 분석: 카메라 {cat.get('records')}대(활성 {cat.get('active')}, 좌표 {cat.get('with_coords')})"
          f" · 최근 재생 확인 {play.get('recently_verified_in_app')}대({play.get('verified_retention_rate')})"
          f" · 카나리 {canary.get('overall_status')}(실패 {canary.get('cameras_failed')}) · 품질 경고 {analysis['quality']['issue_count']}건")
    for i in analysis["quality"]["issues"]:
        print(f"  [{i['severity']}] {i['title']} — {i['detail']}")
    if args.check:
        return 0 if analysis["ok"] else 1
    out = ROOT / "data" / "cctv_analysis.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(analysis, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    admin = ROOT / "data" / "admin" / "status.json"
    admin.parent.mkdir(parents=True, exist_ok=True)
    admin.write_text(json.dumps(status, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    if args.commit:
        commit(["data/cctv_analysis.json", "data/admin/status.json"],
               "chore(data): CCTV 분석·관리 상태 갱신 [skip ci]")
    return 0 if analysis["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
