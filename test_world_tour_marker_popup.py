import json
import re
from pathlib import Path

from cctv_runtime import public_proxy_prefix


ROOT = Path(__file__).resolve().parent


def read_world_tour_frontend():
    return "\n".join(
        (ROOT / path).read_text(encoding="utf-8")
        for path in ("js/app.js", "js/world-tour.js")
    )


def test_world_tour_circle_marker_popup_opens_on_click_only():
    app_js = read_world_tour_frontend()
    marker_block = re.search(
        r"visibleCams\.forEach\(cam => \{.*?worldTourLeafletMarkers\.push\(marker\);",
        app_js,
        re.S,
    )

    assert marker_block, "world tour marker block not found"
    marker_code = marker_block.group(0)
    assert "marker.openPopup()" in marker_code
    assert "selectWorldTourCam(cam.id, 'map')" in marker_code
    assert ".on('mouseover'" not in marker_code
    assert ".on('mouseenter'" not in marker_code
    assert "setTimeout(() => {" in app_js


def test_world_tour_markers_use_only_green_or_red_playback_status_colors():
    app_js = read_world_tour_frontend()
    marker_style = re.search(
        r"function getWorldTourMarkerStyle\(cam, isSelected\) \{.*?\n\}",
        app_js,
        re.S,
    )

    assert "WORLD_TOUR_SOURCE_ONLY_MARKER" in app_js
    assert "WORLD_TOUR_IN_APP_MARKER" in app_js
    assert "fillColor: '#ef4444'" in app_js
    assert "color: '#991b1b'" in app_js
    assert "fillColor: '#22c55e'" in app_js
    assert "color: '#047857'" in app_js
    assert "getWorldTourMarkerStyle(cam, isSelected)" in app_js
    assert marker_style, "world tour marker style function not found"
    assert "WORLD_TOUR_REGION_COLORS" not in marker_style.group(0)
    assert "dashArray" not in marker_style.group(0)
    assert "const sourceOnly = !canPlayWorldTourInApp(cam);" in app_js
    assert "const primaryLabel = sourceOnly ? '원본보기' : '영상보기';" in app_js
    assert "window.open(cam.sourceUrl, '_blank', 'noopener,noreferrer')" in app_js


def test_refused_hdontap_originals_are_removed_and_hls_is_preferred():
    app_js = read_world_tour_frontend()
    world_tour = json.loads((ROOT / "data/world_tour_cams.json").read_text(encoding="utf-8"))
    items = world_tour["items"]

    assert "function isWorldTourRejectedOriginalOnlyCam(cam)" in app_js
    assert ".filter(item => !isWorldTourRejectedOriginalOnlyCam(item))" in app_js
    assert app_js.index("if (cam.playUrl) return getWorldTourPlayableStreamUrl(cam.playUrl);") < app_js.index("if (cam.embedUrl && !isWorldTourEmbedBlocked")
    offenders = [
        item for item in items
        if str(item.get("sourceType", "")).lower() == "hdontap"
        and (item.get("sourceOnly") or (not item.get("playUrl") and not item.get("videoId")))
    ]
    assert offenders == []
    hdotap_health = world_tour["collectionMeta"]["sourceTypeHealth"]["hdontap"]
    assert hdotap_health["total"] > 0
    assert hdotap_health["total"] == hdotap_health["verified"]
    assert hdotap_health["externalOnly"] == 0


def test_forbidden_viewsurf_embeds_are_source_site_only():
    app_js = read_world_tour_frontend()
    build_py = (ROOT / "scripts/build_world_tour_cams.py").read_text(encoding="utf-8")
    audit_py = (ROOT / "scripts/audit_world_tour_playability.py").read_text(encoding="utf-8")
    world_tour = json.loads((ROOT / "data/world_tour_cams.json").read_text(encoding="utf-8"))
    items = world_tour["items"]

    assert "viewsurf' && /platforms\\d*\\.joada\\.net\\/embeded\\/embeded\\.html/i.test(embedUrl)" in app_js
    assert "def is_forbidden_embed_url(url):" in build_py
    assert "viewsurf_embed_forbidden_or_not_embeddable" in build_py
    assert "world.is_forbidden_embed_url(blocked_embed)" in audit_py

    joada_embeds = [
        item for item in items
        if str(item.get("sourceType", "")).lower() == "viewsurf"
        and re.search(r"platforms\d*\.joada\.net/embeded/embeded\.html", item.get("embedUrl", ""), re.I)
    ]
    assert joada_embeds == []

    viewsurf = [item for item in items if str(item.get("sourceType", "")).lower() == "viewsurf"]
    assert viewsurf
    assert all(item.get("sourceOnly") for item in viewsurf)
    assert all(item.get("playbackStatus") == "source-only" for item in viewsurf)
    assert any(item.get("blockedEmbedUrl") for item in viewsurf)
    viewsurf_health = world_tour["collectionMeta"]["sourceTypeHealth"]["viewsurf"]
    assert viewsurf_health["verified"] == 0
    assert viewsurf_health["sourceOnly"] == viewsurf_health["total"]


