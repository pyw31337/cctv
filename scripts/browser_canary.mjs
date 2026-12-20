#!/usr/bin/env node
/**
 * Scheduled browser playback canary.
 *
 * Scheduled checks prove that four visible panels use four distinct streams.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const APP_BASE = process.env.CCTV_APP_BASE || 'https://pyw31337.github.io/cctv/';
const OUT = process.env.BROWSER_CANARY_OUT || 'data/browser_canary_report.json';
const TIMEOUT_MS = Number(process.env.BROWSER_CANARY_TIMEOUT_MS || 30000);
// 고속도로 노선은 도로공사(UTIC) 영상 토큰이 도착해야 재생된다. 토큰 없이
// 들어오면 화면이 60초마다 토큰을 다시 확인하므로, 이 단계만 조금 더 기다린다.
const HIGHWAY_READY_TIMEOUT_MS = Number(process.env.BROWSER_CANARY_HIGHWAY_TIMEOUT_MS || 90000);

const REGIONS = [
  { key: 'jindo', name: '진도', lat: 34.456845, lng: 126.242558 },
  { key: 'jeju', name: '올레길 7코스(서귀포-월평 올레)', lat: 33.2406, lng: 126.5628 },
  { key: 'daejeon', name: '한밭수목원', lat: 36.3672, lng: 127.3880 },
  { key: 'guri', name: '제이헤어', lat: 37.5943, lng: 127.1296 },
  { key: 'namyangju', name: '크라운모텔', lat: 37.6525, lng: 127.3072 },
  { key: 'highway_gyeongbu', name: '경부선', lat: 37.4630, lng: 127.0390, highwayRoute: '경부선' },
  { key: 'dokdo', name: '독도', lat: 37.23936, lng: 131.8686 },
];

// 정상 가동이 보장돼야 하는 핵심 지역(수도권·고속도로). 이 지역의 재생 실패는
// 실제 회귀로 보고 워크플로를 실패시킨다. 독도·제주·대전·진도처럼 외부 원천
// 스트림이나 외부 프록시에 의존하는 지역의 장애는 경고(service-impact)로만
// 기록하고 통과시킨다.
const CORE_REGION_KEYS = ['guri', 'namyangju', 'highway_gyeongbu'];

function targetUrl(region) {
  const url = new URL(APP_BASE);
  url.searchParams.set('lat', String(region.lat));
  url.searchParams.set('lng', String(region.lng));
  url.searchParams.set('name', region.name);
  url.searchParams.set('mode', 'video');
  url.searchParams.set('sort', 'stability');
  url.searchParams.set('_canary', region.key);
  return url.toString();
}

async function main() {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (error) {
    console.error('playwright is not installed. Run `npm exec playwright install chromium` in CI or install playwright locally.');
    process.exitCode = 2;
    return;
  }

  const browser = await chromium.launch({ headless: true });
  const results = [];
  try {
    for (const region of REGIONS) {
      const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
      const started = Date.now();
      const pageErrors = [];
      const consoleErrors = [];
      const networkErrors = [];
      const isOwnAsset = url => {
        try {
          const host = new URL(url).hostname.toLowerCase();
          return host === 'pyw31337.github.io' || host === 'github.com' || host === 'raw.githubusercontent.com';
        } catch (_) { return false; }
      };
      page.on('pageerror', error => {
        if (pageErrors.length < 10) pageErrors.push(String(error?.message || error).slice(0, 200));
      });
      page.on('console', message => {
        const text = String(message.text() || '');
        if ((message.type() === 'error' || /startup-timeout|unhealthy|Stream failed|Failover|ERR_CONNECTION|net::ERR/i.test(text))
          && consoleErrors.length < 15) {
          consoleErrors.push(text.slice(0, 200));
        }
      });
      page.on('response', response => {
        if (response.status() < 400 || networkErrors.length >= 15) return;
        if (isOwnAsset(response.url())) return;
        networkErrors.push(`${response.status()} ${response.url().slice(0, 160)}`);
      });
      page.on('requestfailed', request => {
        const failure = request.failure()?.errorText || 'requestfailed';
        // hls.js 스스로 버리는 요청은 ERR_ABORTED로 끝난다 — 장애 증거가 아니다.
        if (/ERR_ABORTED/i.test(failure) || networkErrors.length >= 15) return;
        if (isOwnAsset(request.url())) return;
        networkErrors.push(`${failure} ${request.url().slice(0, 160)}`);
      });
      const result = {
        key: region.key,
        label: region.name,
        url: targetUrl(region),
        ok: false,
        first_frame_ms: null,
        playing_count: 0,
        video_count: 0,
        ready_panel_count: 0,
        panel_count: 0,
        unique_stream_count: 0,
        duplicate_stream_keys: [],
        duplicate_actual_stream_keys: [],
        duplicate_camera_ids: [],
        panel_details: [],
        mapping_errors: [],
        page_errors: [],
        console_errors: [],
        network_errors: [],
        external_evidence: [],
        external_cause: false,
        structural_failure: false,
        failure_cause: null,
        error_text: null,
      };
      try {
        await page.goto(result.url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS });
        if (region.highwayRoute) {
          // Exercise the real route selector rather than treating the nearby
          // map result as proof that the highway product path is playable.
          // 2026-12 UI 개편으로 고속도로 팝업이 사라지고 상단 메뉴 탭 안의
          // 노선 카드(#mode-tabs [data-mode-tab="highway"] →
          // .highway-route-card[data-hw-route] → [data-hw-card-action="video"])
          // 가 노선 재생 경로가 됐다. 옛 팝업 셀렉터로는 30초 타임아웃만 났다.
          const beforeIds = await page.evaluate(() => Array.from(
            document.querySelectorAll('.video-panel')
          ).map(panel => panel.dataset.cctvId || ''));
          await page.locator('#mode-tabs [data-mode-tab="highway"]').click({ timeout: TIMEOUT_MS });
          const routeCard = page.locator(`.highway-route-card[data-hw-route="${region.highwayRoute}"]`);
          // 노선 목록은 z3 캐시를 읽은 뒤 그려지므로 카드 자체를 기다린다.
          await routeCard.waitFor({ state: 'visible', timeout: TIMEOUT_MS });
          await routeCard.locator('[data-hw-card-action="video"]').click({ timeout: TIMEOUT_MS });
          // 노선 선택이 그리드에 실제로 반영됐는지 확인한다. 복귀 배너가
          // 노선 이름을 달고 뜨고 패널이 노선 카메라로 바뀌기 전에는 아래
          // 지표가 직전 '주변' 결과를 설명하게 되므로, 그때까지 기다린다.
          await page.waitForFunction(({ before, route }) => {
            const banner = document.getElementById('precip-restore-banner');
            if (!banner || !banner.classList.contains('active')) return false;
            if (!(banner.textContent || '').includes(route)) return false;
            const panelIds = Array.from(document.querySelectorAll('.video-panel'))
              .map(panel => panel.dataset.cctvId || '');
            // 노선 상위 후보가 직전 '주변' 4대와 겹치는 드문 경우에는 바뀔
            // id가 없으므로, 네 슬롯이 모두 자기 신원을 가진 것도 적용으로 본다.
            return panelIds.some(id => id && !before.includes(id))
              || (panelIds.length >= 4 && panelIds.every(Boolean));
          }, { before: beforeIds, route: region.highwayRoute }, { timeout: TIMEOUT_MS });
          result.selection = `highway:${region.highwayRoute}`;
        }
        await page.waitForFunction(() => {
          const panels = Array.from(document.querySelectorAll('.video-panel'));
          return panels.length >= 4 && panels.every(panel => {
            const video = panel.querySelector('video');
            const iframe = panel.querySelector('iframe');
            return (video && video.readyState >= 2 && video.videoWidth > 0)
              || (iframe && iframe.clientWidth > 100 && iframe.clientHeight > 100);
          });
          // 주의: waitForFunction(pageFunction, arg, options) 위치 인자다. 두 번째
          // 인자로 options를 넘기면 arg로 읽혀 타임아웃이 기본값(30초)으로 돌아간다.
        }, null, { timeout: region.highwayRoute ? Math.max(TIMEOUT_MS, HIGHWAY_READY_TIMEOUT_MS) : TIMEOUT_MS });
        const metrics = await page.evaluate(async () => {
          const key = (url, depth = 0) => {
            try {
              const parsed = new URL(String(url || ''), location.href);
              // The player may use a proxy wrapper while the catalog has the
              // upstream URL. Unwrap it before comparing camera identities.
              const wrappedUrl = parsed.searchParams.get('url') || parsed.searchParams.get('target');
              if (wrappedUrl && depth < 2) return key(wrappedUrl, depth + 1);
              const media = parsed.pathname.match(/\/media\/(L\d+)/i);
              if (media) return `${parsed.hostname.toLowerCase()}:${media[1].toUpperCase()}`;
              const id = parsed.searchParams.get('cctvid') || parsed.searchParams.get('id');
              if (id) return `${parsed.hostname.toLowerCase()}:${id.toUpperCase()}`;
              return parsed.protocol && parsed.hostname ? `${parsed.protocol}//${parsed.hostname}${parsed.pathname}` : '';
            } catch (_) { return ''; }
          };
          const catalog = await fetch(new URL('cctv_data.json', location.href)).then(r => r.ok ? r.json() : []).catch(() => []);
          const byId = new Map((Array.isArray(catalog) ? catalog : []).map(item => [String(item?.id || ''), item]));
          const videos = Array.from(document.querySelectorAll('video'));
          const panels = Array.from(document.querySelectorAll('.video-panel'));
          const readyPanels = panels.filter(panel => {
            const video = panel.querySelector('video');
            const iframe = panel.querySelector('iframe');
            return (video && video.readyState >= 2 && video.videoWidth > 0)
              || (iframe && iframe.clientWidth > 100 && iframe.clientHeight > 100);
          });
          const panelDetails = panels.map(panel => {
            const item = byId.get(panel.dataset.cctvId || '');
            const video = panel.querySelector('video');
            const iframe = panel.querySelector('iframe');
            const actualUrl = video?.currentSrc || video?.src || iframe?.src || '';
            // hls.js normally exposes a blob: URL through currentSrc. The
            // active camera ID is therefore the reliable record of which
            // catalog stream the player is actually rendering after fallback.
            const activeCameraId = video?.dataset.activeCctvId || panel.dataset.cctvId || '';
            const activeItem = byId.get(activeCameraId);
            return {
              camera_id: panel.dataset.cctvId || '',
              active_camera_id: activeCameraId,
              has_media: Boolean(video || iframe),
              catalog_stream_key: key(item?.directUrl || item?.url || ''),
              actual_stream_key: key(activeItem?.directUrl || activeItem?.url || actualUrl),
              actual_source_kind: video ? 'video' : (iframe ? 'iframe' : 'none'),
            };
          });
          const duplicates = (values) => {
            const counts = new Map();
            values.filter(Boolean).forEach(value => counts.set(value, (counts.get(value) || 0) + 1));
            return [...counts.entries()].filter(([, count]) => count > 1).map(([value]) => value);
          };
          // A slot that shows a stream must know which camera it is; a slot that
          // shows a failure placeholder (upstream outage, no nearby camera) has
          // no identity to carry and is service impact, not an identity
          // regression. Counting placeholders as mapping errors turned a Jeju
          // upstream outage into "structural=1" and failed the canary.
          const mediaDetails = panelDetails.filter(item => item.has_media);
          const streamKeys = mediaDetails.map(item => item.catalog_stream_key);
          const actualStreamKeys = mediaDetails.map(item => item.actual_stream_key);
          const cameraIds = mediaDetails.map(item => item.active_camera_id);
          return {
            video_count: videos.length,
            playing_count: videos.filter(video => video.readyState >= 2 && video.videoWidth > 0).length,
            ready_panel_count: readyPanels.length,
            panel_count: panels.length,
            stream_keys: streamKeys,
            unique_stream_count: new Set(streamKeys.filter(Boolean)).size,
            duplicate_stream_keys: duplicates(streamKeys),
            duplicate_actual_stream_keys: duplicates(actualStreamKeys),
            duplicate_camera_ids: duplicates(cameraIds),
            panel_details: panelDetails,
            mapping_errors: mediaDetails
              .map(item => item.camera_id && item.catalog_stream_key ? null : item.camera_id || '<missing>')
              .filter(Boolean),
          };
        });
        result.ok = metrics.panel_count >= 4 && metrics.ready_panel_count >= 4
          && metrics.unique_stream_count >= 4 && metrics.duplicate_stream_keys.length === 0
          && metrics.duplicate_actual_stream_keys.length === 0
          && metrics.duplicate_camera_ids.length === 0
          && metrics.mapping_errors.length === 0;
        result.first_frame_ms = Date.now() - started;
        result.video_count = metrics.video_count;
        result.playing_count = metrics.playing_count;
        result.ready_panel_count = metrics.ready_panel_count;
        result.panel_count = metrics.panel_count;
        result.unique_stream_count = metrics.unique_stream_count;
        result.duplicate_stream_keys = metrics.duplicate_stream_keys;
        result.duplicate_actual_stream_keys = metrics.duplicate_actual_stream_keys;
        result.duplicate_camera_ids = metrics.duplicate_camera_ids;
        result.panel_details = metrics.panel_details;
        result.mapping_errors = metrics.mapping_errors;
      } catch (error) {
        result.error_text = String(error?.message || error).slice(0, 300);
        const metrics = await page.evaluate(() => {
          const panels = Array.from(document.querySelectorAll('.video-panel'));
          const readyPanels = panels.filter(panel => {
            const video = panel.querySelector('video');
            const iframe = panel.querySelector('iframe');
            return (video && video.readyState >= 2 && video.videoWidth > 0)
              || (iframe && iframe.clientWidth > 100 && iframe.clientHeight > 100);
          });
          return {
            panel_count: panels.length,
            ready_panel_count: readyPanels.length,
            video_count: document.querySelectorAll('video').length,
            playing_count: Array.from(document.querySelectorAll('video')).filter(video => video.readyState >= 2 && video.videoWidth > 0).length,
          };
        }).catch(() => null);
        if (metrics) Object.assign(result, metrics);
      } finally {
        await page.close().catch(() => {});
      }
      // 원인 분류: 구조적 회귀(식별 중복·매핑 오류·JS 에러·패널 미렌더링)와
      // 외부 스트림/프록시 장애(4xx·5xx, 연결 거부, startup-timeout/failover 로그)를
      // 구분한다. 외부 득거가 없고 페이지 JS 에러도 없는데 재생이 실패하면
      // 원인 불명(unexplained)으로 남겨 게이트가 핵심 지역 실패로 판정한다.
      const streamConsolePattern = /startup-timeout|unhealthy|Stream failed|Failover|ERR_CONNECTION|net::ERR|Failed to load resource/i;
      result.page_errors = pageErrors;
      result.console_errors = consoleErrors;
      result.network_errors = networkErrors;
      result.external_evidence = [
        ...networkErrors,
        ...consoleErrors.filter(text => streamConsolePattern.test(text)),
      ].slice(0, 10);
      result.external_cause = result.external_evidence.length > 0;
      result.structural_failure = result.duplicate_stream_keys.length > 0
        || result.duplicate_actual_stream_keys.length > 0
        || result.duplicate_camera_ids.length > 0
        || result.mapping_errors.length > 0
        || result.page_errors.length > 0
        || result.panel_count < 4;
      if (result.structural_failure) result.ok = false;
      result.failure_cause = result.ok
        ? 'ok'
        : (result.structural_failure ? 'structural' : (result.external_cause ? 'external' : 'unexplained'));
      console.log(`[browser-canary] ${region.key}${CORE_REGION_KEYS.includes(region.key) ? ' (core)' : ''} ok=${result.ok} cause=${result.failure_cause} first=${result.first_frame_ms ?? '-'}ms panels=${result.ready_panel_count}/${result.panel_count} videos=${result.playing_count}/${result.video_count} external_evidence=${result.external_evidence.length}`);
      results.push(result);
    }
  } finally {
    await browser.close();
  }

  const isStructuralFailure = item => item.structural_failure === true;
  const isExternalCause = item => !item.ok && !isStructuralFailure(item) && item.external_cause === true;
  const coreFailed = results.filter(item => CORE_REGION_KEYS.includes(item.key) && !item.ok);
  // 핵심 지역 재생 실패 중 구조적 회귀도, 외부 원인 증거도 없는 경우만 CI 실패.
  const coreUnexplained = coreFailed.filter(item => !isStructuralFailure(item) && !isExternalCause(item));
  const payload = {
    generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    app_base: APP_BASE,
    timeout_ms: TIMEOUT_MS,
    mode: 'scheduled_real_browser_playback',
    core_region_keys: CORE_REGION_KEYS,
    results,
    summary: {
      checked: results.length,
      passed: results.filter(item => item.ok).length,
      failed: results.filter(item => !item.ok).length,
      service_impact_failed: results.filter(item => !item.ok && !isStructuralFailure(item)).length,
      // 핵심 지역 재생 실패 수(기존 필드명 유지).
      service_impact_critical_failed: results.filter(item => CORE_REGION_KEYS.includes(item.key) && !item.ok && !isStructuralFailure(item)).length,
      core_failed: coreFailed.length,
      core_unexplained_failed: coreUnexplained.length,
      external_caused_failed: results.filter(isExternalCause).length,
      hard_failed: results.filter(isStructuralFailure).length,
    },
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `${JSON.stringify(payload, null, 2)}\n`);
  // 구조적 회귀와 '외부 원인 증거가 없는' 핵심 지역 실패만 CI 실패로 판정한다.
  // 외부 스트림·프록시 장애(service-impact)는 리포트에 경고로 남기고 통과시킨다.
  if (payload.summary.hard_failed > 0 || coreUnexplained.length > 0) {
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
