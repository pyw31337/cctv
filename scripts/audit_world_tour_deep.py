#!/usr/bin/env python3
"""Deep, browser-level playability audit for the World Tour directory.

The existing rotating audit only proves that an embed URL answers HTTP 200.
That says nothing about whether the embedded player actually starts a video:
many providers return an HTML shell that then shows "캠 점검 중", expired TLS
certificates, X-Frame-Options: DENY iframes, a still snapshot image, or a
click-to-play poster. This script opens every stream the way the app does
(same URL transformations, same HLS.js / iframe / <video> player) in headless
Chromium, records the media requests the player makes, and classifies each
camera as:

  video            : media segments / video frames were actually fetched
  video_after_tap  : playback started only after one centre tap
  image            : only snapshot/panorama images arrive (not a video feed)
  poster_only      : a poster image but no media (click-to-play or dead)
  frame_blocked    : browser refused the iframe (cert error / X-Frame-Options)
  dead             : HTTP error page / no resources from the embed origin
  unknown          : embed loaded but produced no media evidence

YouTube cameras are checked over HTTP (watch page player response) because
headless Chromium is refused by YouTube's bot heuristics; that check reports
playability, embed permission, and live status.

Usage:
  python scripts/audit_world_tour_deep.py --workers 4 --limit 40 --out data/world_tour_deep_audit.json
  python scripts/audit_world_tour_deep.py --write      # also rewrite item statuses
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import http.server
import json
import re
import socket
import sys
import tempfile
import threading
import time
import urllib.parse
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA_PATH = ROOT / 'data' / 'world_tour_cams.json'
DEFAULT_OUT = ROOT / 'data' / 'world_tour_deep_audit.json'
sys.path.insert(0, str(ROOT / 'scripts'))

HARNESS = """<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;background:#000;overflow:hidden}iframe,video{width:100vw;height:100vh;border:0;display:block}</style>
</head><body><div id="host"></div><script>
const p = new URLSearchParams(location.search);
const url = p.get('url');
const kind = p.get('kind') || 'iframe';
const host = document.getElementById('host');
if (kind === 'video') {
  const v = document.createElement('video');
  v.src = url; v.autoplay = true; v.muted = true; v.playsInline = true; v.controls = true;
  host.appendChild(v); window.__v = v;
  v.addEventListener('error', () => { window.__err = v.error && v.error.code; });
} else if (kind === 'hls') {
  const v = document.createElement('video');
  v.autoplay = true; v.muted = true; v.playsInline = true; v.controls = true;
  host.appendChild(v); window.__v = v;
  const s = document.createElement('script');
  s.src = 'https://cdn.jsdelivr.net/npm/hls.js@1';
  s.onload = () => {
    if (window.Hls && Hls.isSupported()) {
      const h = new Hls({ lowLatencyMode: true, maxBufferLength: 12 });
      window.__h = h;
      h.on(Hls.Events.ERROR, (_e, d) => { if (d && d.fatal) window.__herror = d.details || 'fatal'; });
      h.loadSource(url); h.attachMedia(v);
    } else { window.__herror = 'hls_unsupported'; }
  };
  s.onerror = () => { window.__herror = 'hls_js_load_failed'; };
  document.head.appendChild(s);
} else {
  const f = document.createElement('iframe');
  f.src = url;
  f.allow = 'autoplay; fullscreen; encrypted-media; picture-in-picture';
  f.allowFullscreen = true;
  host.appendChild(f); window.__f = f;
}
</script></body></html>
"""

MEDIA_RE = re.compile(
    r'(\.m3u8|\.ts(\?|$)|\.m4s(\?|$)|\.mp4(\?|$)|videoplayback|\.flv(\?|$)|\.webm(\?|$)|\.aac(\?|$)|/stream\.m3u8|\.mjpg)',
    re.I,
)
IMAGE_RE = re.compile(r'\.(jpe?g|png|webp)(\?|$)', re.I)
SNAPSHOT_HINT = re.compile(r'(snapshot|current|latest|live|poster|panorama|preview|thumb|cam[\-_]?\d*\.(jpe?g|png|webp))', re.I)
CDN_NOISE = re.compile(r'(cdn\.jsdelivr\.net|127\.0\.0\.1|localhost)')
YOUTUBE_EMBED_PARAMS = {
    'autoplay': '1', 'mute': '1', 'playsinline': '1', 'controls': '1',
    'rel': '0', 'enablejsapi': '1',
}


def utcnow() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


def load_items(path: Path = DATA_PATH) -> list[dict]:
    return json.loads(path.read_text(encoding='utf-8')).get('items', [])


def stream_kind(item: dict) -> tuple[str | None, str | None]:
    if item.get('videoId'):
        query = dict(YOUTUBE_EMBED_PARAMS)
        query['origin'] = 'http://127.0.0.1:8765'
        return 'iframe', f"https://www.youtube.com/embed/{item['videoId']}?{urllib.parse.urlencode(query)}"
    url = str(item.get('playUrl') or item.get('embedUrl') or '').strip()
    if not url:
        return None, None
    path = url.lower().split('?', 1)[0]
    if path.endswith('.m3u8'):
        return 'hls', url
    if path.endswith('.mp4'):
        return 'video', url
    return 'iframe', url


def classify_requests(requests: list[str]) -> dict:
    media = [u for u in requests if MEDIA_RE.search(u) and not CDN_NOISE.search(u)]
    images = [u for u in requests if IMAGE_RE.search(u) and not CDN_NOISE.search(u)]
    snapshot_images = [u for u in images if SNAPSHOT_HINT.search(urllib.parse.urlparse(u).path.rsplit('/', 1)[-1])]
    return {'media': media, 'images': images, 'snapshot_images': snapshot_images}


async def probe_page(browser_ctx, harness_url: str, kind: str, url: str, wait_ms: int = 7000) -> dict:
    page = await browser_ctx.new_page()
    requests: list[str] = []
    responses: list[dict] = []
    page.on('request', lambda r: requests.append(r.url))
    page.on('response', lambda r: responses.append({'url': r.url, 'status': r.status, 'type': r.headers.get('content-type', '')}))
    result: dict = {'kind': kind, 'url': url}
    try:
        await page.goto(harness_url, wait_until='domcontentloaded', timeout=25000)
    except Exception as error:  # noqa: BLE001
        result['class'] = 'dead'
        result['evidence'] = f'goto_error:{type(error).__name__}'
        await page.close()
        return result
    await page.wait_for_timeout(wait_ms)

    state = await page.evaluate("""() => {
      const v = window.__v;
      return {
        video: v ? { readyState: v.readyState, width: v.videoWidth, paused: v.paused,
                     currentTime: v.currentTime, error: window.__err || null } : null,
        hlsError: window.__herror || null,
        frames: Array.from(document.querySelectorAll('iframe')).map(f => ({ src: f.src })),
      };
    }""")
    frames = [f.url for f in page.frames]

    async def finish(cls: str, evidence: str, extra: dict | None = None) -> dict:
        result['class'] = cls
        result['evidence'] = evidence
        if extra:
            result.update(extra)
        await page.close()
        return result

    frame_error = any(f.startswith('chrome-error:') for f in frames)
    parts = classify_requests(requests)
    result['mediaRequests'] = parts['media'][:8]
    result['imageRequests'] = parts['images'][:8]
    result['httpErrors'] = [r for r in responses if r['status'] >= 400][:6]

    video = state.get('video')
    if video:
        if (video.get('readyState') or 0) >= 2 and (video.get('width') or 0) > 0:
            return await finish('video', f"video_ready_{video['readyState']}_w{video['width']}")
        if parts['media']:
            return await finish('video', 'media_segments_requested')
        if video.get('error') or state.get('hlsError'):
            return await finish('dead', f"video_error_{video.get('error') or state.get('hlsError')}")
        if parts['images'] and (parts['snapshot_images'] or len(parts['images']) >= 2):
            return await finish('image', 'image_feed_only')
        return await finish('dead', 'video_no_frames')

    if frame_error:
        return await finish('frame_blocked', 'iframe_chrome_error')
    if parts['media']:
        return await finish('video', 'iframe_media_requests')
    if parts['images']:
        cls = 'image' if parts['snapshot_images'] else 'poster_only'
        return await finish(cls, 'iframe_images_only')

    # One centre tap: some players (rtsp.me, twitch, nest) need it.
    try:
        await page.mouse.click(640, 360)
        await page.wait_for_timeout(6000)
        tapped = classify_requests(requests)
        if tapped['media']:
            return await finish('video_after_tap', 'media_after_centre_tap')
        if tapped['images'] and tapped['snapshot_images']:
            return await finish('image', 'image_after_centre_tap')
    except Exception:  # noqa: BLE001
        pass
    return await finish('unknown', 'no_media_evidence')


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args):  # noqa: D401
        pass


def start_harness_server(directory: str) -> tuple[http.server.HTTPServer, int]:
    with socket.socket() as sock:  # find a free port
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    handler = lambda *a, **kw: _QuietHandler(*a, directory=directory, **kw)  # noqa: E731
    server = http.server.HTTPServer(('127.0.0.1', port), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port


def youtube_check(item: dict) -> dict:
    try:
        import build_world_tour_cams as world  # noqa: WPS433
        play = world.youtube_playability(item.get('videoId'))
        status = str(play.get('status') or '').upper()
        live = bool(play.get('isLive'))
        embed_ok = play.get('playableInEmbed') is not False
        if status == 'OK' and embed_ok and live:
            cls, evidence = 'video', 'youtube_live_playable'
        elif status == 'OK' and embed_ok:
            cls, evidence = 'image', 'youtube_playable_not_live'
        else:
            cls, evidence = 'dead', f"youtube_{status.lower() or 'unknown'}"
        return {'class': cls, 'evidence': evidence, 'youtube': {
            'status': status, 'reason': play.get('reason'), 'isLive': live,
            'playableInEmbed': play.get('playableInEmbed'), 'title': play.get('title'),
        }}
    except Exception as error:  # noqa: BLE001
        return {'class': 'unknown', 'evidence': f'youtube_check_error:{type(error).__name__}'}


def run(items: list[dict], workers: int, wait_ms: int, offset: int, limit: int | None, out_path: Path | None = None) -> list[dict]:
    import asyncio
    from playwright.async_api import async_playwright  # noqa: WPS433

    selected = items[offset: offset + limit if limit else None]
    results: list[dict] = []
    with tempfile.TemporaryDirectory() as tmp:
        Path(tmp, 'harness.html').write_text(HARNESS, encoding='utf-8')
        server, port = start_harness_server(tmp)
        harness = f'http://127.0.0.1:{port}/harness.html'

        async def main_async() -> None:
            async with async_playwright() as pw:
                browser = await pw.chromium.launch(args=['--autoplay-policy=no-user-gesture-required'])
                ctx = await browser.new_context(viewport={'width': 1280, 'height': 720})
                sem = asyncio.Semaphore(max(1, workers))
                lock = asyncio.Lock()
                done = 0

                async def work(item: dict) -> dict:
                    started = time.time()
                    kind, url = stream_kind(item)
                    base = {'id': item.get('id'), 'title': item.get('title'),
                            'sourceType': item.get('sourceType'), 'checkedAt': utcnow()}
                    if not kind:
                        return {**base, 'class': 'dead', 'evidence': 'no_stream_url'}
                    async with sem:
                        if item.get('videoId'):
                            out = {**base, **(await asyncio.to_thread(youtube_check, item))}
                        else:
                            q = urllib.parse.urlencode({'kind': kind, 'url': url})
                            out = {**base, **await probe_page(ctx, f'{harness}?{q}', kind, url, wait_ms)}
                    out['elapsedMs'] = int((time.time() - started) * 1000)
                    nonlocal done
                    async with lock:
                        done += 1
                        print(f'[{done}/{len(selected)}] {out.get("id")} -> {out.get("class")} ({out.get("evidence")})', flush=True)
                        if out_path and done % 10 == 0:
                            merge_output(out_path, results + [out])
                    return out

                gathered = await asyncio.gather(*[work(item) for item in selected], return_exceptions=True)
                for item, record in zip(selected, gathered):
                    if isinstance(record, Exception):
                        results.append({'id': item.get('id'), 'sourceType': item.get('sourceType'),
                                        'class': 'unknown', 'evidence': f'probe_exception:{type(record).__name__}',
                                        'checkedAt': utcnow()})
                    else:
                        results.append(record)
                await browser.close()

        try:
            asyncio.run(main_async())
        finally:
            server.shutdown()
    return results


def summarize(results: list[dict]) -> dict:
    overall = Counter(r.get('class') for r in results)
    by_source: dict[str, Counter] = defaultdict(Counter)
    for record in results:
        by_source[str(record.get('sourceType') or 'unknown')][record.get('class')] += 1
    playable = [r for r in results if r.get('class') in {'video', 'video_after_tap'}]
    return {
        'checked': len(results),
        'classes': dict(overall),
        'playableVideo': len(playable),
        'bySource': {source: dict(counts) for source, counts in sorted(by_source.items())},
    }


def merge_output(path: Path, results: list[dict]) -> dict:
    existing: dict = {}
    if path.exists():
        try:
            existing = json.loads(path.read_text(encoding='utf-8'))
        except json.JSONDecodeError:
            existing = {}
    records = {str(r.get('id')): r for r in existing.get('results', []) if r.get('id')}
    for record in results:
        if record.get('id'):
            records[str(record['id'])] = record
    payload = {
        'generatedAt': utcnow(),
        'schema': 'world-tour-deep-audit-v1',
        'summary': summarize(list(records.values())),
        'results': sorted(records.values(), key=lambda r: str(r.get('id'))),
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    return payload


def write_status(items_path: Path, audit: dict) -> dict:
    payload = json.loads(items_path.read_text(encoding='utf-8'))
    records = {str(r.get('id')): r for r in audit.get('results', [])}
    updated = 0
    counts = Counter()
    for item in payload.get('items', []):
        record = records.get(str(item.get('id') or ''))
        if not record:
            continue
        cls = record.get('class') or 'unknown'
        counts[cls] += 1
        item['deepPlaybackClass'] = cls
        item['deepProbeStatus'] = record.get('evidence')
        item['deepCheckedAt'] = record.get('checkedAt')
        item['lastCheckedAt'] = str(record.get('checkedAt') or '')[:10] or item.get('lastCheckedAt')
        if cls in {'video', 'video_after_tap'}:
            item['playbackStatus'] = 'verified'
            item['sourceOnly'] = False
            item.pop('sourceOnlyReason', None)
            play = str(item.get('playUrl') or '').lower().split('?', 1)[0]
            item['directPlaybackStatus'] = (
                'youtube_embed_verified' if item.get('videoId') else
                'direct_hls' if play.endswith('.m3u8') else
                'direct_video' if play.endswith('.mp4') else
                'trusted_provider_embed'
            )
        elif cls == 'image':
            item['playbackStatus'] = 'source-only'
            item['sourceOnly'] = True
            item['sourceOnlyReason'] = 'image_feed_not_video'
            item['directPlaybackStatus'] = 'source_site_only'
        elif cls in {'poster_only', 'unknown'}:
            item['playbackStatus'] = 'source-only'
            item['sourceOnly'] = True
            item['sourceOnlyReason'] = f'no_live_video_evidence_{cls}'
            item['directPlaybackStatus'] = 'source_site_only'
        else:
            item['playbackStatus'] = 'unavailable'
            item['sourceOnly'] = True
            item['sourceOnlyReason'] = record.get('evidence') or cls
            item['directPlaybackStatus'] = 'source_site_only'
        updated += 1
    payload.setdefault('collectionMeta', {})['deepAudit'] = {
        'generatedAt': audit.get('generatedAt'),
        'checked': updated,
        'classes': dict(counts),
        'playableVideo': counts.get('video', 0) + counts.get('video_after_tap', 0),
    }
    payload['collectionMeta']['itemCount'] = len(payload.get('items', []))
    items_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    return {'updated': updated, 'classes': dict(counts)}


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', type=Path, default=DATA_PATH)
    parser.add_argument('--out', type=Path, default=DEFAULT_OUT)
    parser.add_argument('--workers', type=int, default=4)
    parser.add_argument('--wait-ms', type=int, default=7000)
    parser.add_argument('--offset', type=int, default=0)
    parser.add_argument('--limit', type=int, default=0)
    parser.add_argument('--ids', nargs='*')
    parser.add_argument('--write', action='store_true')
    parser.add_argument('--no-youtube', action='store_true', help='skip YouTube items (HTTP check)')
    args = parser.parse_args(argv)

    items = load_items(args.input)
    if args.no_youtube:
        items = [item for item in items if not item.get('videoId')]
    if args.ids:
        wanted = set(args.ids)
        items = [item for item in items if str(item.get('id')) in wanted]
    results = run(items, max(1, args.workers), args.wait_ms, max(0, args.offset), args.limit or None, args.out)
    audit = merge_output(args.out, results)
    print(json.dumps(audit.get('summary'), ensure_ascii=False, indent=2))
    if args.write:
        print(json.dumps(write_status(args.input, audit), ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