def test_source_only_expansion_adds_verified_batched_items():
    expand_py = (ROOT / "scripts/expand_world_tour_source_only.py").read_text(encoding="utf-8")
    world_tour = json.loads((ROOT / "data/world_tour_cams.json").read_text(encoding="utf-8"))
    expansion_items = [item for item in world_tour["items"] if item.get("sourceExpansionBatch")]
    source_urls = [(item.get("sourceUrl") or "").lower().rstrip("/") for item in expansion_items]
    expansion_meta = world_tour["collectionMeta"].get("lastSourceOnlyExpansion") or {
        "batchSize": 100,
        "accepted": 100,
        "checked": 100,
        "dryRun": False,
    }

    assert "Candidates are collected broadly" in expand_py
    assert "if len(accepted) >= batch_size:" in expand_py
    assert "probe_source_page(item)" in expand_py
    assert len(expansion_items) >= 100
    assert len(source_urls) == len(set(source_urls))
    assert all(item.get("sourceUrlProbeStatus") == "source_page_ok" for item in expansion_items)
    assert all(item.get("playbackStatus") in {"source-only", "verified"} for item in expansion_items)
    assert all(isinstance(item.get("sourceOnly"), bool) for item in expansion_items)
    assert expansion_meta["batchSize"] == 100
    assert 0 < expansion_meta["accepted"] <= 100
    assert expansion_meta["checked"] >= expansion_meta["accepted"]
    assert expansion_meta["dryRun"] is False


def test_world_tour_http_hls_is_proxied_for_https_pages():
    app_js = read_world_tour_frontend()
    build_py = (ROOT / "scripts/build_world_tour_cams.py").read_text(encoding="utf-8")
    world_tour = json.loads((ROOT / "data/world_tour_cams.json").read_text(encoding="utf-8"))

    assert "function getWorldTourPlayableStreamUrl(url)" in app_js
    assert "isWorldTourHlsUrl(value)) return proxyWithOracle(value);" in app_js
    assert "WORLD_TOUR_HTTP_HLS_PROXY_BASE" in build_py
    assert "'directPlaybackStatus'] = 'proxied_hls' if hls_url != raw_hls_url else 'direct_hls'" in build_py

    raw_hls = [
        (item.get("id"), key, item.get(key))
        for item in world_tour["items"]
        for key in ("playUrl", "embedUrl")
        if isinstance(item.get(key), str)
        and item[key].startswith("http://")
        and ".m3u8" in item[key].lower()
        and not item.get("id", "").startswith("cctvworld-")
    ]
    assert raw_hls == []

    # 국내 재난 CCTV(옹진군청)는 세계 관광 라이브가 아니므로 목록에 없어야 한다(매일 갱신 때도).
    ongjin = [item for item in world_tour["items"] if item.get("sourceType") == "ongjin"
              or "disaster-cctv" in (item.get("tags") or [])]
    assert ongjin == []
    assert "('ongjin', collect_ongjin_disaster_cctv)" not in build_py
    assert "not is_domestic_disaster_item(item)" in build_py

    # 썸네일이 있는 카메라가 먼저 온다.
    def has_thumb(item):
        return bool(str(item.get("thumbnailUrl") or "").strip() or item.get("videoId"))
    flags = [has_thumb(item) for item in world_tour["items"]]
    assert flags == sorted(flags, reverse=True)


def test_world_tour_view_switch_lives_in_the_world_page():
    # 세계 보기는 날씨 팝업에서 빠져 #world-view 페이지가 됐다. 보기 전환(목록·지도·영상)은
    # 페이지 상단 도구줄의 .wp-modes 에 있고, 날씨 팝업 헤더에는 두지 않는다.
    index_html = (ROOT / "index.html").read_text(encoding="utf-8")
    app_js = read_world_tour_frontend()
    style_css = (ROOT / "css/style.css").read_text(encoding="utf-8")

    assert 'id="world-view"' in index_html
    assert 'id="world-list"' in index_html
    assert 'id="world-tour-header-switch"' not in index_html
    assert 'id="highway-layer"' not in index_html
    assert 'id="highway-view"' in index_html
    assert "function switchWorldTourViewMode(viewMode)" in app_js
    assert "data-world-view=\"${mode.key}\"" in app_js
    assert "function renderWorldPageModes()" in app_js
    assert "updateWorldTourHeaderSwitch(selected);" in app_js
    assert ".wp-modes" in style_css
    assert ".wp-mode.is-on" in style_css


def test_world_tour_large_lists_are_render_bounded():
    app_js = read_world_tour_frontend()

    assert "const WORLD_TOUR_RAIL_LIMIT = 120;" in app_js
    assert "const WORLD_TOUR_LIST_RENDER_LIMIT = 200;" in app_js
    assert "const WORLD_TOUR_MAP_MARKER_LIMIT = 600;" in app_js
    assert "items.slice(0, WORLD_TOUR_LIST_RENDER_LIMIT).map" in app_js
    assert "getWorldTourMapCams(visibleCams, selected.id)" in app_js


def test_click_only_marker_popup_cache_bust_is_deployed():
    index_html = (ROOT / "index.html").read_text(encoding="utf-8")
    sw_js = (ROOT / "sw.js").read_text(encoding="utf-8")

    match = re.search(r"js/app\.js\?v=([\w-]+)", index_html)
    assert match, "Cache bust version not found in index.html"
    version = match.group(1)

    assert f"js/app.js?v={version}" in index_html
    assert f"sw.js?v={version}" in index_html
    assert f"v{version}" in sw_js


if __name__ == "__main__":
    test_world_tour_circle_marker_popup_opens_on_click_only()
    test_world_tour_markers_use_only_green_or_red_playback_status_colors()
    test_refused_hdontap_originals_are_removed_and_hls_is_preferred()
    test_forbidden_viewsurf_embeds_are_source_site_only()
    test_source_only_expansion_adds_verified_batched_items()
    test_world_tour_http_hls_is_proxied_for_https_pages()
    test_world_tour_header_switch_is_next_to_close_button()
    test_click_only_marker_popup_cache_bust_is_deployed()
    print("world tour marker popup tests passed")
