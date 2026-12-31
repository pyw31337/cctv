/**
 * Let's View - Main Application Logic
 * Clean Rewrite: State-Driven, Event Delegation
 */

/* LDS §32 (v5.9.0) — 공용 마이크로인터랙션 SDK(sdk/lds-motion.js) 로더 대기.
   lets-auth.js 가 비동기로 싣기 때문에 첫 상호작용 시점에 아직 없을 수 있어 50ms 간격으로 재시도한다. */
function whenMotion(fn, tries = 100) {
    (function tick(left) {
        if (window.LDSMotion) { try { fn(window.LDSMotion); } catch (e) { /* 화면을 막지 않는다 */ } return; }
        if (left <= 0) return;
        setTimeout(() => tick(left - 1), 50);
    })(tries);
}
/* LDS §32-2 그 자리에서 펩치기 — 영상 레이어를 열기 직전에 눌린 카드/항목을 기억한다 */
let _ldsLastClickTarget = null;
document.addEventListener('click', (e) => {
    _ldsLastClickTarget = e.target && e.target.closest
        ? e.target.closest('.video-panel, .search-result-item, .cctv-favorite-item, .wp-card, .world-tour-card, #highway-route-list button, #world-list button, .saved-section-body .search-result-item')
        : null;
}, true);

// === Z3 Cache (its.go.kr snapshot via Oracle first, static GitHub fallback) ===
let z3CacheData = null;
let _lastKnownBandwidth = null;
let z3CachePromise = null;
let z3CacheAgeMs = Infinity; // 캐시가 fetch된 이후 경과 시간 (ms)
let z3CacheFetchedAt = null;
let z3CacheSource = 'unknown';
let searchRequestToken = 0;
const RUNTIME_CONFIG = window.CCTV_RUNTIME_CONFIG || {};
// z3_cache 의 토큰 자체는 ktict 서버에서 매 호출마다 wmsAuthSign 을 새로 발급하므로
// 사실상 무기한 유효함이 실측됨. 60분 게이트는 strategy 1 을 거의 항상 무력화시켜
// playback이 strategy 2(URL 내장 토큰: 보통 수개월 묵은 데이터로 502) → strategy 3
// (Oracle /utic: 현재 hang) 으로 전부 떨어지는 원인이었음. → 24시간 으로 완화.
// The catalog is an emergency fallback only. Primary Z3 playback obtains a
// brand-new, short-lived HLS session from the resolver for every selection.
const Z3_CACHE_RELOAD_MS = 20 * 60 * 1000;
const Z3_CACHE_STALE_MS = 4 * 60 * 60 * 1000;
const Z3_RESOLVER_TIMEOUT_MS = 6500;
// Fix 2: "영상 주소를 준비하고 있습니다"가 무기한 멈추지 않게 하는 상한. 샤드는
// 1-7KB라 정상 회선에서는 수 초 안에 도착하고, 15초를 넘기면 실패 상태로
// 바꿔 재시도·대체 카메라 경로로 이어지게 한다.
const URL_PREPARE_TIMEOUT_MS = 15000;
// Fix 2: 노선 선택 시 스트림 번호 기준 중복 제거를 위해 URL을 먼저 받아
// 오는 상위 후보 수 (노선당 샤드 1-3개, 3초 상한으로 묶는다).
const GRID_URL_PREFETCH_COUNT = 12;
// Fix 2: 같은 이름의 카메라가 이 거리 안에 있으면 같은 물리 장면으로 본다
// (시흥영업소는 소스별 좌표가 ~110m까지 벌어져 있어 25m 지오 셀만으로는
// 같은 장면으로 묶이지 않았다).
const SAME_SCENE_PROXIMITY_KM = 0.15;
const CCTV_DATA_BUCKET_MS = 30 * 60 * 1000;
const HEALTH_STATUS_BUCKET_MS = 5 * 60 * 1000;
// Fast first paint: data/boot.json carries names/coordinates/status for every
// camera (~350KB gzip) instead of the 2MB core catalogue, and the per-camera
// stream URLs arrive in 0.08° geo shards only for the cameras about to play.
const BOOT_INDEX_URL = RUNTIME_CONFIG.bootIndexUrl || 'data/boot.json';
const URL_SHARD_DIR = RUNTIME_CONFIG.urlShardDir || 'data/urls/';
const BOOT_INDEX_CELL = 0.08; // must match GEO_CELL_SIZE and build_boot_index.py
const BOOT_INDEX_TIMEOUT_MS = 15000;
const URL_SHARD_TIMEOUT_MS = 8000;
const CORE_DATA_TIMEOUT_MS = 20000;
const HEALTH_STATUS_TIMEOUT_MS = 4000;
const HEALTH_STALE_MS = 2 * 60 * 60 * 1000;
const QUALITY_SUMMARY_STALE_MS = 2 * 60 * 60 * 1000;
const CANARY_STATUS_STALE_MS = 2 * 60 * 60 * 1000;
const CAMERA_FAILURE_RECENT_MS = 3 * 60 * 60 * 1000;
// Aggregated telemetry is valuable for ranking trends, but a camera marker
// must not stay red because of an old historical sample.
const CAMERA_QUALITY_DISPLAY_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const APP_BUILD_VERSION = RUNTIME_CONFIG.buildVersion || '20260901-playback1';
// hls.js(~152KB gzip)는 첫 화면에 필요 없다. 예전에는 index.html 의 <script defer> 가 모든
// 방문자에게 받아 boot.json·app.js 와 회선을 나눠 썼다. 이제 HLS 재생을 실제로 시작하는
// ensureHls() 한 번만 불러오고, 그 뒤에는 window.Hls 를 그대로 재사용한다(world-tour.js 도 사용).
const HLS_JS_URL = RUNTIME_CONFIG.hlsJsUrl || 'https://cdn.jsdelivr.net/npm/hls.js@1';
let _hlsLoadPromise = null;
function ensureHls() {
    if (window.Hls && typeof window.Hls.isSupported === 'function') return Promise.resolve(window.Hls);
    if (_hlsLoadPromise) return _hlsLoadPromise;
    _hlsLoadPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = HLS_JS_URL;
        script.async = true;
        script.onload = () => {
            if (window.Hls && typeof window.Hls.isSupported === 'function') {
                resolve(window.Hls);
            } else {
                _hlsLoadPromise = null;
                reject(new Error('hls.js loaded without window.Hls'));
            }
        };
        script.onerror = () => {
            _hlsLoadPromise = null;
            reject(new Error('hls.js failed to load'));
        };
        (document.head || document.documentElement).appendChild(script);
    });
    return _hlsLoadPromise;
}
window.__cctvEnsureHls = ensureHls;
// These constants were lost in a recent rebase and broke the map: every
// zoom_changed event called updateNearestCctvs → getCameraHealthMeta →
// getStoredPlaybackHealthTtl which referenced PLAYBACK_HEALTH_PROBLEM_TTL_MS
// throwing a ReferenceError. Once the listener throws, Kakao's internal
// tile-rendering pipeline never gets to redraw → blank map with only the
// kakaomap watermark visible.
const SERVICE_BANNER_VISIBLE_MS = 5000;
const PLAYBACK_HEALTH_STORAGE_KEY = 'cctv_playback_health_v1';
const PLAYBACK_HEALTH_SCHEMA_VERSION = 2;
const PLAYBACK_HEALTH_OK_TTL_MS = 15 * 60 * 1000;
const PLAYBACK_HEALTH_PROBLEM_TTL_MS = 45 * 60 * 1000;
const PLAYBACK_HEALTH_MAX_ENTRIES = 160;
// 비활성·404(확정 실패) 마커는 지도에 기본으로 숨긴다. 범례 토글 ON 이면 표시.
const SHOW_UNAVAILABLE_CAMERAS_STORAGE_KEY = 'cctv_show_unavailable_cameras';
const QUALITY_CONFIG = window.CCTV_QUALITY_CONFIG || RUNTIME_CONFIG.quality || {};
// Empty means the telemetry Worker is not deployed (see js/runtime-config.js);
// the quality summary then comes from the static snapshot only.
const QUALITY_TELEMETRY_ENDPOINT = QUALITY_CONFIG.telemetryEndpoint || RUNTIME_CONFIG.qualityTelemetryEndpoint || '';
const QUALITY_SUMMARY_URL = QUALITY_CONFIG.summaryUrl || RUNTIME_CONFIG.qualitySummaryUrl || '';
const QUALITY_SUMMARY_FALLBACK_URL = RUNTIME_CONFIG.qualitySummaryFallbackUrl || 'data/quality_summary.json';
const QUALITY_POLICY_FALLBACK_URL = RUNTIME_CONFIG.qualityPolicyFallbackUrl || 'data/quality_policy.json';
const DEFAULT_PROXY_BASES = Array.isArray(RUNTIME_CONFIG.proxyBases) && RUNTIME_CONFIG.proxyBases.length > 0
    ? RUNTIME_CONFIG.proxyBases
    : [
        'https://158.179.194.163.sslip.io',
        'https://cctv-proxy.pyw213.workers.dev'
    ];
const PROXY_BASES = Array.isArray(QUALITY_CONFIG.proxyBases) && QUALITY_CONFIG.proxyBases.length > 0
    ? QUALITY_CONFIG.proxyBases
          .map(base => String(base || '').trim().replace(/\/+$/, ''))
          .filter(Boolean)
    : DEFAULT_PROXY_BASES;
const ORACLE_CANDIDATES = [...new Set(PROXY_BASES.length > 0 ? PROXY_BASES : DEFAULT_PROXY_BASES)];
const PUBLIC_PROXY_BASE = (QUALITY_CONFIG.publicProxyBase || RUNTIME_CONFIG.publicProxyBase || ORACLE_CANDIDATES[0] || DEFAULT_PROXY_BASES[0]).replace(/\/+$/, '');
const WORKER_PROXY_BASE = (QUALITY_CONFIG.workerProxyBase || RUNTIME_CONFIG.workerProxyBase || ORACLE_CANDIDATES.find(base => base !== PUBLIC_PROXY_BASE) || DEFAULT_PROXY_BASES[1]).replace(/\/+$/, '');
function hostFromBase(base, fallback) {
    try {
        return new URL(base).host;
    } catch (_) {
        return fallback;
    }
}
const PUBLIC_PROXY_HOST = hostFromBase(PUBLIC_PROXY_BASE, '158.179.194.163.sslip.io');
const WORKER_PROXY_HOST = hostFromBase(WORKER_PROXY_BASE, 'cctv-proxy.pyw213.workers.dev');
const GITS_CLIP_REFRESH_MS = 5 * 60 * 1000;
const GITS_PROXY_BASE = (RUNTIME_CONFIG.gitsProxyBase || 'https://cctv-proxy-hoon-001.fly.dev').replace(/\/+$/, '');
const CANARY_STATUS_URL = QUALITY_CONFIG.canaryStatusUrl || RUNTIME_CONFIG.canaryStatusUrl || `${PUBLIC_PROXY_BASE}/canary-status`;
const CANARY_STATUS_FALLBACK_URL = RUNTIME_CONFIG.canaryStatusFallbackUrl || 'data/canary_status.json';
const WORLD_TOUR_DATA_URL = RUNTIME_CONFIG.worldTourDataUrl || `data/world_tour_cams.json?v=${APP_BUILD_VERSION}`;
const WORLD_TOUR_CHEVRON_LEFT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-chevron-left-icon lucide-chevron-left" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>';
const WORLD_TOUR_CHEVRON_RIGHT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-chevron-right-icon lucide-chevron-right" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
const WORLD_TOUR_LIST_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>';
const WORLD_TOUR_SEARCH_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/></svg>';
const WORLD_TOUR_VIDEO_OFF_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon icon-tabler icons-tabler-outline icon-tabler-video-off" aria-hidden="true"><path stroke="none" d="M0 0h24v24H0z" fill="none"/><path d="M3 3l18 18"/><path d="M15 11v-1l4.553 -2.276a1 1 0 0 1 1.447 .894v6.764a1 1 0 0 1 -.675 .946"/><path d="M10 6h3a2 2 0 0 1 2 2v3m0 4v1a2 2 0 0 1 -2 2h-8a2 2 0 0 1 -2 -2v-8a2 2 0 0 1 2 -2h1"/></svg>';
const SEARCH_VIDEO_SHARE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.59 13.51 15.42 17.49"/><path d="M15.41 6.51 8.59 10.49"/></svg>';
const QUALITY_SUMMARY_BUCKET_MS = 10 * 60 * 1000;
const CANARY_STATUS_BUCKET_MS = 10 * 60 * 1000;
const QUALITY_SUMMARY_TIMEOUT_MS = 1800;
const CANARY_STATUS_TIMEOUT_MS = 1600;
const QUALITY_TELEMETRY_SAMPLE_RATE = 0.35;
const QUALITY_TELEMETRY_DAILY_LIMIT = 20;
const QUALITY_TELEMETRY_QUEUE_LIMIT = 12;
const QUALITY_SLOW_FIRST_FRAME_MS = 8000;
const QUALITY_SORT_STORAGE_KEY = 'cctv_quality_sort_mode';
const TELEMETRY_SAMPLE_STORAGE_KEY = 'cctv_quality_sample_v1';
const TELEMETRY_DAILY_STORAGE_KEY = 'cctv_quality_daily_v1';
const WORLD_TOUR_FAVORITES_STORAGE_KEY = 'cctv_world_tour_favorites_v1';
const CCTV_FAVORITES_STORAGE_KEY = 'cctv_favorites_v1';
const NEAREST_RESULT_LIMIT = 100;
const MAP_MAX_OUT_LEVEL = 13; // 전국이 한 화면에 들어오는 축소 한계
const MAP_SINGLE_LEVEL = 3; // 이 레벨부터는 묶지 않고 카메라를 하나씩 보여 준다
// 멀리서는 숫자 묶음이 겹치지 않을 간격, 가까이서는 카메라 원(26px)이 겹칠 때만 묶는다.
const getMapClusterSpacing = level => (level >= 9 ? { cell: 76, gap: 58 } : { cell: 52, gap: 40 });
const PANEL_OPTION_LIMIT = 20;
const SEARCH_RESULT_LIMIT = 15;
const GEO_CELL_SIZE = 0.08;
const GEO_SEARCH_RING_LIMIT = 8;
const GEO_CANDIDATE_TARGET = 220;
const PLAYBACK_STARTUP_TIMEOUT_MS = 12000;
const JEJU_PLAYBACK_STARTUP_TIMEOUT_MS = 18000;
const PLAYBACK_STALL_TIMEOUT_MS = 9000;
const DAEJEON_MP4_STALL_RECOVERY_MS = 14000;
const DAEJEON_MP4_SEARCH_MINUTES = 45;
const STABLE_HLS_STARTUP_TIMEOUT_MS = 22000;
const STABLE_HLS_STALL_TIMEOUT_MS = 14000;
const MANUAL_RETRY_PRIMARY_ATTEMPTS = 2;
const MANUAL_RETRY_FALLBACK_RADIUS_KM = 18;
const STANDBY_FALLBACK_PROBE_TIMEOUT_MS = 4500;
const AUTO_FAILOVER_FALLBACK_WAIT_MS = 2800;
const FALLBACK_PROBE_CONCURRENCY = 4;
// Fix 4: 페일오버 세션 상한 — 시도마다 12초씩 더해지면 한 카메라에서
// 60초 넘게 "대체 영상 연결 중"만 보인다. 첫 시도 시작부터 잰 세션
// 시한을 넘기면 더는 백업·재시도·다른 카메라로 자동 이동하지 않고
// 정직한 실패 상태를 보여준다. 비제주 18초(1차 시도 12초 + 백업
// 6초), 제주 24초(1차 시도 18초 + 백업 6초).
const FAILOVER_SESSION_DEADLINE_MS = 18000;
const FAILOVER_SESSION_DEADLINE_JEJU_MS = 24000;
// Fix 4: 검색 상한 — 카카오 콜백에 타임아웃이 없어 SDK가 멈추면
// 검색 자체가 영원히 안 끝난다. 이 시간이 지나면 온 것만으로 낸다.
const SEARCH_TIMEOUT_MS = 6000;
const STABILITY_MODE_PRIMARY_TARGET = 4;
const STABILITY_MODE_EXPANDED_RADIUS_KM = 24;
const STABILITY_MODE_EMERGENCY_RADIUS_KM = 45;
const DYNAMIC_BACKUP_RADIUS_KM = 8;
// Providers record slightly different coordinates for the same pole (GITS/UTIC/SPATIC
// feeds of one intersection sit 0-52m apart around Cheonwang station).
const SAME_SCENE_BACKUP_RADIUS_KM = 0.08;
let _activeOracleIndex = 0;
try {
    const savedOracleIndex = sessionStorage.getItem('_activeOracleIndex');
    if (savedOracleIndex !== null) {
        const idx = parseInt(savedOracleIndex, 10);
        if (idx >= 0 && idx < ORACLE_CANDIDATES.length) {
            _activeOracleIndex = idx;
        }
    }
} catch (e) {}

function switchActiveOracle() {
    _activeOracleIndex = (_activeOracleIndex + 1) % ORACLE_CANDIDATES.length;
    console.warn(`[Proxy] Switched active proxy base to: ${ORACLE_CANDIDATES[_activeOracleIndex]}`);
    try {
        sessionStorage.setItem('_activeOracleIndex', String(_activeOracleIndex));
    } catch (e) {}
}

Object.defineProperty(window, 'ORACLE_BASE', {
    get: () => ORACLE_CANDIDATES[_activeOracleIndex],
    configurable: true
});

Object.defineProperty(window, 'ORACLE_PROXY_BASE', {
    get: () => `${window.ORACLE_BASE}/proxy`,
    configurable: true
});

Object.defineProperty(window, 'JEJU_PROXY_BASE', {
    get: () => `${PUBLIC_PROXY_BASE}/jeju`,
    configurable: true
});

Object.defineProperty(window, 'KB_PROXY_BASE', {
    get: () => `${PUBLIC_PROXY_BASE}/kb`,
    configurable: true
});

Object.defineProperty(window, 'LIVE_HEALTH_STATUS_URL', {
    get: () => QUALITY_CONFIG.healthStatusUrl || `${PUBLIC_PROXY_BASE}/health-status`,
    configurable: true
});
const DEFAULT_QUALITY_SORT_MODE = 'nearest';
const QUALITY_SORT_MODES = ['nearest', 'urban', 'traffic', 'stability'];
const QUALITY_SORT_LABELS = {
    nearest: '가까운순',
    urban: '시내우선',
    traffic: '교통우선',
    stability: '안정우선'
};
const SEARCH_HISTORY_PANEL_ITEM_LIMIT = 4;
const WORLD_TOUR_FAVORITE_REGION = 'Favorite';
const WORLD_TOUR_REGIONS = ['All', 'North America', 'Europe', 'Asia', 'Oceania', 'South America', 'Africa'];
const WORLD_TOUR_STAR_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-star-icon lucide-star"><path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/></svg>';
const WORLD_TOUR_REGION_LABELS = {
    All: '전체',
    Favorite: '즐겨찾기',
    'North America': '미주',
    Europe: '유럽',
    Asia: '아시아',
    Oceania: '오세아니아',
    'South America': '중남미',
    Africa: '아프리카'
};
const WORLD_TOUR_REGION_COLORS = {
    'North America': '#38bdf8',
    Europe: '#a78bfa',
    Asia: '#34d399',
    Oceania: '#22d3ee',
    'South America': '#f59e0b',
    Africa: '#fb7185'
};
// 데이터의 country 값은 영문 그대로 두고, 화면에는 한글 이름을 쓴다.
const WORLD_TOUR_COUNTRY_LABELS = {
    'United States': '미국', 'Switzerland': '스위스', 'Austria': '오스트리아', 'Germany': '독일',
    'Italy': '이탈리아', 'Canada': '캐나다', 'Slovakia': '슬로바키아', 'Czech Republic': '체코',
    'United Kingdom': '영국', 'South Korea': '대한민국', 'Spain': '스페인', 'Sweden': '스웨덴',
    'Poland': '폴란드', 'Croatia': '크로아티아', 'Slovenia': '슬로베니아', 'Iceland': '아이슬란드',
    'Bulgaria': '불가리아', 'Brazil': '브라질', 'Greece': '그리스', 'France': '프랑스',
    'New Zealand': '뉴질랜드', 'Israel': '이스라엘', 'Turks and Caicos Islands': '터크스케이커스',
    'Ireland': '아일랜드', 'Andorra': '안도라', 'Norway': '노르웨이', 'Romania': '루마니아',
    'Japan': '일본', 'San Marino': '산마리노', 'Bahamas': '바하마', 'Curaçao': '퀴라소',
    'Malta': '몰타', 'United Arab Emirates': '아랍에미리트', 'Mexico': '멕시코', 'Malaysia': '말레이시아'
};
function getWorldTourCountryLabel(country) {
    const key = String(country || '').trim();
    return WORLD_TOUR_COUNTRY_LABELS[key] || key;
}
const WORLD_TOUR_SOURCE_ONLY_MARKER = {
    color: '#991b1b',
    fillColor: '#ef4444',
    selectedColor: '#fff1f2',
    selectedFillColor: '#f43f5e'
};
const WORLD_TOUR_WARNING_MARKER = {
    color: '#b45309',
    fillColor: '#f59e0b',
    selectedColor: '#fffbeb',
    selectedFillColor: '#f59e0b'
};
const WORLD_TOUR_IN_APP_MARKER = {
    color: '#047857',
    fillColor: '#22c55e',
    selectedColor: '#ecfeff',
    selectedFillColor: '#22c55e'
};

const WORLD_TOUR_SOURCE_LABELS = {
    earthcam: 'EarthCam',
    skyline: 'Skyline',
    webcamtaxi: 'Webcamtaxi',
    worldcam: 'WorldCam',
    baltic: 'Baltic Live Cam',
    windy: 'Windy Webcams',
    livebeaches: 'Live Beaches',
    camscape: 'Camscape',
    explore: 'Explore.org',
    whatsupcams: "What's Up Cam",
    bergfex: 'Bergfex',
    feratel: 'feratel',
    hdontap: 'HDOnTap',
    roundshot: 'Roundshot',
    twlivecam: 'TW Live CAM',
    worldcamlive: 'WorldCam.Live',
    liveworldwebcams: 'Live World Webcams',
    webcamhopper: 'Webcam Hopper',
    worldcamtv: 'WorldCam.tv',
    livecamcroatia: 'LiveCamCroatia',
    openwebcamdb: 'OpenWebcamDB',
    alertcalifornia: 'ALERTCalifornia',
    wetter: 'wetter.com',
    panoramask: 'Panorama.sk',
    idokep: 'Idokep',
    ptztv: 'PTZtv',
    railcam: 'Railcam',
    railcamuk: 'Railcam UK',
    airportwebcams: 'AirportWebcams.net',
    viewsurf: 'ViewSurf',
    panomax: 'Panomax',
    webcamsdemexico: 'Webcams de Mexico',
    climaaovivo: 'Clima Ao Vivo',
    hktraffic: 'HK Transport',
    usgsvolcano: 'USGS Volcano',
    aurorainfo: 'AuroraInfo',
    nswtraffic: 'NSW Live Traffic',
    dctraffic: 'Open Data DC',
    africam: 'Africam',
    weatherbug: 'WeatherBug',
    surfline: 'Surfline',
    japanwebcams: 'Japan Webcams',
    publictraffic: 'Public Traffic',
    spacecam: 'Space Cams',
    animalcam: 'Animal Cams',
    golfcam: 'Golf Cams',
    cctvworld: 'CCTV World',
    ongjin: '옹진군 재난 CCTV',
    tabi: 'TabiCam',
    webcamera24: 'WebCamera24',
    'youtube-search': 'YouTube Search',
    youtube: 'YouTube',
    external: 'External'
};
const URBAN_CONTEXT_PATTERN = /(시청|구청|군청|읍사무소|면사무소|동부출장소|행정복지|주민센터|세무서|법원|경찰서|소방서|보건소|사거리|삼거리|네거리|교차로|로터리|터미널|역|아파트|시장|학교|초교|초등|중학교|고교|병원|마트|상가|대로변|단지내|시내|중앙|읍내)/;
const OUTSKIRT_CONTEXT_PATTERN = /(고속|고속도로|서울양양선|수도권제|순환선|도시고속|자동차전용|국도|지방도|IC|JC|TG|영업소|터널|램프|휴게소|졸음쉼터|분기점|진입로|외부|하이패스|대교|교량|고가도로|외곽|삼패|팔당|시외|시계)/i;
const TRAFFIC_CONTEXT_PATTERN = /(고속|고속도로|도시고속|자동차전용|국도|지방도|IC|JC|TG|영업소|나들목|분기점|램프|터널|휴게소|졸음쉼터|하이패스|외곽|순환|우회|간선|산업도로|대교|교량|지하차도|고가도로)/i;
const SCENIC_CONTEXT_PATTERN = /(해변|해안|항구|포구|전망|공원|오름|산책|관광|해수욕장|방파제|등대|섬|계곡|정자|캠핑|휴양|하천|강변|왕숙천|중랑천|탄천|한강|호수)/;
const BLOCKED_YOUTUBE_VIDEO_IDS = new Set([
    'bKcdTWp6akg', // [YouTube] 대전 엑스포 한빛광장: owner-side private video.
    '5uZa3-RMFos', // Sydney Harbour: owner disabled playback on external embeds.
    'DSgn-lTHJzM', // 서울역 광장: YouTube player reports that the live stream recording is unavailable.
    '6YP6EYc0vhc', // 후지산 (구버전 비공개 스트림)
    '8H3nRCFVR6Y', // 도쿄 라이브 (비공개 스트림)
    'hboDcda_M7s', // Houston Hobby Airport (401)
    'YkKGantlWH0', // Eiffel Tower Paris (401)
    'F5hPeFy1Ks4', // Milwaukee Mitchell Airport (401)
    'h2FVG5sDNQ4', // Tallinn Airport (401)
    'AD4-Z-ONsIc', // Mt Everest Panorama (401)
    'U3UNqjaB_zI', // Isle of Wight Ferry (401)
    'A6R81wOlQqs', // Malaga Airport (401)
    'MIqyo1e1Uug', // Barra do Garças Traffic (403)
    'o0-jcnbgJaE', // Circus Maximus (401)
    'SFoS6nBL138', // Peggy's Cove Lighthouse (401)
    'MUWjOucOeUc', // Montenegro Panoramic (404)
    'zmv6NPLg91U'  // Eiffel Tower (401)
]);

// === Source metadata (label + accent color for dot/badge) ===
const SOURCE_META = {
    SPATIC: { label: '서울교통정보', color: '#3b82f6' },
    TOPIS: { label: 'TOPIS', color: '#2563eb' },
    UTIC: { label: 'UTIC', color: '#60a5fa' },
    UTIC_DIRECT: { label: 'UTIC 직접영상', color: '#93c5fd' },
    UTIC_LEGACY: { label: 'UTIC 구형', color: '#93c5fd' },
    UTIC_Z3: { label: 'UTIC 국도', color: '#93c5fd' },
    NTIC: { label: '고속도로', color: '#0ea5e9' },
    BUSAN_ITS: { label: '부산 ITS', color: '#06b6d4' },
    INCHEON_ITS: { label: '인천 ITS', color: '#14b8a6' },
    DAEGU: { label: '대구', color: '#a855f7' },
    GWANGJU: { label: '광주', color: '#f97316' },
    ULSAN: { label: '울산', color: '#22c55e' },
    SEJONG: { label: '세종', color: '#eab308' },
    GANGWON: { label: '강원', color: '#10b981' },
    GITS: { label: '경기 ITS', color: '#0d9488' },
    GOYANG: { label: '고양', color: '#0d9488' },
    PAJU: { label: '파주', color: '#0d9488' },
    JEJU: { label: '제주', color: '#ec4899' },
    NOWJEJU: { label: '나우제주', color: '#f472b6' },
    KBS: { label: 'KBS', color: '#ef4444' },
    KNPS: { label: '국립공원', color: '#16a34a' },
    GIGAEYES: { label: '기가아이즈', color: '#84cc16' },
    YOUTUBE: { label: 'YouTube', color: '#dc2626' },
    YT_CUSTOM: { label: 'YouTube', color: '#dc2626' },
    YT: { label: 'YouTube', color: '#dc2626' },
    ICITS: { label: '인천도시공사', color: '#0ea5e9' },
    UNKNOWN: { label: '기타', color: '#cbd5e1' }
};

function getSourceMeta(cctv) {
    if (!cctv) return SOURCE_META.UNKNOWN;
    const key = (cctv.source || '').toUpperCase();
    return SOURCE_META[key] || { label: cctv.source || '기타', color: '#cbd5e1' };
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[char]));
}

// Catalog status codes (cctv_data.json / boot.json) -> Korean labels for the screen.
// The raw code stays on the record for filtering/health logic; only display text is mapped.
const CCTV_STATUS_LABELS = {
    active: '운영 중',
    manual_check: '점검 필요',
    disabled: '운영 중지',
    maintenance: '점검 중'
};

function getCctvStatusLabel(cctvOrStatus) {
    const raw = cctvOrStatus && typeof cctvOrStatus === 'object' ? cctvOrStatus.status : cctvOrStatus;
    const key = String(raw || '').trim().toLowerCase();
    if (!key) return '';
    return CCTV_STATUS_LABELS[key] || '상태 미확인';
}

// Leading "[국도5] "-style tags in a CCTV name are route/section metadata, not part of the
// point name. Split them off for display only — the raw cctv.name stays intact so search,
// source filtering, dedupe and highway lookups keep matching the catalog string.
// e.g. "[국도5] 서울 홍제IC" => badges: ["국도5"], main: "서울 홍제IC"
//      "[경부선][부산] 대전터널(부산외부1)" => badges: ["경부선","부산"], main: "대전터널", direction: "부산외부1"
const CCTV_NAME_SOURCE_TAGS = /^(?:spatic|youtube|nowjeju)$/i;

// Parse a CCTV name into a main location label and a direction hint.
// e.g. "백양터널(모라방향입구)" => { main: "백양터널", direction: "모라방향입구" }
function parseCctvLabel(rawName) {
    const full = String(rawName || '').trim();
    if (!full) return { badges: [], badge: '', main: 'CCTV', direction: '', full: '' };
    const badges = [];
    let rest = full;
    for (let i = 0; i < 3; i += 1) {
        const prefixMatch = rest.match(/^\[([^\[\]]{1,40})\]\s*(.+)$/);
        if (!prefixMatch) break;
        const tag = prefixMatch[1].trim();
        if (!tag || CCTV_NAME_SOURCE_TAGS.test(tag)) break;
        if (badges[badges.length - 1] !== tag) badges.push(tag);
        rest = prefixMatch[2].trim();
    }
    const name = rest || full;
    const match = name.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
    if (match && match[2]) {
        return { badges, badge: badges[0] || '', main: match[1].trim() || name, direction: match[2].trim(), full };
    }
    return { badges, badge: badges[0] || '', main: name, direction: '', full };
}

function renderCctvRouteBadgesHtml(parsed) {
    if (!parsed || !Array.isArray(parsed.badges) || !parsed.badges.length) return '';
    return parsed.badges
        .map((tag, index) => `<span class="cctv-route-badge${index > 0 ? ' is-secondary' : ''}">${escapeHtml(tag)}</span>`)
        .join('');
}

function renderCctvDisplayNameHtml(rawName) {
    const parsed = parseCctvLabel(rawName);
    const direction = parsed.direction ? ` (${escapeHtml(parsed.direction)})` : '';
    return `${renderCctvRouteBadgesHtml(parsed)}${escapeHtml(parsed.main)}${direction}`;
}

function appendCctvBadgeNodes(container, parsed) {
    if (!container || !parsed || !Array.isArray(parsed.badges)) return;
    parsed.badges.forEach((tag, index) => {
        const badge = document.createElement('span');
        badge.className = `cctv-route-badge${index > 0 ? ' is-secondary' : ''}`;
        badge.textContent = tag;
        container.append(badge);
    });
}

const REGION_LABELS = {
    BUSAN: '부산',
    CCTVWORLD: 'CCTV월드',
    CHUNGJU: '충주',
    DAEGU: '대구',
    DAEJEON: '대전',
    FITIC: 'FITIC',
    GANGWON: '강원',
    GGEX: 'GGEX',
    GIGAEYES: '기가아이즈',
    GITS: '경기 ITS',
    GOYANG: '고양',
    GWANGJU: '광주',
    ICITS: '인천도시공사',
    INCHEON: '인천',
    JEJU: '제주',
    KBS: 'KBS',
    KNPS: '국립공원',
    NOWJEJU: '나우제주',
    NTIC: '고속도로',
    PAJU: '파주',
    SEJONG: '세종',
    SPATIC: '서울교통정보',
    TOPIS: 'TOPIS',
    TRENDWORLD: '트렌드월드',
    ULLEUNG: '울릉',
    ULSAN: '울산',
    UTIC: 'UTIC',
    UTIC_DIRECT: 'UTIC 직접영상',
    UTIC_LEGACY: 'UTIC 구형',
    UTIC_Z3: 'UTIC 국도',
    YT: 'YouTube'
};

const REGION_ALIASES = {
    BUSAN_ITS: 'BUSAN',
    DAEGU: 'DAEGU',
    GANGWON: 'GANGWON',
    GIGAEYES: 'GIGAEYES',
    GITS: 'GITS',
    GOYANG: 'GOYANG',
    GWANGJU: 'GWANGJU',
    ICITS: 'ICITS',
    INCHEON_ITS: 'INCHEON',
    JEJU: 'JEJU',
    KBS: 'KBS',
    KNPS: 'KNPS',
    NOWJEJU: 'NOWJEJU',
    NTIC: 'NTIC',
    SEJONG: 'SEJONG',
    SPATIC: 'SPATIC',
    TOPIS: 'TOPIS',
    TRENDWORLD: 'TRENDWORLD',
    ULLEUNG: 'ULLEUNG',
    ULSAN: 'ULSAN',
    YOUTUBE: 'YT',
    YT_CUSTOM: 'YT'
};

const SOURCE_QUALITY_SCORES = {
    TOPIS: 0.92,
    BUSAN_ITS: 0.9,
    DAEGU: 0.89,
    SPATIC: 0.89,
    GITS: 0.87,
    INCHEON_ITS: 0.86,
    GANGWON: 0.83,
    KBS: 0.82,
    NOWJEJU: 0.8,
    JEJU: 0.91,
    NTIC: 0.78,
    UTIC: 0.7,
    YOUTUBE: 0.96,
    YT_CUSTOM: 0.96
};

async function loadZ3Cache(force = false) {
    if (force) {
        z3CacheData = null;
        z3CachePromise = null;
    }
    if (z3CacheData) return z3CacheData;
    if (z3CachePromise) return z3CachePromise;
    const cacheBucket = Math.floor(Date.now() / 1800000);
    // The server snapshot is preferred because it can be refreshed independently.
    // This remains a fallback for the per-camera resolver below, never a reason to
    // delay issuing a fresh HLS session for the camera the visitor selected.
    const urls = [
        `${ORACLE_BASE}/z3-cache.json?v=${APP_BUILD_VERSION}&t=${cacheBucket}`,
        `data/z3_cache.json?v=${APP_BUILD_VERSION}&t=${cacheBucket}`
    ];

    z3CachePromise = (async () => {
        let staleCandidate = null;
        const adoptCacheCandidate = (candidate) => {
            z3CacheData = candidate.data;
            z3CacheFetchedAt = candidate.fetched;
            z3CacheSource = candidate.source;
            z3CacheAgeMs = candidate.ageMs;
        };

        for (const url of urls) {
            try {
                const json = await fetchJsonWithTimeout(url, 1800);
                const data = json.data || json;
                if (!data || Object.keys(data).length === 0) throw new Error('empty z3 cache');

                const candidate = {
                    data,
                    fetched: json.fetched || null,
                    source: json.source || (url.includes('/z3-cache.json') ? 'oracle' : 'static'),
                    ageMs: json.fetched ? Date.now() - new Date(json.fetched).getTime() : Infinity
                };
                const count = Object.keys(candidate.data).length;
                const ageMin = Math.round(candidate.ageMs / 60000);
                console.log(`[Z3] Cache candidate ${candidate.source}: ${count} entries (fetched: ${candidate.fetched}, age: ${ageMin}min)`);
                if (candidate.ageMs > Z3_CACHE_STALE_MS) {
                    console.warn(`[Z3] Cache candidate ${candidate.source} is ${ageMin}min old — checking next candidate`);
                    staleCandidate = staleCandidate || candidate;
                    continue;
                }
                adoptCacheCandidate(candidate);
                console.log(`[Z3] Cache loaded from ${z3CacheSource}: ${count} entries`);
                return z3CacheData;
            } catch (error) {
                console.warn('[Z3] Cache load skipped:', url, error.message || error);
            }
        }

        if (staleCandidate) {
            adoptCacheCandidate(staleCandidate);
            const count = Object.keys(z3CacheData).length;
            const ageMin = Math.round(z3CacheAgeMs / 60000);
            console.warn(`[Z3] Only stale cache is available from ${z3CacheSource}: ${count} entries (age: ${ageMin}min)`);
            return z3CacheData;
        }

        z3CachePromise = null; // allow retry
        z3CacheData = {};
        z3CacheAgeMs = Infinity;
        z3CacheFetchedAt = null;
        z3CacheSource = 'unavailable';
        return z3CacheData;
    })();
    return z3CachePromise;
}
async function fetchWithDeadline(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { cache: 'no-store', redirect: 'follow', signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function getZ3StreamUrl(cctvip) {
    // A long-lived page must not keep using its launch-time token map after
    // the background refresher has published a newer snapshot.
    const cache = await loadZ3Cache(z3CacheAgeMs > Z3_CACHE_RELOAD_MS);
    // 캐시가 너무 오래됐으면 만료된 토큰 사용 안 함
    if (z3CacheAgeMs > Z3_CACHE_STALE_MS) return null;
    const rawUrl = cache[String(cctvip)];
    if (!rawUrl) return null;
    // 토큰 URL 원형 유지 (http:// 그대로) — /z3가 redirect 체인 해결 후 master m3u8 반환
    let tokenUrl = rawUrl.startsWith('//') ? 'http:' + rawUrl : rawUrl;
    return `${WORKER_PROXY_BASE}/z3?url=${encodeURIComponent(tokenUrl)}`;
}

function proxyWithOracle(targetUrl) {
    return `${ORACLE_PROXY_BASE}?url=${encodeURIComponent(targetUrl)}`;
}

function normalizeResolvedZ3StreamUrl(streamUrl) {
    if (!streamUrl) return streamUrl;

    const normalized = streamUrl.trim()
        .replace(/^https:\/\/cctvsec\.ktict\.co\.kr:8081/i, 'http://cctvsec.ktict.co.kr:8081');

    if (/^http:\/\/cctvsec\.ktict\.co\.kr:8081/i.test(normalized)) {
        return proxyWithOracle(normalized);
    }

    return normalized;
}

// === State ===
const state = {
    mode: 'video', // 'video' | 'map'
    center: { lat: 37.5559, lng: 126.9723 }, // Seoul Station
    keyword: '서울역',
    cctvData: [],
    cctvById: new Map(),
    bootIndexLoaded: false,
    urlIndexComplete: false,
    deferredLoadsStarted: false,
    nearestCctvs: [],
    // Fix 3: ?cams= 복원 목록. updateNearestCctvs가 재순위할 때마다 다시 앞에
    // 붙여 복원이 날아가지 않게 한다. 검색·노선·강수·지도 이동·정렬 변경은
    // 이 기록을 지운다 (clearRestoredGridCctvs).
    restoredGridCctvIds: null,
    cameraPlaybackHealth: new Map(),
    standbyProbeCache: new Map(),
    regionHealth: {},
    cameraFailures: new Map(),
    healthSnapshot: null,
    healthSnapshotStale: false,
    qualitySummary: null,
    qualitySummaryLoaded: false,
    qualitySummaryStale: false,
    qualityPolicy: null,
    qualityPolicyLoaded: false,
    canaryStatus: null,
    canaryCameras: new Map(),
    canaryRegions: {},
    canaryStatusLoaded: false,
    canaryStatusStale: false,
    qualityTelemetryQueue: [],
    worldTourCams: null,
    worldTourAuditNote: '',
    selectedWorldTourId: null,
    worldTourRegion: 'All',
    worldTourViewMode: 'map',
    worldTourCardScrollLeft: 0,
    worldTourRegionScrollLeft: 0,
    worldTourListScrollTop: 0,
    worldTourListOpen: false,
    worldTourListSearch: '',
    worldTourListRegion: 'All',
    worldTourListCountry: 'All',
    worldTourListSource: 'All',
    // When true, hide cams that can only be viewed on the original
    // source site (no in-app playback). Affects the panel list, the
    // bottom card rail, and the map markers.
    worldTourListExcludeExternal: true,
    // '' | 'ski' — 지역 칩과 별개로 켜는 테마 필터(스키·리조트 제휴 웹캠)
    worldTourTheme: '',
    worldTourFavorites: new Set(),
    cctvFavorites: new Set(),
    geoIndex: new Map(),
    mapItems: new Map(), // 지도에 올라간 묶음·카메라 마커 {key: {view, look}}
    showUnavailableCameras: false, // 범례 토글: 비활성·404 마커 표시(기본 OFF)
    highwayRouteActive: false,
    highwayRouteName: null,
    highwayRouteOverlays: [],
    highwayRouteSpeedOverlays: [],
    highwayRouteSpeedCandidates: [],
    highwayRouteMapListener: null,
    highwayRouteCctvs: [],
    highwayRouteFilter: 'all',
    highwayRouteSort: 'major',
    highwayRouteSearch: '',
    highwayDetailRoute: null,
    highwayListScrollTop: 0,
    highwayInitialRoute: null,
    highwayInitialMapRoute: null,
    highwayInitialVideoRoute: null,
    activeHighwayVideoRoute: null,
    backupKeyword: null,
    worldPageLimit: 120,
    mapInitialized: false,
    searchMarker: null, // Reference to the red marker
    initialSelectionId: null,
    // 고정 주소 ?cctv=<id> 로 연 카메라. 이 카메라의 상세는 스트림이 끊겨도
    // 주변의 다른 카메라로 자동 전환하지 않는다(주소가 가리키는 카메라를 유지).
    permalinkCctvId: null,
    pendingPermalinkWorldId: null,
    initialWorldTourId: null,
    initialWorldTourViewMode: 'video',
    activeCctvId: null,
    serviceBannerTimer: null,
    serviceBannerCountdownTimer: null,
    serviceBannerDismissedKey: null,
    sortMode: DEFAULT_QUALITY_SORT_MODE
};

let map = null;
let syncWindyMap = null;
const SEARCH_MARKER_SRC = 'https://t1.daumcdn.net/localimg/localimages/07/mapapidoc/marker_red.png';
const markerImageCache = new Map();
let playbackHealthPersistTimer = null;
let qualityTelemetryFlushTimer = null;
let youtubePlayerApiPromise = null;

function loadYouTubePlayerApi() {
    if (window.YT?.Player) return Promise.resolve(window.YT);
    if (youtubePlayerApiPromise) return youtubePlayerApiPromise;
    youtubePlayerApiPromise = new Promise((resolve, reject) => {
        const previousReady = window.onYouTubeIframeAPIReady;
        const script = document.createElement('script');
        const timeout = setTimeout(() => reject(new Error('youtube_api_timeout')), 10000);
        window.onYouTubeIframeAPIReady = () => {
            clearTimeout(timeout);
            if (typeof previousReady === 'function') previousReady();
            resolve(window.YT);
        };
        script.src = 'https://www.youtube.com/iframe_api';
        script.async = true;
        script.onerror = () => {
            clearTimeout(timeout);
            reject(new Error('youtube_api_load_failed'));
        };
        document.head.appendChild(script);
    });
    return youtubePlayerApiPromise;
}

function attachYouTubePlaybackError(iframe, cctv, onError) {
    const videoId = iframe?.dataset?.youtubeVideoId;
    if (!iframe || !videoId || typeof onError !== 'function') return;
    loadYouTubePlayerApi().then(YT => {
        if (!iframe.isConnected || !YT?.Player) return;
        new YT.Player(iframe, {
            events: {
                onError: event => {
                    const code = Number(event?.data);
                    if (![2, 5, 100, 101, 150, 153].includes(code)) return;
                    console.warn(`[YouTube] playback error ${code} for ${cctv?.name || videoId}`);
                    onError(iframe.parentElement);
                }
            }
        });
    }).catch(() => {
        // API loading failure is not evidence that the provider stream failed.
        // The existing watchdog and iframe UI remain responsible for fallback.
    });
}


// === DOM References (Cached) ===
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// === Initialization ===
document.addEventListener('DOMContentLoaded', async () => {
    console.log("Let's View initializing...");

    // Detect mobile browser and mark body — used for CSS perf rules
    if (/Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent)) {
        document.body.classList.add('is-mobile');
    }

    // Nothing below needs the catalogue, so the shell becomes interactive
    // straight away and the data request runs while the user can already type,
    // open the menu, or switch views.
    restoreInitialViewState();
    restoreQualityPreferences();
    hydrateStoredPlaybackHealth();
    try {
        state.showUnavailableCameras = localStorage.getItem(SHOW_UNAVAILABLE_CAMERAS_STORAGE_KEY) === '1';
    } catch (_) { /* storage unavailable */ }
    const unavailableLegendToggle = $('#map-unavailable-toggle');
    if (unavailableLegendToggle) unavailableLegendToggle.checked = state.showUnavailableCameras;

    // Setup Event Listeners
    setupEventListeners();
    renderQualityControls();
    hydrateWorldTourFavorites();
    hydrateCctvFavorites();

    // LDS §32-7 당기면 늘어나기 — 맨 위에서 당기면 새로고침. 지도 탭에서는 카카오맵 끌기를 가로채지 않는다.
    whenMotion(m => {
        const de = document.documentElement;
        if (de.__ldsPullBound) return;
        de.setAttribute('data-lds-pull', '64');
        m.bindPull(de, { content: document.getElementById('main') || document.body, threshold: 64, onRefresh: () => location.reload() });
    });
    const kakaoMapEl = document.getElementById('kakao-map');
    if (kakaoMapEl) {
        ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'pointerdown', 'pointermove', 'pointerup'].forEach(evt => {
            kakaoMapEl.addEventListener(evt, e => e.stopPropagation(), { passive: true });
        });
    }
    // initCompareModeButton(); // 전국 주요 도시 라이브 entry point removed per request

    // Initial State
    await loadCctvData();
    // Re-apply the URL state now that camera ids resolve (deep links such as
    // ?cctv=<id> need the catalogue to find their coordinates).
    restoreInitialViewState();
    updateNearestCctvs();
    restoreInitialCams();
    // Only the cameras about to be shown need their stream URL: one or two
    // 0.08° shards (1-7KB each) instead of the whole 2MB catalogue. Re-rank
    // afterwards so URL-dependent playability filters apply to the first pick.
    await withTimeout(ensureUrlsFor(state.nearestCctvs.slice(0, 16)), 3500);
    updateNearestCctvs();
    restoreInitialCams();
    renderServiceStatusBanner();

    // Initialize split mode and panel interactions.
    initSplitMode();
    setupVideoLayerSwipe();

    // Bind event handlers for new Header & Map buttons
    const shareGridBtn = document.getElementById('share-grid-btn');
    if (shareGridBtn) {
        shareGridBtn.addEventListener('click', copyGridShareUrl);
    }
    const precipCctvBtn = document.getElementById('precip-cctv-btn');
    if (precipCctvBtn) {
        precipCctvBtn.addEventListener('click', showPrecipitationCctvs);
    }
    initHighwayTrafficUi();
    const kmaPrecipToggle = document.getElementById('kma-precip-toggle');
    if (kmaPrecipToggle) {
        kmaPrecipToggle.addEventListener('click', () => {
            setKmaPrecipVisible(!kmaPrecipVisible);
        });
        try {
            const savedVisible = localStorage.getItem('cctv_kma_precip_visible') === '1';
            setKmaPrecipVisible(savedVisible);
        } catch (_) {}
    }

    // Check if rain/snow exists across points to add pulse animation on header button
    loadKmaPrecipData().then(data => {
        if (data && Array.isArray(data.points)) {
            const hasRain = data.points.some(p => p.pty && p.pty !== 'none');
            if (hasRain) {
                const btn = document.getElementById('precip-cctv-btn');
                if (btn) btn.classList.add('has-rain');
            }
        }
    }).catch(() => {});

    const isInitialWorldTour = !!state.initialWorldTourId || new URLSearchParams(window.location.search).get('mode') === 'world'
        || String(window.location.hash || '') === '#world';
    if (!isInitialWorldTour) {
        renderVideoGrid();
    }
    if (isInitialWorldTour) {
        // switchMode('world') 안에서 페이지가 한 번만 렌더되게 옵션을 넘긴다.
        // 카메라 id 없이 #world 로만 들어오면 목록부터 보여준다.
        state.pendingWorldOptions = {
            selectedId: state.initialWorldTourId,
            viewMode: state.initialWorldTourId
                ? (state.initialWorldTourViewMode || 'video')
                : 'list'
        };
    }
    switchMode(state.mode);
    if (!isInitialWorldTour) {
        syncUrlState();
    }

    if (state.highwayInitialVideoRoute && state.mode === 'video') {
        const pendingVideoRoute = state.highwayInitialVideoRoute;
        state.highwayInitialVideoRoute = null;
        loadHighwayTraffic().finally(() => showHighwayRouteCctvs(pendingVideoRoute, null, 'video'));
    }

    if (state.initialSelectionId) {
        const initialCctv = findCctvById(state.initialSelectionId);
        if (initialCctv) {
            openVideoLayer(initialCctv);
            state.permalinkCctvId = initialCctv.id;
        } else {
            // 국내 목록에 없으면 세계 카메라 고정 주소이거나, 퇴출·미등록 ID다.
            await resolveCameraPermalink(state.initialSelectionId);
        }
    } else if (state.pendingPermalinkWorldId) {
        await verifyWorldTourPermalink(state.pendingPermalinkWorldId);
    }

    console.log('Initialization Complete.');

    // Nothing below is needed for the first frame. Load it after the video
    // streams have started so 4 HLS players never compete with 2.5MB of JSON.
    scheduleDeferredLoads();
});

const _deferredLoadQueue = [];
const _deferredLoadKeys = new Set();

function enqueueDeferredLoad(key, label, fn) {
    if (_deferredLoadKeys.has(key)) return;
    _deferredLoadKeys.add(key);
    _deferredLoadQueue.push({ key, label, fn });
}

function scheduleCctvExtendedLoad() {
    enqueueDeferredLoad('extended', 'extended', () => loadCctvExtendedData(Math.floor(Date.now() / CCTV_DATA_BUCKET_MS)));
}

function scheduleDeferredLoads() {
    if (state.deferredLoadsStarted) return;
    state.deferredLoadsStarted = true;

    scheduleCctvExtendedLoad();

    enqueueDeferredLoad('status', 'status', () => loadHealthStatus().then((loaded) => {
        if (!loaded) return;
        renderServiceStatusBanner();
        if (!document.body.classList.contains('world-tour-active')) refreshVisiblePanelHealth();
        invalidateMapPointCache();
        renderMapMarkers();
    }));

    enqueueDeferredLoad('quality-summary', 'quality-summary', () => loadQualitySummary().then((loaded) => {
        if (!loaded) return;
        updateNearestCctvs();
        renderServiceStatusBanner();
        if (!document.body.classList.contains('world-tour-active')) {
            refreshVisiblePanelHealth();
        }
        invalidateMapPointCache();
        renderMapMarkers();
    }));

    enqueueDeferredLoad('quality-policy', 'quality-policy', () => loadQualityPolicy().then((loaded) => {
        if (!loaded) return;
        updateNearestCctvs();
        if (!document.body.classList.contains('world-tour-active')) refreshVideoGridIfSelectionChanged();
    }));

    enqueueDeferredLoad('canary', 'canary', () => loadCanaryStatus().then((loaded) => {
        if (!loaded) return;
        updateNearestCctvs();
        renderServiceStatusBanner();
        refreshVisiblePanelHealth();
        invalidateMapPointCache();
        renderMapMarkers();
    }));

    enqueueDeferredLoad('z3', 'z3', () => loadZ3Cache().then(() => {
        updateNearestCctvs();
        renderServiceStatusBanner();
        refreshVisiblePanelHealth();
        invalidateMapPointCache();
        renderMapMarkers();
        updateHighwayMenuAvailability();
    }));

    runDeferredLoads();
}

/** Re-render the grid only when the ranking actually changed (keeps streams alive). */
function refreshVideoGridIfSelectionChanged() {
    // Never restart streams that are already playing: a late quality-policy
    // arrival would otherwise re-open all four HLS players mid-view.
    const alreadyPlaying = Array.from(document.querySelectorAll('video'))
        .some(video => video.readyState >= 2 && video.videoWidth > 0);
    if (alreadyPlaying) return;
    const panels = Array.from(document.querySelectorAll('.video-panel'));
    const changed = panels.some((panel, index) => {
        const target = state.nearestCctvs[index];
        if (target) return panel.dataset.cctvId !== target.id;
        // Fix 3: 카메라가 있던 슬롯이 재순위 뒤에 비게 됐는데도 changed가
        // false라 그리드가 안 그려져, 빈 슬롯이 낡은 화면 그대로 남았다.
        return Boolean(panel.dataset.cctvId);
    });
    if (changed) renderVideoGrid();
}

function whenFirstVideoFrameOrDelay(maxWaitMs = 2500) {
    return new Promise(resolve => {
        const started = performance.now();
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
        };
        const poll = () => {
            if (settled) return;
            const playing = Array.from(document.querySelectorAll('video'))
                .some(video => video.readyState >= 2 && video.videoWidth > 0);
            if (playing || document.querySelectorAll('iframe').length > 0
                || performance.now() - started > maxWaitMs) {
                return finish();
            }
            setTimeout(poll, 150);
        };
        poll();
    });
}

async function runDeferredLoads() {
    await whenFirstVideoFrameOrDelay();
    for (const task of _deferredLoadQueue) {
        try {
            await task.fn();
        } catch (error) {
            console.warn(`[defer] ${task.label} failed:`, error && (error.message || error));
        }
        await new Promise(resolve => setTimeout(resolve, 700));
    }
}

// === Data Loading ===
// First screen data path:
//   1. data/boot.json         — every camera's name/coords/status (~350KB gzip)
//   2. data/urls/<cell>.json  — stream URLs for the cameras about to play (1-7KB)
//   3. data/cctv_core.json    — full catalogue, only as a fallback (2MB gzip)
// Everything else (status, extended, quality, canary, z3) loads after the first
// frame so it never competes with the video streams for bandwidth.
async function loadCctvData() {
    // 1) Compact boot index. Enough to rank nearby cameras and paint the grid.
    try {
        const boot = await fetchJsonWithStallGuard(`${BOOT_INDEX_URL}?v=${APP_BUILD_VERSION}`, { idleMs: 8000, hardMs: 60000 });
        const decoded = decodeBootIndex(boot);
        if (!decoded.length) throw new Error('boot index contained no rows');
        state.cctvData = decoded
            .filter(cctv => !shouldExcludeCctv(cctv))
            .map(normalizeCctvPresentation);
        buildGeoIndex(state.cctvData);
        state.bootIndexLoaded = true;
        state.bootIndexRetry = 0;
        hideCctvDataError();
        console.log(`Loaded ${state.cctvData.length} core CCTV entries from boot index.`);
        return;
    } catch (error) {
        const message = String(error && (error.message || error));
        console.warn('[CCTV] boot index unavailable:', message);
        // 404 = this deployment has no data/boot.json at all (older layout), so
        // the full catalogue is the only source. Any other failure (slow link,
        // timeout) must NOT pull the 2MB catalogue — retry the small one instead.
        if (!/\b404\b/.test(message)) {
            showCctvDataError();
            scheduleBootRetry();
            return;
        }
    }

    // 2) Legacy full catalogue (also gives every camera its stream URL).
    try {
        const response = await fetchJsonWithStallGuard(`data/cctv_core.json?v=${APP_BUILD_VERSION}`, { idleMs: 8000, hardMs: 90000 });
        const rawData = response;
        if (!Array.isArray(rawData) || rawData.length === 0) {
            throw new Error('Received empty or invalid CCTV dataset');
        }
        // Source prefixes are catalog metadata, not useful location names. Keep the
        // raw source field for filtering/health while presenting a clean name.
        state.cctvData = rawData
            .filter(cctv => !shouldExcludeCctv(cctv))
            .map(normalizeCctvPresentation);
        buildGeoIndex(state.cctvData);
        state.urlIndexComplete = true;
        console.log(`Loaded ${state.cctvData.length} core CCTV entries.`, rawData.length !== state.cctvData.length ? `(excluded ${rawData.length - state.cctvData.length})` : '');

        // Lazy load extended data in background
        scheduleCctvExtendedLoad();
    } catch (error) {
        console.error('Failed to load CCTV data:', error);
        state.cctvData = [];
        state.cctvById = new Map();
        state.geoIndex = new Map();
        showCctvDataError();
    }
}

function decodeBootIndex(boot) {
    if (!boot || !Array.isArray(boot.rows)) throw new Error('invalid boot index payload');
    const sources = Array.isArray(boot.sources) ? boot.sources : [];
    const statuses = Array.isArray(boot.statuses) ? boot.statuses : [];
    const out = [];
    for (const row of boot.rows) {
        if (!Array.isArray(row) || !row[0]) continue;
        const lat = Number(row[2]);
        const lng = Number(row[3]);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        const statusIdx = Number.isInteger(row[6]) ? row[6] : -1;
        out.push({
            id: row[0],
            name: row[1] || '',
            lat,
            lng,
            source: sources[Number.isInteger(row[4]) ? row[4] : -1] || '',
            original_id: row[5] || row[0],
            status: statuses[statusIdx] || '',
            health_reason: row[7] || '',
            // ~980 catalogue cameras have no stream URL at all; skip probing them.
            _noUrl: row[8] === 0,
            // Server probe evidence (camera_health_policy.py): 1 = playable
            // recently, 2 = repeatedly refused by the provider, 0 = no proof.
            _probeVerdict: row[9] || 0,
            _boot: true
        });
    }
    return out;
}

function cctvHasUrl(cctv) {
    return Boolean(cctv && (cctv.directUrl || cctv.url));
}

/**
 * Kick off a URL fetch for a camera that still has none and call `onReady`
 * afterwards. Returns true when a retry was scheduled (so the caller stops).
 *
 * `isStillValid` (optional) is checked when the URL finally arrives: the user
 * may have searched elsewhere while the shard was loading, and a late
 * callback must not resurrect a camera they have already moved on from.
 * Callers that need a panel-level check can also guard inside `onReady`.
 */
function retryWithCameraUrl(cctv, onReady, limit = 2, isStillValid) {
    if (!cctv) return false;
    if (cctv._noUrl) return false;
    const attempts = Number(cctv._urlAttempts || 0);
    if (attempts >= limit) return false;
    cctv._urlAttempts = attempts + 1;
    ensureUrlsFor([cctv]).then(() => {
        if (!cctvHasUrl(cctv)) {
            // Fix 2: 그 셀의 샤드가 이미 도착했거나 전체 목록이 합쳐졌는데도
            // 주소가 없으면 이 카메라는 어디에도 스트림 주소가 없다. _noUrl로
            // 확정해 정직한 "주소 없음" 상태로 넘기고, 이후 선택에서 URL
            // 왕복을 건너뛰게 한다. (샤드가 아직 안 온 경우는 여기서
            // 확정하지 않고 URL 준비 타임아웃이 처리한다.)
            const lat = Number(cctv.lat);
            const lng = Number(cctv.lng);
            const shardLoaded = Number.isFinite(lat) && Number.isFinite(lng)
                && _urlShardLoaded.has(cctvUrlShardKey(lat, lng));
            if (shardLoaded || state.urlIndexComplete) {
                cctv._noUrl = true;
                const canonical = state.cctvById?.get(cctv.id);
                if (canonical && canonical !== cctv) canonical._noUrl = true;
                if (typeof isStillValid === 'function' && !isStillValid()) return;
                onReady();
            }
            return;
        }
        if (typeof isStillValid === 'function' && !isStillValid()) return;
        onReady();
    }).catch(() => {});
    return true;
}

/** Re-attach the player that is showing this camera once its URL arrived. */
function refreshCameraPlayer(cctv) {
    if (!cctv) return;
    const panel = Array.from(document.querySelectorAll('.video-panel'))
        .find(node => node.dataset.activeCctvId === cctv.id || node.dataset.cctvId === cctv.id);
    if (panel) {
        // P0-1/P0-2 guard: the slot may have been re-rendered for a different
        // camera while this camera's URL shard was loading. dataset.cctvId
        // alone is stale-prone, so the slot's expected camera (written at
        // render start) must match, and the render token must still be current.
        if (panel.dataset.expectedCctvId !== cctv.id) return;
        if (panel.dataset.renderToken && Number(panel.dataset.renderToken) !== (state.videoGridRenderToken || 0)) return;
        const index = Number(panel.dataset.cctvIndex || 0);
        attachStreamToPanel(panel, cctv, Number.isFinite(index) ? index : 0);
        return;
    }
    if (state.activeCctvId === cctv.id) openVideoLayer(cctv);
}

function cctvUrlShardKey(lat, lng) {
    return `${Math.floor(lat / BOOT_INDEX_CELL)}_${Math.floor(lng / BOOT_INDEX_CELL)}`;
}

const _urlShardCache = new Map();
const _urlShardLoaded = new Set();   // 성공적으로 받은 셀 — 그 셀에 없는 카메라는 전체 목록에도 주소가 없다
let _urlShardsUnavailable = false;
let _urlShardNotFoundCount = 0;
const URL_SHARD_NOT_FOUND_LIMIT = 3;

/** Load one 0.08° URL shard and attach the URLs to the matching cameras. */
function loadUrlShard(key) {
    if (_urlShardCache.has(key)) return _urlShardCache.get(key);
    const requestUrl = `${URL_SHARD_DIR}${key}.json?v=${APP_BUILD_VERSION}`;
    const task = (async () => {
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
                const rows = await fetchJsonWithStallGuard(requestUrl, { idleMs: 6000, hardMs: 20000 });
                if (!Array.isArray(rows)) throw new Error('invalid url shard');
                let applied = 0;
                rows.forEach(row => {
                    if (!Array.isArray(row) || !row[0]) return;
                    const cctv = state.cctvById.get(row[0]);
                    if (!cctv) return;
                    if (row[1]) cctv.url = row[1];
                    if (row[2]) cctv.directUrl = row[2];
                    applied += 1;
                });
                _urlShardLoaded.add(key);
                return applied;
            } catch (error) {
                lastError = error;
                if (/\b404\b/.test(String(error && error.message))) {
                    // A single missing shard can simply mean this tile has no
                    // playable cameras. Only treat the whole layout as absent
                    // (older deploy without data/urls/) after several misses.
                    _urlShardNotFoundCount += 1;
                    if (_urlShardNotFoundCount >= URL_SHARD_NOT_FOUND_LIMIT) _urlShardsUnavailable = true;
                    break;
                }
                if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 350));
            }
        }
        _urlShardCache.delete(key);
        console.debug('[CCTV] url shard unavailable:', key, lastError && (lastError.message || lastError));
        return 0;
    })();
    _urlShardCache.set(key, task);
    return task;
}

let _coreUrlsPromise = null;

/** Fallback: pull the full catalogue once and give every camera its URL back. */
function loadCoreUrlsFallback() {
    if (state.urlIndexComplete) return Promise.resolve();
    if (_coreUrlsPromise) return _coreUrlsPromise;
    _coreUrlsPromise = (async () => {
        const raw = await fetchJsonWithStallGuard(`data/cctv_core.json?v=${APP_BUILD_VERSION}`, { idleMs: 8000, hardMs: 90000 });
        if (!Array.isArray(raw)) throw new Error('invalid core dataset');
        let applied = 0;
        raw.forEach(item => {
            const cctv = item && state.cctvById.get(item.id);
            if (!cctv) return;
            if (item.url) cctv.url = item.url;
            if (item.directUrl) cctv.directUrl = item.directUrl;
            applied += 1;
        });
        state.urlIndexComplete = true;
        console.log(`[CCTV] full catalogue merged for ${applied} cameras (URL fallback).`);
    })().catch(error => {
        console.warn('[CCTV] core URL fallback failed:', error && (error.message || error));
        _coreUrlsPromise = null;
    });
    return _coreUrlsPromise;
}

/**
 * Fix 2: 그리드는 `decorateNearestCandidate` / `decorateHighwaySelection`
 * 이 만든 장식 복사본({...cctv})으로 동작하는데, URL 샤드·core 로딩은
 * 정식 행(state.cctvById)에만 주소를 쓴다. 복사본에 동기화하지 않으면
 * 복사본은 주소를 영원히 받지 못해 슬롯이 "영상 주소를 준비하고
 * 있습니다"에서 멈춘다 — 고속도로 노선 첫 진입(스크린샷 1·2·3·5)이
 * 정확히 이 상태였다. boot.json은 주소 없이 20,456행을 싣고 오므로
 * 첫 진입의 복사본은 전부 주소가 비어 있다.
 */
function syncKnownUrls(cctvs) {
    (Array.isArray(cctvs) ? cctvs : [cctvs]).forEach(cctv => {
        if (!cctv || !cctv.id) return;
        const canonical = state.cctvById?.get(cctv.id);
        if (!canonical || canonical === cctv) return;
        if (canonical.url && !cctv.url) cctv.url = canonical.url;
        if (canonical.directUrl && !cctv.directUrl) cctv.directUrl = canonical.directUrl;
        if (canonical._noUrl) cctv._noUrl = true;
    });
}

/**
 * Make sure every given camera has its stream URL before a player is built.
 * One or two tiny shard requests in the common case.
 */
async function ensureUrlsFor(cctvs) {
    const targets = (Array.isArray(cctvs) ? cctvs : [cctvs]).filter(Boolean);
    // Fix 2: 정식 행에 이미 있는 주소부터 복사본으로 옮긴다 (위 참조).
    syncKnownUrls(targets);
    const pending = targets.filter(cctv => !cctvHasUrl(cctv) && !cctv._noUrl);
    if (!pending.length || state.urlIndexComplete) return;

    const keys = new Set();
    pending.forEach(cctv => {
        if (Number.isFinite(cctv.lat) && Number.isFinite(cctv.lng)) {
            keys.add(cctvUrlShardKey(cctv.lat, cctv.lng));
        }
    });
    if (keys.size && !_urlShardsUnavailable) {
        await Promise.all([...keys].map(key => loadUrlShard(key)));
    }

    // 셀을 받았는데도 주소가 없는 카메라는 전체 목록(cctv_core.json, 약 8MB)에도 주소가 없다(2026-12-09 확인:
    // 서울 469_1587 셀 미포함 31대 모두 core에서도 url 없음). 그런 카메라 때문에 첫 화면에서 8MB를 받지 않는다.
    const still = pending.filter(cctv => !cctvHasUrl(cctv) && !(
        Number.isFinite(cctv.lat) && Number.isFinite(cctv.lng) && _urlShardLoaded.has(cctvUrlShardKey(cctv.lat, cctv.lng))
    ));
    if (still.length && !state.urlIndexComplete) {
        console.warn(`[CCTV] ${still.length} camera(s) still without a URL; loading the full catalogue.`);
        await loadCoreUrlsFallback();
    }
    // Fix 2: 방금 받은 주소를 복사본에도 옮긴다.
    syncKnownUrls(targets);
}

/**
 * Fetch JSON while distinguishing "slow but working" from "dead".
 *
 * A fixed timeout aborted a 363KB boot index on a 50KB/s mobile link even
 * though bytes were still arriving. This aborts only when the stream stalls
 * (no chunk for `idleMs`) or exceeds a generous hard cap, so a slow connection
 * still completes in one request instead of restarting.
 */
async function fetchJsonWithStallGuard(url, options = {}) {
    const { idleMs = 8000, hardMs = 45000, headerMs = 20000, cache = 'default' } = options;
    const controller = new AbortController();
    // Waiting for the first byte is not "stalling": on a slow mobile link the
    // response headers alone can take several seconds. Only the body read uses
    // the idle rule, so a slow-but-moving download completes in one request.
    let headerTimer = setTimeout(() => controller.abort(), headerMs);
    let idleTimer = null;
    const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => controller.abort(), idleMs);
    };
    try {
        const response = await fetch(url, { cache, signal: controller.signal });
        clearTimeout(headerTimer);
        headerTimer = null;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        if (!response.body || typeof response.body.getReader !== 'function') {
            return await response.json();
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let text = '';
        let total = 0;
        armIdle();
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.length;
            if (total > 64 * 1024 * 1024) throw new Error('response too large');
            armIdle();
            text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
        return JSON.parse(text);
    } finally {
        if (headerTimer) clearTimeout(headerTimer);
        if (idleTimer) clearTimeout(idleTimer);
    }
}

function withTimeout(promise, timeoutMs, fallback = undefined) {
    return Promise.race([
        Promise.resolve(promise).catch(() => fallback),
        new Promise(resolve => setTimeout(() => resolve(fallback), timeoutMs))
    ]);
}

async function fetchJsonWithRetry(url, timeoutMs, attempts = 2, fetchOptions = {}) {
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
            return await fetchJsonWithTimeout(url, timeoutMs, fetchOptions);
        } catch (error) {
            lastError = error;
            if (attempt < attempts - 1) await new Promise(resolve => setTimeout(resolve, 450 * (attempt + 1)));
        }
    }
    throw lastError;
}

function showCctvDataError() {
    const grid = document.getElementById('video-grid');
    if (grid) {
        grid.querySelectorAll('.video-placeholder').forEach(placeholder => {
            placeholder.textContent = '카메라 목록을 불러오지 못했습니다';
        });
    }
    let banner = document.getElementById('cctv-data-error');
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'cctv-data-error';
        banner.className = 'cctv-data-error';
        document.body.appendChild(banner);
    }
    banner.innerHTML = `
        <span>카메라 목록을 불러오지 못했습니다. 네트워크 상태를 확인해 주세요.</span>
        <button type="button" id="cctv-data-retry">다시 시도</button>
    `;
    banner.classList.add('active');
    const retry = document.getElementById('cctv-data-retry');
    if (retry) retry.addEventListener('click', retryCctvDataLoad);
}

function hideCctvDataError() {
    const banner = document.getElementById('cctv-data-error');
    if (banner) banner.classList.remove('active');
}

async function retryCctvDataLoad() {
    hideCctvDataError();
    await loadCctvData();
    if (!state.cctvData.length) return;
    updateNearestCctvs();
    restoreInitialCams();
    await ensureUrlsFor(state.nearestCctvs.slice(0, 16));
    updateNearestCctvs();
    renderVideoGrid();
    renderMapMarkers();
}
window.retryCctvDataLoad = retryCctvDataLoad;

/**
 * Slow or flaky network: keep retrying the small boot index in the background
 * (3s, 8s, 20s) instead of falling back to the 2MB catalogue.
 */
function scheduleBootRetry() {
    const attempt = Number(state.bootIndexRetry || 0);
    if (attempt >= 3) return;
    state.bootIndexRetry = attempt + 1;
    const delayMs = [3000, 8000, 20000][attempt] || 20000;
    setTimeout(async () => {
        if (state.bootIndexLoaded) return;
        try {
            const boot = await fetchJsonWithStallGuard(`${BOOT_INDEX_URL}?v=${APP_BUILD_VERSION}`, { idleMs: 8000, hardMs: 60000 });
            const decoded = decodeBootIndex(boot);
            if (!decoded.length) throw new Error('boot index contained no rows');
            state.cctvData = decoded.filter(cctv => !shouldExcludeCctv(cctv)).map(normalizeCctvPresentation);
            buildGeoIndex(state.cctvData);
            state.bootIndexLoaded = true;
            state.bootIndexRetry = 0;
            hideCctvDataError();
            console.log(`[retry] boot index loaded: ${state.cctvData.length} cameras.`);
            updateNearestCctvs();
            renderVideoGrid();
            renderMapMarkers();
        } catch (error) {
            scheduleBootRetry();
        }
    }, delayMs);
}

function normalizeCctvPresentation(cctv) {
    const item = { ...cctv };
    item.name = String(item.name || '')
        .replace(/^\s*\[(?:SPATIC|YOUTUBE|NOWJEJU)\]\s*/i, '')
        .trim() || item.name;
    return item;
}

async function loadCctvExtendedData(cacheBucket) {
    try {
        const response = await fetch(`data/cctv_extended.json?v=${APP_BUILD_VERSION}&t=${cacheBucket}`);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const extendedMap = await response.json();
        
        let mergedCount = 0;
        state.cctvData.forEach(cctv => {
            const ext = extendedMap[cctv.id];
            if (ext) {
                Object.assign(cctv, ext);
                normalizeCctvPresentation(cctv);
                mergedCount++;
            }
        });
        console.log(`Merged ${mergedCount} extended CCTV entries in background.`);
        
        // Update nearest lists and fallback candidates once background data merges
        updateNearestCctvs();
    } catch (error) {
        console.warn('Failed to load CCTV extended data in background:', error);
    }
}

async function loadHealthStatus() {
    const cacheBucket = Math.floor(Date.now() / HEALTH_STATUS_BUCKET_MS);
    const urls = [
        LIVE_HEALTH_STATUS_URL ? `${LIVE_HEALTH_STATUS_URL}?v=${APP_BUILD_VERSION}&t=${cacheBucket}` : null,
        // Slim snapshot (no 22k-entry camera_checks map) built at deploy time.
        `data/status_boot.json?v=${APP_BUILD_VERSION}`,
        `data/status.json?v=${APP_BUILD_VERSION}&t=${cacheBucket}`
    ].filter(Boolean);

    for (const url of urls) {
        try {
            const snapshot = await fetchJsonWithTimeout(url, HEALTH_STATUS_TIMEOUT_MS);
            state.healthSnapshot = snapshot;
            state.healthSnapshotStale = isStaleHealthTimestamp(snapshot.last_updated, HEALTH_STALE_MS);
            state.regionHealth = state.healthSnapshotStale ? {} : (state.healthSnapshot.regions || {});
            state.cameraFailures = state.healthSnapshotStale ? new Map() : buildCameraFailureMap(state.healthSnapshot.camera_failures);
            if (state.healthSnapshotStale) {
                console.warn('Using stale health status snapshot:', snapshot.last_updated);
            }
            return true;
        } catch (error) {
            console.debug('[Health] Status load skipped:', url, error.message || error);
            if (url.includes(ORACLE_CANDIDATES[_activeOracleIndex])) {
                switchActiveOracle();
            }
        }
    }

    console.warn('Failed to load all health status sources.');
    state.healthSnapshot = null;
    state.regionHealth = {};
    state.cameraFailures = new Map();
    state.healthSnapshotStale = false;
    return false;
}

async function fetchJsonWithTimeout(url, timeoutMs, fetchOptions = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const response = await fetch(url, {
            cache: 'no-store',
            ...fetchOptions,
            signal: controller.signal
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json();
    } finally {
        clearTimeout(timer);
    }
}

async function loadQualitySummary() {
    const cacheBucket = Math.floor(Date.now() / QUALITY_SUMMARY_BUCKET_MS);
    const urls = [
        QUALITY_SUMMARY_URL ? `${QUALITY_SUMMARY_URL}?v=${APP_BUILD_VERSION}&t=${cacheBucket}` : null,
        `${QUALITY_SUMMARY_FALLBACK_URL}?v=${APP_BUILD_VERSION}&t=${cacheBucket}`
    ].filter(Boolean);

    for (const url of urls) {
        try {
            const summary = await fetchJsonWithTimeout(url, QUALITY_SUMMARY_TIMEOUT_MS);
            applyQualitySummary(summary);
            return true;
        } catch (error) {
            console.debug('[Quality] Summary load skipped:', url, error.message || error);
        }
    }

    return false;
}

async function loadQualityPolicy() {
    try {
        const bucket = Math.floor(Date.now() / QUALITY_SUMMARY_BUCKET_MS);
        const policy = await fetchJsonWithTimeout(`${QUALITY_POLICY_FALLBACK_URL}?v=${APP_BUILD_VERSION}&t=${bucket}`, QUALITY_SUMMARY_TIMEOUT_MS);
        if (!policy || policy.schema !== 'cctv-quality-policy-v1') return false;
        state.qualityPolicy = policy;
        state.qualityPolicyLoaded = true;
        return true;
    } catch (error) {
        console.debug('[Quality] Policy load skipped:', error.message || error);
        return false;
    }
}

function applyQualitySummary(summary) {
    if (!summary || typeof summary !== 'object') return;
    const generatedAt = summary.generated_at || summary.generatedAt || null;
    const stale = isStaleHealthTimestamp(generatedAt, QUALITY_SUMMARY_STALE_MS);
    state.qualitySummary = {
        generated_at: generatedAt,
        browser_canary: summary.browser_canary || null,
        cameras: summary.cameras || {},
        sources: summary.sources || {},
        regions: summary.regions || {}
    };
    state.qualitySummaryLoaded = true;
    state.qualitySummaryStale = stale;
    if (stale) {
        console.warn('Using stale quality summary only for dashboard context:', generatedAt);
    }
}

async function loadCanaryStatus() {
    const cacheBucket = Math.floor(Date.now() / CANARY_STATUS_BUCKET_MS);
    const urls = [
        // The static snapshot is an independently refreshed fallback. Never
        // let a fast but older Oracle response erase a newer verified result.
        { url: `${CANARY_STATUS_FALLBACK_URL}?v=${APP_BUILD_VERSION}&t=${cacheBucket}`, source: 'static' },
        ...(CANARY_STATUS_URL ? [{ url: `${CANARY_STATUS_URL}?v=${APP_BUILD_VERSION}&t=${cacheBucket}`, source: 'oracle' }] : [])
    ].filter(Boolean);

    const settled = await Promise.all(urls.map(async candidate => {
        try {
            const snapshot = await fetchJsonWithTimeout(candidate.url, CANARY_STATUS_TIMEOUT_MS);
            const generatedAt = new Date(snapshot?.generated_at || snapshot?.generatedAt || 0).getTime();
            if (!snapshot || typeof snapshot !== 'object' || !Number.isFinite(generatedAt)) {
                throw new Error('invalid canary snapshot');
            }
            return { ...candidate, snapshot, generatedAt };
        } catch (error) {
            console.debug('[Canary] Status load skipped:', candidate.url, error.message || error);
            return null;
        }
    }));

    const candidates = settled.filter(Boolean).sort((a, b) => {
        // Prefer the Pages snapshot for identical timestamps: it carries the
        // same deploy revision as the browser's Z3 token cache.
        return (b.generatedAt - a.generatedAt) || (a.source === 'static' ? -1 : 1);
    });
    if (candidates.length) {
        applyCanaryStatus(candidates[0].snapshot);
        return true;
    }

    return false;
}

function applyCanaryStatus(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    const generatedAt = snapshot.generated_at || snapshot.generatedAt || null;
    const stale = isStaleHealthTimestamp(generatedAt, CANARY_STATUS_STALE_MS);
    state.canaryStatus = snapshot;
    state.canaryRegions = stale ? {} : (snapshot.regions || {});
    state.canaryCameras = stale ? new Map() : new Map(Object.entries(snapshot.cameras || {}).filter(([, value]) => value && typeof value === 'object'));
    state.canaryStatusLoaded = true;
    state.canaryStatusStale = stale;
    if (stale) {
        console.warn('Ignoring stale canary status for playback decisions:', generatedAt);
    }
}

function restoreInitialViewState() {
    const params = new URLSearchParams(window.location.search);
    const lat = parseFloat(params.get('lat'));
    const lng = parseFloat(params.get('lng'));
    const name = params.get('name');
    const mode = params.get('mode');
    const cctvId = params.get('cctv');
    const worldTourId = params.get('world') || params.get('worldCam') || params.get('worldCamId');
    const worldTourViewMode = params.get('worldMode') || params.get('view') || 'video';
    const hashMode = String(window.location.hash || '').replace(/^#/, '');

    if (Number.isFinite(lat) && Number.isFinite(lng)) {
        state.center = { lat, lng };
        state.keyword = name || state.keyword;
    } else {
        const history = getSearchHistory();
        if (history.length > 0 && history[0].lat && history[0].lng) {
            state.center = { lat: history[0].lat, lng: history[0].lng };
            state.keyword = history[0].name || state.keyword;
        }
    }

    if (MODE_TAB_NAMES.includes(mode)) {
        state.mode = mode;
    } else if (MODE_TAB_NAMES.includes(hashMode)) {
        state.mode = hashMode;
    }

    if (cctvId) {
        state.initialSelectionId = cctvId;
        const selected = findCctvById(cctvId);
        if (selected && (!Number.isFinite(lat) || !Number.isFinite(lng))) {
            state.center = { lat: selected.lat, lng: selected.lng };
            state.keyword = selected.name || state.keyword;
        }
    }

    if (worldTourId || mode === 'world' || hashMode === 'world') {
        state.initialWorldTourId = worldTourId;
        if (worldTourId && !cctvId) state.pendingPermalinkWorldId = worldTourId;
        state.initialWorldTourViewMode = ['map', 'video', 'list'].includes(worldTourViewMode)
            ? worldTourViewMode
            : 'video';
    }

    const initialRoute = params.get('route');
    if (initialRoute && (mode === 'highway' || hashMode === 'highway')) {
        state.highwayInitialRoute = initialRoute;
    } else if (initialRoute && (mode === 'map' || hashMode === 'map')) {
        state.highwayInitialMapRoute = initialRoute;
    } else if (initialRoute && (mode === 'video' || hashMode === 'video' || (!mode && !hashMode))) {
        state.highwayInitialVideoRoute = initialRoute;
    }

    $('#search-input').value = state.keyword;

    const splitParam = params.get('split');
    if (['1', '2', '4'].includes(splitParam)) {
        try { localStorage.setItem('cctv_split_mode', splitParam); } catch(_) {}
    }
}

function restoreQualityPreferences() {
    try {
        const storedSortMode = localStorage.getItem(QUALITY_SORT_STORAGE_KEY);
        if (QUALITY_SORT_MODES.includes(storedSortMode)) {
            state.sortMode = storedSortMode;
        } else if (storedSortMode === 'recommended') {
            state.sortMode = DEFAULT_QUALITY_SORT_MODE;
            localStorage.setItem(QUALITY_SORT_STORAGE_KEY, DEFAULT_QUALITY_SORT_MODE);
        }
        localStorage.removeItem('cctv_low_data_mode');
    } catch {
        state.sortMode = DEFAULT_QUALITY_SORT_MODE;
    }
}

function renderQualityControls() {
    $$('[data-quality-sort-select]').forEach(sortSelect => {
        sortSelect.value = state.sortMode;
    });
    $$('[data-quality-sort]').forEach(button => {
        const active = button.dataset.qualitySort === state.sortMode;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
    });
    // 하단 검색줄의 필터 버튼은 지금 기준 이름만 보여준다.
    const filterLabel = $('#video-filter-label');
    if (filterLabel) filterLabel.textContent = QUALITY_SORT_LABELS[state.sortMode] || QUALITY_SORT_LABELS[DEFAULT_QUALITY_SORT_MODE];
}

// 필터 팝오버는 4분할 화면에서 검색창 왼쪽 버튼으로만 열린다.
function isVideoSortMenuOpen() {
    const menu = $('#video-sort-bar');
    return Boolean(menu && !menu.hidden);
}

function setVideoSortMenu(open) {
    const menu = $('#video-sort-bar');
    const trigger = $('#video-filter-trigger');
    if (!menu || !trigger) return;
    const shouldOpen = Boolean(open);
    menu.hidden = !shouldOpen;
    trigger.setAttribute('aria-expanded', String(shouldOpen));
}

function setupVideoSortMenu() {
    const trigger = $('#video-filter-trigger');
    const menu = $('#video-sort-bar');
    if (!trigger || !menu || trigger.dataset.bound) return;
    trigger.dataset.bound = '1';
    trigger.addEventListener('click', event => {
        event.stopPropagation();
        setVideoSortMenu(!isVideoSortMenuOpen());
    });
    menu.addEventListener('click', event => {
        const option = event.target.closest('[data-quality-sort]');
        if (!option) return;
        event.stopPropagation();
        setSortMode(option.dataset.qualitySort);
        setVideoSortMenu(false);
        trigger.focus({ preventScroll: true });
    });
    document.addEventListener('click', event => {
        if (!isVideoSortMenuOpen()) return;
        if (event.target.closest('#video-filter')) return;
        setVideoSortMenu(false);
    });
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !isVideoSortMenuOpen()) return;
        setVideoSortMenu(false);
        trigger.focus({ preventScroll: true });
    });
}

function setSortMode(mode) {
    if (!QUALITY_SORT_MODES.includes(mode)) return;
    state.sortMode = mode;
    try {
        localStorage.setItem(QUALITY_SORT_STORAGE_KEY, mode);
    } catch {}

    renderQualityControls();
    // Fix 3: 정렬을 바꾸면 그리드가 온전히 다시 정렬돼야 한다. 복원 기록이
    // 남아 있으면 복원 카메라가 정렬과 무관하게 항상 앞에 붙는다.
    clearRestoredGridCctvs();
    updateNearestCctvs();
    renderServiceStatusBanner();
    renderVideoGrid();
    renderMapMarkers();
    syncUrlState();
}

// === Bottom mode tabs (주변 영상 · 지도 · 고속도로 · 세계 · 저장) ===
// 예전에는 ≡ 메뉴를 열어 모드를 골랐다. 지금은 하단 탭 한 번으로 바뀐다.
// 'saved'(저장)는 검색창 안에 숨어 있던 즐겨찾기·최근 검색을 한 페이지로 꺼낸 탭이다.
var MODE_TAB_NAMES = ['video', 'map', 'highway', 'world', 'saved'];
// 하단 검색창이 장소를 찾는 탭. 이 탭에서는 검색창에 지금 보는 장소 이름을 둔다.
var PLACE_SEARCH_MODES = ['video', 'map'];

function setActiveModeTab(tab) {
    const target = MODE_TAB_NAMES.includes(tab) ? tab : 'video';
    $$('#mode-tabs [data-mode-tab]').forEach(button => {
        const active = button.dataset.modeTab === target;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-selected', String(active));
    });
}

// 모드 오버레이(고속도로·세계)를 닫으면 보고 있던 모드 탭으로 돌아간다.
function syncModeTabToView() {
    setActiveModeTab(MODE_TAB_NAMES.includes(state.mode) ? state.mode : 'video');
}

// 세계 관광 라이브 페이지로 이동한다. 이미 세계 페이지면 바로 다시 렌더한다.
function openWorldPage(options = {}) {
    if (state.mode !== 'world') {
        state.pendingWorldOptions = options;
        switchMode('world');
        return;
    }
    state.pendingWorldOptions = null;
    const viewMode = options.viewMode || state.worldTourViewMode || 'list';
    state.worldTourViewMode = viewMode;
    if (options.selectedId) state.selectedWorldTourId = options.selectedId;
    return renderWorldTourCams(state.selectedWorldTourId, {
        viewMode,
        focusSelected: !!options.selectedId,
        listScrollToSelected: !!options.selectedId
    }).then(() => {
        startWorldPageClock();
    }).catch(error => console.warn('[WorldTour] page open failed:', error));
}

// 예전 이름은 그대로 둔다(탭·테스트·즐겨찾기 진입점이 이 이름을 쓴다).
function openWorldTourFromMenu() {
    closeAllOverlays();
    return openWorldPage({ viewMode: 'list' });
}

const SEARCH_PLACEHOLDERS = {
    video: '장소 · CCTV 검색 (예: 서울역)',
    map: '장소 · CCTV 검색 (예: 서울역)',
    highway: '노선명 · IC/JC · 지점 검색',
    world: '나라 · 도시 · 관광지 검색',
    saved: '장소 · CCTV 검색 (예: 서울역)'
};

function updateSearchPlaceholder(mode) {
    const input = $('#search-input');
    if (!input) return;
    const next = SEARCH_PLACEHOLDERS[mode] || SEARCH_PLACEHOLDERS.video;
    if (input.placeholder !== next) input.placeholder = next;
    const label = mode === 'world' ? '세계 라이브 검색' : '장소 · CCTV 검색';
    if (input.getAttribute('aria-label') !== label) input.setAttribute('aria-label', label);
}

// 탭마다 검색창 값을 맞춘다. 장소 탭은 지금 보는 장소 이름, 세계 탭은 빈 칸(안내 문구 노출).
// 고속도로·저장 탭은 페이지 안에 자체 검색·목록이 있어 하단 검색창을 숨긴다(CSS: body[data-mode]).
function syncSearchBoxToMode(mode, previousMode) {
    const input = $('#search-input');
    if (!input) return;
    document.body.dataset.mode = mode;
    if (PLACE_SEARCH_MODES.includes(mode)) {
        if (!PLACE_SEARCH_MODES.includes(previousMode) || !input.value) input.value = state.keyword || '';
    } else if (mode === 'world' && (PLACE_SEARCH_MODES.includes(previousMode) || input.value === (state.keyword || ''))) {
        input.value = '';
    }
    if (mode !== previousMode) {
        $('#search-results')?.classList.remove('active');
        $('#dim-overlay')?.classList.remove('active');
        document.body.classList.remove('search-input-active');
    }
}

// F21: 고속도로 노선 즐겨찾기 저장/불러오기
const HIGHWAY_FAV_STORAGE_KEY = 'cctv_highway_favorites';
function getFavoriteHighwayRoutes() {
    try {
        const raw = localStorage.getItem(HIGHWAY_FAV_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string' && v.trim()) : [];
    } catch (_) {
        return [];
    }
}
function isHighwayRouteFavorite(routeName) {
    if (!routeName) return false;
    return getFavoriteHighwayRoutes().includes(routeName);
}
function toggleHighwayRouteFavorite(routeName) {
    if (!routeName) return false;
    const list = getFavoriteHighwayRoutes();
    const idx = list.indexOf(routeName);
    let active = false;
    if (idx >= 0) {
        list.splice(idx, 1);
    } else {
        list.unshift(routeName);
        active = true;
    }
    try { localStorage.setItem(HIGHWAY_FAV_STORAGE_KEY, JSON.stringify(list)); } catch (_) {}
    return active;
}

// === 저장 탭: 즐겨찾기(장소·고속도로 노선·국내 CCTV·세계 라이브) + 최근 검색 ===
function renderSavedPage() {
    const root = $('#saved-list');
    if (!root) return;
    const favIds = (typeof getUnifiedFavoriteIds === 'function') ? getUnifiedFavoriteIds() : null;
    const camsLoaded = Array.isArray(state.worldTourCams) || Array.isArray(state.worldTourCams?.items);
    if (favIds && favIds.size && !camsLoaded && typeof loadWorldTourCams === 'function') {
        loadWorldTourCams()
            .then(() => { if (state.mode === 'saved') renderSavedPage(); })
            .catch(err => console.warn('[saved] world tour cams lazy-load failed:', err));
    }
    const valid = item => item && item.name && item.name !== 'undefined';
    const bookmarks = getBookmarks().filter(valid);
    const history = getSearchHistory().filter(valid);
    let favoriteCctvs = [];
    let favoriteWorldCams = [];
    try { favoriteCctvs = getFavoriteCctvs(); } catch (_) {}
    try { favoriteWorldCams = getFavoriteWorldTourCams(); } catch (_) {}
    const favoriteHighways = getFavoriteHighwayRoutes();
    const total = bookmarks.length + favoriteHighways.length + favoriteCctvs.length + favoriteWorldCams.length;
    const section = (title, count, body) => `
        <section class="saved-section">
            <h2 class="saved-section-title">${title}${count ? `<span class="search-section-count" data-lds-roll>${count}</span>` : ''}</h2>
            <div class="saved-section-body">${body}</div>
        </section>`;
    let html = '';
    if (total > 0) {
        const groups = [];
        if (bookmarks.length) groups.push(section('장소', bookmarks.length, bookmarks.map(item => renderSearchItem(item, true, { showDelete: false })).join('')));
        if (favoriteHighways.length) {
            groups.push(section('고속도로 노선', favoriteHighways.length, favoriteHighways.map(routeName => `
                <div class="search-result-item saved-highway-item" data-saved-highway="${escapeHtml(routeName)}">
                    <div class="search-result-info">
                        <div class="search-result-name">${escapeHtml(routeName)}</div>
                        <div class="search-result-address">고속도로 노선 상세 · 실시간 소통·CCTV</div>
                    </div>
                    <div class="search-result-actions">
                        <button type="button" class="btn-delete-history" data-action="unfav-highway" data-hw-route="${escapeHtml(routeName)}" aria-label="${escapeHtml(routeName)} 저장 해제" title="저장 해제">&times;</button>
                    </div>
                </div>
            `).join('')));
        }
        if (favoriteCctvs.length) groups.push(section('국내 CCTV', favoriteCctvs.length, favoriteCctvs.map(renderCctvFavoriteSearchItem).join('')));
        if (favoriteWorldCams.length) groups.push(section('세계 라이브', favoriteWorldCams.length, favoriteWorldCams.map(renderWorldTourFavoriteSearchItem).join('')));
        html += groups.join('');
    } else {
        html += `
        <div class="saved-empty" role="status">
            <p class="saved-empty-title">아직 저장한 항목이 없습니다</p>
            <p class="saved-empty-text">검색 결과나 영상·노선 화면의 별표를 누르면 장소·고속도로 노선·CCTV·세계 라이브가 여기에 모입니다.</p>
            <div class="saved-empty-actions">
                <button type="button" class="saved-empty-action is-primary" data-saved-action="search">장소 검색하기</button>
                <button type="button" class="saved-empty-action" data-saved-action="highway">고속도로 노선 보기</button>
                <button type="button" class="saved-empty-action" data-saved-action="world">세계 라이브 보기</button>
            </div>
        </div>`;
    }
    const bookmarkNameSet = new Set(bookmarks.map(b => b.name));
    html += section('최근 검색', history.length, history.length
        ? history.map(item => renderSearchItem(item, bookmarkNameSet.has(item.name), { showDelete: true })).join('')
        : '<div class="search-section-empty">최근 검색한 장소가 없습니다</div>');
    root.innerHTML = html;
    root.querySelectorAll('.search-result-item').forEach(item => {
        item.setAttribute('tabindex', '0');
        item.setAttribute('role', 'button');
        const name = item.querySelector('.search-result-name')?.textContent?.trim();
        if (name) item.setAttribute('aria-label', `${name} 보기`);
    });
    const meta = $('#saved-page-meta');
    if (meta) {
        /* LDS §32-5 숫자 굴리기 — 즐겨찾기·최근 검색 수 */
        meta.innerHTML = total > 0
            ? `즐겨찾기 <b data-lds-roll>${total}</b>개 · 최근 검색 <b data-lds-roll>${history.length}</b>개`
            : '';
    }
}

function setupSavedPage(handleItemClick) {
    const root = $('#saved-list');
    if (!root) return;
    root.addEventListener('click', event => {
        if (event.target.closest('[data-saved-action="search"]')) {
            pushModeHistory('video');
            switchMode('video');
            const input = $('#search-input');
            if (input) { input.value = ''; input.focus(); }
            return;
        }
        if (event.target.closest('[data-saved-action="highway"]')) {
            pushModeHistory('highway');
            switchMode('highway');
            return;
        }
        if (event.target.closest('[data-saved-action="world"]')) {
            pushModeHistory('world');
            switchMode('world');
            return;
        }
        const unfavHwBtn = event.target.closest('[data-action="unfav-highway"]');
        if (unfavHwBtn) {
            event.stopPropagation();
            toggleHighwayRouteFavorite(unfavHwBtn.dataset.hwRoute);
            renderSavedPage();
            return;
        }
        const savedHwItem = event.target.closest('[data-saved-highway]');
        if (savedHwItem) {
            openHighwayRouteDetail(savedHwItem.dataset.savedHighway);
            return;
        }
        const item = event.target.closest('.search-result-item');
        if (!item) return;
        const isAction = !!event.target.closest('[data-action]');
        const isWorld = item.classList.contains('cctv-favorite-item--world')
            || item.classList.contains('world-tour-search-result')
            || item.dataset.type === 'world';
        if (!isAction) pushModeHistory(isWorld ? 'world' : 'video');
        handleItemClick(event);
        // 공용 처리기가 검색 패널을 다시 열 수 있으니 저장 탭에서는 닫고 목록만 갱신한다.
        $('#search-results')?.classList.remove('active');
        $('#dim-overlay')?.classList.remove('active');
        if (state.mode !== 'saved') return;
        if (isAction) {
            renderSavedPage();
        } else if (!isWorld) {
            switchMode('video');
        }
    });
    root.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const item = event.target.closest('.search-result-item');
        if (!item || event.target !== item) return;
        event.preventDefault();
        item.click();
    });
}

// 옛 세계 팝업 호스트로 들어오는 호출을 페이지 진입으로 돌린다.
function openWorldTourPanel(options = {}) {
    return openWorldPage(options);
}

// 세계 페이지 카드의 '현지 시각'을 15초마다 다시 계산한다(분 단위 표시).
let worldPageClockTimer = null;
function tickWorldPageClocks() {
    const root = document.getElementById('world-list');
    if (!root) return;
    const now = new Date();
    root.querySelectorAll('[data-world-clock]').forEach(el => {
        const zone = el.dataset.worldClock;
        if (!zone) return;
        try {
            const time = new Intl.DateTimeFormat('ko-KR', {
                hour: '2-digit', minute: '2-digit', hour12: false, timeZone: zone
            }).format(now);
            const next = `현지 ${time}`;
            if (el.textContent !== next) el.textContent = next;
        } catch (_) { /* unknown timezone */ }
    });
}

function startWorldPageClock() {
    stopWorldPageClock();
    tickWorldPageClocks();
    worldPageClockTimer = window.setInterval(() => {
        if (document.hidden || state.mode !== 'world') return;
        tickWorldPageClocks();
    }, 15000);
}

function stopWorldPageClock() {
    if (!worldPageClockTimer) return;
    window.clearInterval(worldPageClockTimer);
    worldPageClockTimer = null;
}

function setupModeTabs() {
    const tabs = $('#mode-tabs');
    if (!tabs) return;
    tabs.addEventListener('click', event => {
        const button = event.target.closest('[data-mode-tab]');
        if (!button || button.disabled) return;
        const tab = button.dataset.modeTab;
        if (!MODE_TAB_NAMES.includes(tab)) return;
        // 네 탭 모두 같은 방식으로 페이지를 바꾼다. 팝업은 없다.
        if (tab === state.mode) return;
        if (tab === 'highway') {
            pushModeHistory('highway');
            openHighwayPanel();
            return;
        }
        if (tab === 'world') {
            pushModeHistory('world');
            openWorldTourFromMenu();
            return;
        }
        pushModeHistory(tab);
        switchMode(tab);
    });
}

// 탭 이동을 브라우저 히스토리에 한 칸씩 남긴다(뒤로가기로 이전 탭).
function pushModeHistory(mode) {
    const params = new URLSearchParams(window.location.search);
    params.set('mode', mode);
    if (mode !== 'highway') params.delete('route');
    const url = `${window.location.origin}${window.location.pathname}?${params.toString()}#${mode}`;
    if (url === window.location.href) return;
    try {
        window.history.pushState({ mode }, '', url);
    } catch (_) { /* history unavailable */ }
}

// === Event Listeners (Delegation) ===
function setupEventListeners() {
    setupVideoSortMenu();

    // Legacy control support: the primary navigation now lives in the app menu.
    $('#segment-control')?.addEventListener('click', (e) => {
        const btn = e.target.closest('.segment-btn');
        if (btn) {
            const mode = btn.dataset.mode;
            if (mode) switchMode(mode);
        }
    });

    // Search Input
    const searchInput = $('#search-input');
    searchInput.addEventListener('focus', () => {
        document.body.classList.add('search-input-active');
        showSearchHistory();
    });
    searchInput.addEventListener('input', debounce(handleSearchInput, 300));
    searchInput.addEventListener('keydown', (e) => {
        // Prevent double-submission during IME composition (CJK)
        if (e.isComposing || e.keyCode === 229) return;

        const resultsEl = $('#search-results');
        const resultsOpen = resultsEl && resultsEl.classList.contains('active');

        // ↑/↓ 로 결과 항목 하이라이트 이동
        if (resultsOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            const items = Array.from(resultsEl.querySelectorAll('.search-result-item'));
            if (items.length === 0) return;
            e.preventDefault();
            let idx = items.findIndex(el => el.classList.contains('keyboard-active'));
            if (e.key === 'ArrowDown') {
                idx = idx < 0 ? 0 : (idx + 1) % items.length;
            } else {
                idx = idx <= 0 ? items.length - 1 : idx - 1;
            }
            items.forEach(el => el.classList.remove('keyboard-active'));
            const active = items[idx];
            active.classList.add('keyboard-active');
            try { active.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (_) {}
            return;
        }

        if (e.key === 'Escape' && resultsOpen) {
            e.preventDefault();
            closeAllOverlays();
            return;
        }

        if (e.key === 'Enter') {
            e.preventDefault();
            // 하이라이트된 결과가 있으면 그것을 선택, 없으면 일반 검색 제출
            const active = resultsOpen ? resultsEl.querySelector('.search-result-item.keyboard-active') : null;
            if (active) {
                active.click();
                return;
            }
            handleSearchSubmit();
        }
    });

    // Search Clear
    $('#search-clear').addEventListener('click', () => {
        searchInput.value = '';
        searchInput.focus();
        showSearchHistory();
    });
    $('#search-location')?.addEventListener('click', handleCurrentLocation);

    // Dim Overlay
    $('#dim-overlay').addEventListener('click', closeAllOverlays);

    // F12: 지도 범례 접기/펼치기
    const legendToggle = $('#map-legend-toggle');
    const legendBody = $('#map-legend-body');
    if (legendToggle && legendBody) {
        legendToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            const expanded = legendToggle.getAttribute('aria-expanded') === 'true';
            legendToggle.setAttribute('aria-expanded', expanded ? 'false' : 'true');
            legendBody.hidden = expanded;
        });
    }

    // 지도 범례: 비활성·404 마커 표시 토글(기본 OFF, localStorage 저장)
    const unavailableToggle = $('#map-unavailable-toggle');
    if (unavailableToggle) {
        unavailableToggle.checked = state.showUnavailableCameras;
        unavailableToggle.addEventListener('change', () => {
            applyUnavailableMarkerVisibility(unavailableToggle.checked);
        });
    }

    // F13: 단독 영상 Esc 닫기 및 아래로 쓸기(swipe-down) 닫기
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const moreMenu = $('#video-layer-more-menu');
        if (moreMenu && !moreMenu.hidden) {
            moreMenu.hidden = true;
            $('#video-layer-more')?.setAttribute('aria-expanded', 'false');
            return;
        }
        if ($('#video-layer')?.classList.contains('active')) {
            e.preventDefault();
            closeVideoLayer();
        }
    });
    const videoLayerEl = $('#video-layer');
    if (videoLayerEl) {
        let swipeStartX = 0;
        let swipeStartY = 0;
        let swipeActive = false;
        videoLayerEl.addEventListener('touchstart', (e) => {
            if (!videoLayerEl.classList.contains('active') || e.touches.length !== 1) return;
            swipeStartX = e.touches[0].clientX;
            swipeStartY = e.touches[0].clientY;
            swipeActive = true;
        }, { passive: true });
        videoLayerEl.addEventListener('touchend', (e) => {
            if (!swipeActive || !e.changedTouches.length) return;
            swipeActive = false;
            const dx = Math.abs(e.changedTouches[0].clientX - swipeStartX);
            const dy = e.changedTouches[0].clientY - swipeStartY;
            if (dy > 80 && dx < 60) {
                closeVideoLayer();
            }
        }, { passive: true });
    }

    // Weather
    $('#weather-btn')?.addEventListener('click', toggleWeather);
    $('#weather-close')?.addEventListener('click', closeWeather);
    $('#world-tour-header-switch')?.addEventListener('click', event => {
        const button = event.target.closest('[data-world-tour-view]');
        if (!button) return;
        event.preventDefault();
        event.stopPropagation();
        switchWorldTourViewMode(button.dataset.worldTourView);
    });

    $$('[data-quality-sort-select]').forEach(sortSelect => {
        sortSelect.addEventListener('change', () => {
            setSortMode(sortSelect.value);
        });
    });
    $('#highway-token-retry')?.addEventListener('click', (e) => {
        const btn = e.currentTarget;
        whenMotion(m => m.setButtonLoading(btn, true));
        Promise.resolve(refreshHighwayTokenCache()).finally(() => whenMotion(m => m.setButtonLoading(btn, false)));
    });
    $$('[data-quality-sort]').forEach(button => {
        button.addEventListener('click', () => setSortMode(button.dataset.qualitySort));
    });

    // Video Layer
    $('#video-layer-close').addEventListener('click', closeVideoLayer);
    $('#video-layer').addEventListener('click', (e) => {
        if (e.target.id === 'video-layer') closeVideoLayer();
    });

    // Location Button
    $('#location-btn')?.addEventListener('click', handleCurrentLocation);

    setupModeTabs();

    // 해시(#map/#highway/#world)로 돌아오거나 앞으로 갈 때도 탭을 맞춘다.
    window.addEventListener('hashchange', () => {
        const hashMode = String(window.location.hash || '').replace(/^#/, '');
        if (MODE_TAB_NAMES.includes(hashMode) && hashMode !== state.mode) {
            switchMode(hashMode);
        }
    });
    window.addEventListener('popstate', () => {
        const params = new URLSearchParams(window.location.search);
        const routeParam = params.get('route');
        const hashMode = String(window.location.hash || '').replace(/^#/, '');
        const targetMode = MODE_TAB_NAMES.includes(hashMode) ? hashMode : (MODE_TAB_NAMES.includes(params.get('mode')) ? params.get('mode') : null);
        if (targetMode && targetMode !== state.mode) {
            if (targetMode === 'map' && routeParam) state.highwayInitialMapRoute = routeParam;
            if (targetMode === 'highway' && routeParam) state.highwayInitialRoute = routeParam;
            switchMode(targetMode);
            return;
        }
        if (state.mode === 'highway') {
            if (routeParam && routeParam !== state.highwayDetailRoute) {
                openHighwayRouteDetail(routeParam, { silent: true });
            } else if (!routeParam && state.highwayDetailRoute) {
                closeHighwayRouteDetail({ silent: true });
            }
        } else if (state.mode === 'map') {
            if (routeParam && routeParam !== state.highwayRouteName) {
                showHighwayRouteOnMap(routeParam, { pushHistory: false });
            } else if (!routeParam && state.highwayRouteActive) {
                clearHighwayRouteView({ silent: true });
            }
        }
    });

    // Search Results Click (Delegation for items, share, bookmark, delete, cctv favorite, open compare)
    const handleSearchResultsClick = (e) => {
        const highwayResult = e.target.closest('[data-hw-route]');
        if (highwayResult) {
            e.preventDefault();
            e.stopPropagation();
            $('#search-results').classList.remove('active');
            $('#dim-overlay').classList.remove('active');
            $('#search-input').blur();
            const routeName = highwayResult.dataset.hwRoute;
            if (state.mode !== 'highway') switchMode('highway');
            openHighwayRouteDetail(routeName);
            return;
        }
        const recentItem = e.target.closest('.recent-cctv-item');
        if (recentItem) {
            const deleteBtn = e.target.closest('[data-action="delete-recent-cctv"]');
            if (deleteBtn) {
                e.stopPropagation();
                deleteRecentCctv(recentItem.dataset.cctvId);
                return;
            }
            const id = recentItem.dataset.cctvId;
            const cctv = id ? findCctvById(id) : null;
            if (cctv) {
                $('#search-results').classList.remove('active');
                $('#dim-overlay').classList.remove('active');
                if (cctv.lat && cctv.lng) {
                    selectPlace(cctv.lat, cctv.lng, cctv.name, cctv.address || cctv.name);
                }
                openVideoLayer(cctv);
            }
            return;
        }

        const favItem = e.target.closest('.cctv-favorite-item');
        if (favItem) {
            const isWorld = favItem.classList.contains('cctv-favorite-item--world');
            const shareBtn = e.target.closest('[data-action="share-video"]');
            const removeWorldBtn = e.target.closest('[data-action="remove-favorite-world"]');
            const removeBtn = e.target.closest('[data-action="remove-favorite"]');
            if (shareBtn) {
                e.preventDefault();
                e.stopPropagation();
                if (isWorld) {
                    copyWorldTourShareLinkById(favItem.dataset.worldCamId, {
                        name: favItem.dataset.name
                    });
                } else {
                    const cctv = favItem.dataset.cctvId ? findCctvById(favItem.dataset.cctvId) : null;
                    copyShareUrl(buildCctvVideoShareUrl(cctv));
                }
                return;
            }
            if (removeWorldBtn || removeBtn) {
                e.stopPropagation();
                const targetId = isWorld ? favItem.dataset.worldCamId : favItem.dataset.cctvId;
                if (targetId) {
                    toggleUnifiedFavorite(targetId);
                    showSearchHistory();
                }
                return;
            }
            if (isWorld) {
                const id = favItem.dataset.worldCamId;
                $('#search-results').classList.remove('active');
                $('#dim-overlay').classList.remove('active');
                if (!id) return;
                state.selectedWorldTourId = id;
                state.worldTourRegion = 'All';
                state.worldTourViewMode = 'video';
                openWorldPage({ selectedId: id, viewMode: 'video' });
                return;
            }
            const id = favItem.dataset.cctvId;
            const cctv = id ? findCctvById(id) : null;
            if (cctv) {
                $('#search-results').classList.remove('active');
                $('#dim-overlay').classList.remove('active');
                if (cctv.lat && cctv.lng) {
                    selectPlace(cctv.lat, cctv.lng, cctv.name, cctv.address || cctv.name);
                }
                openVideoLayer(cctv);
            }
            return;
        }

        const item = e.target.closest('.search-result-item');
        if (!item) return;

        const actionBtn = e.target.closest('[data-action]');
        if (actionBtn) {
            e.preventDefault();
            e.stopPropagation();
            const itemData = {
                lat: parseFloat(item.dataset.lat),
                lng: parseFloat(item.dataset.lng),
                name: item.dataset.name,
                address: item.dataset.address,
                worldCamId: item.dataset.worldCamId,
                isWorldTourCam: item.classList.contains('world-tour-search-result') || item.dataset.type === 'world',
                type: item.dataset.type
            };

            if (actionBtn.dataset.action === 'share-video') {
                if (itemData.isWorldTourCam) {
                    copyWorldTourShareLinkById(itemData.worldCamId, itemData);
                } else {
                    openSearchPointVideoView(itemData);
                }
            } else if (actionBtn.dataset.action === 'bookmark') {
                const wasBookmarked = getBookmarks().some(b => b.name === itemData.name);
                if (!wasBookmarked) whenMotion(m => m.heartBurst(actionBtn, { size: 88 }));
                toggleBookmark(itemData);
            } else if (actionBtn.dataset.action === 'delete') {
                deleteHistoryItem(itemData.name);
            }
            return;
        }

        const worldCamId = item.dataset.worldCamId;
        if (worldCamId || item.classList.contains('world-tour-search-result')) {
            e.preventDefault();
            $('#search-results').classList.remove('active');
            $('#dim-overlay').classList.remove('active');
            openWorldTourFromSearchResult(worldCamId, {
                name: item.dataset.name,
                address: item.dataset.address
            });
            return;
        }

        // P1-5: a domestic CCTV name hit jumps straight to that camera: move
        // the grid there, then open its layer (the P0-1 guard shows a loading
        // state while the URL shard arrives, and drops the open if the user
        // moved on meanwhile).
        const cctvId = item.dataset.cctvId;
        if (cctvId) {
            const cctv = state.cctvById?.get(cctvId) || findCctvById(cctvId);
            if (cctv) {
                e.preventDefault();
                $('#search-results').classList.remove('active');
                $('#dim-overlay').classList.remove('active');
                if (cctv.lat && cctv.lng) {
                    selectPlace(cctv.lat, cctv.lng, cctv.name, cctv.address || cctv.name);
                }
                openVideoLayer(cctv);
                return;
            }
        }

        selectSearchResult(item);
    };
    $('#search-results').addEventListener('click', handleSearchResultsClick);
    setupSavedPage(handleSearchResultsClick);

    $('#search-results').addEventListener('change', (e) => {
        const sortSelect = e.target.closest('[data-quality-sort-select]');
        if (sortSelect) {
            setSortMode(sortSelect.value);
        }
    });

    // Mobile Keyboard Handling
    setupMobileKeyboardHandling();

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushQualityTelemetry();
    });
    window.addEventListener('pagehide', flushQualityTelemetry);
}

// === Mode Switching ===
// 네 탭(4분할 · 지도 · 고속도로 · 세계)은 모두 <main> 안의 동등한 페이지다.
// 탭을 누르면 해당 <section class="view"> 만 active 가 되고, URL 해시도 맞춘다.
function switchMode(mode) {
    if (!MODE_TAB_NAMES.includes(mode)) mode = 'video';
    const previousMode = state.mode;
    state.mode = mode;

    // 탭을 옮기면 다른 페이지 위에 떠 있던 날씨 팝업은 먼저 닫는다.
    setVideoSortMenu(false);
    if (mode !== 'highway') clearHighwayTokenRetry();
    if ($('#weather-layer')?.classList.contains('active')) {
        closeWeather({ restoreDomesticMap: false });
    }

    // 4분할/일반 지도로 나가면 노선 오버레이는 정리한다.
    if (mode !== 'map' && state.highwayRouteActive) {
        clearHighwayRouteView({ restoreMarkers: false });
    }
    if (previousMode === 'world' && mode !== 'world') {
        leaveWorldPage();
    }

    // Update Button States
    $$('.segment-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.mode === mode);
    });
    setActiveModeTab(mode);
    updateSearchPlaceholder(mode);
    syncSearchBoxToMode(mode, previousMode);

    // Update Views
    $$('.view').forEach(view => view.classList.remove('active'));
    $(`#${mode}-view`)?.classList.add('active');

    // Move Indicator
    updateSegmentIndicator();
    updateContextActionButton();

    // Map Initialization (Lazy)
    const hasKakaoMaps = Boolean(window.kakao?.maps?.Map);
    if (mode === 'map' && !hasKakaoMaps) {
        // The Kakao SDK is loaded async (it used to block first paint). Wait for
        // it instead of giving up, then initialise the map once it is ready.
        console.warn('[Map] Kakao Maps SDK not ready yet; waiting for it.');
        waitForKakaoSdk().then(ready => {
            if (!ready) {
                console.warn('[Map] Kakao Maps SDK is unavailable; skipping domestic map initialization.');
                return;
            }
            if (state.mode === 'map' && !state.mapInitialized) initMap();
            if (state.mode === 'map' && state.highwayInitialMapRoute) {
                const pendingMapRoute = state.highwayInitialMapRoute;
                state.highwayInitialMapRoute = null;
                loadHighwayRouteExtra().then(() => showHighwayRouteOnMap(pendingMapRoute, { pushHistory: false }));
            }
        });
    } else if (mode === 'map' && !state.mapInitialized) {
        initMap();
        if (state.highwayInitialMapRoute) {
            const pendingMapRoute = state.highwayInitialMapRoute;
            state.highwayInitialMapRoute = null;
            loadHighwayRouteExtra().then(() => showHighwayRouteOnMap(pendingMapRoute, { pushHistory: false }));
        }
    } else if (mode === 'map' && map) {
        map.relayout();
        if (state.highwayInitialMapRoute) {
            const pendingMapRoute = state.highwayInitialMapRoute;
            state.highwayInitialMapRoute = null;
            loadHighwayRouteExtra().then(() => showHighwayRouteOnMap(pendingMapRoute, { pushHistory: false }));
        } else if (!state.highwayRouteActive) {
            map.setCenter(new kakao.maps.LatLng(state.center.lat, state.center.lng));
            renderMapMarkers();
        }
    }

    if (mode === 'highway') {
        enterHighwayPage();
    } else if (mode === 'saved') {
        renderSavedPage();
    } else if (mode === 'world') {
        const pending = state.pendingWorldOptions || {};
        state.pendingWorldOptions = null;
        // 탭으로 처음 들어오면 목록부터, 공유 링크로 들어오면 그 보기부터.
        if (!pending.viewMode) state.worldTourViewMode = 'list';
        state.initialWorldTourViewMode = null;
        openWorldPage(pending);
    }

    syncUrlState();
}

function leaveWorldPage() {
    cleanupWorldTourVideoPlayers(document);
    destroyWorldTourMap();
    stopWorldPageClock();
    document.body.classList.remove('world-tour-active');
    state.worldTourListOpen = false;
}


function updateContextActionButton() {
    const btn = $('#weather-btn');
    if (!btn) return;

    const isWorldTour = state.mode === 'map';
    btn.classList.toggle('world-tour-btn', isWorldTour);
    btn.title = isWorldTour ? '세계 관광 라이브' : '주간 날씨';
    btn.setAttribute('aria-label', isWorldTour ? '세계 관광 라이브' : '주간 날씨');
    btn.innerHTML = isWorldTour ? `
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="10" />
            <path d="M2 12h20" />
            <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
            <path d="m10 9 5 3-5 3z" />
        </svg>
    ` : `
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
        </svg>
    `;

    if ($('#weather-layer')?.classList.contains('active')) {
        closeWeather({ restoreDomesticMap: false });
    }
}

function updateSegmentIndicator() {
    const activeBtn = $('.segment-btn.active');
    const indicator = $('.segment-indicator');

    if (activeBtn && indicator) {
        const paddingLeft = parseFloat(getComputedStyle(indicator.parentElement).paddingLeft) || 4;
        const left = activeBtn.offsetLeft;
        const width = activeBtn.offsetWidth;
        const height = activeBtn.offsetHeight;

        indicator.style.transform = `translateX(${left - paddingLeft}px)`;
        indicator.style.width = `${width}px`;
        indicator.style.height = `${height}px`;
    }
}

// === Search ===
function shouldUseCompactSearchPanel() {
    return window.matchMedia && window.matchMedia('(max-width: 399px)').matches;
}

function renderSearchSortPanel() {
    return `
        <div class="search-sort-panel" aria-label="CCTV 추천 정렬">
            <select class="quality-sort-select search-sort-select" title="추천 기준" data-quality-sort-select>
                ${QUALITY_SORT_MODES.map(mode => `
                    <option value="${mode}" ${state.sortMode === mode ? 'selected' : ''}>${QUALITY_SORT_LABELS[mode]}</option>
                `).join('')}
            </select>
        </div>
    `;
}

function showSearchHistory() {
    // Close weather popup when opening search
    closeWeather();

    // Lazy-load World Tour cams the first time the search panel opens so
    // World Tour favorites (경복궁/광안대교/남산타워 등) appear in the
    // unified 즐겨찾기 섹션 even before the user has opened the world
    // tour view. Fire-and-forget; re-render when ready.
    try {
        const favIds = getUnifiedFavoriteIds();
        const camsLoaded = Array.isArray(state.worldTourCams)
            || Array.isArray(state.worldTourCams?.items);
        if (favIds && favIds.size && !camsLoaded && typeof loadWorldTourCams === 'function') {
            loadWorldTourCams()
                .then(() => {
                    const resultsEl = document.getElementById('search-results');
                    if (resultsEl && resultsEl.classList.contains('active')) {
                        showSearchHistory();
                    }
                })
                .catch(err => console.warn('[favorites] world tour cams lazy-load failed:', err));
        }
    } catch (_) { /* defensive */ }


    const resultsEl = $('#search-results');
    const compactPanel = shouldUseCompactSearchPanel();
    // Filter out undefined or invalid items
    const history = getSearchHistory().filter(item => item && item.name && item.name !== 'undefined')
        .slice(0, compactPanel ? SEARCH_HISTORY_PANEL_ITEM_LIMIT : undefined);
    const bookmarks = getBookmarks().filter(item => item && item.name && item.name !== 'undefined')
        .slice(0, compactPanel ? SEARCH_HISTORY_PANEL_ITEM_LIMIT : undefined);

    let html = '';
    if (compactPanel) {
        html += '<div class="search-history-scroll" aria-label="즐겨찾기 및 최근 검색">';
    }

    // Unified favorites — places (formerly 북마크) + domestic CCTV + World Tour cams.
    // Single section, star icon, no more separate "북마크" terminology.
    const favoriteCctvs = getFavoriteCctvs();
    const favoriteWorldCams = getFavoriteWorldTourCams();
    const totalFavorites = bookmarks.length + favoriteCctvs.length + favoriteWorldCams.length;
    const STAR_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
    html += `<div class="search-section-title">
        ${STAR_SVG}
        <span>즐겨찾기</span>
        ${totalFavorites > 0 ? `<span class="search-section-count">${totalFavorites}</span>` : ''}
    </div>`;
    if (totalFavorites > 0) {
        const cap = compactPanel ? SEARCH_HISTORY_PANEL_ITEM_LIMIT : 24;
        let remaining = cap;
        const cappedBookmarks = bookmarks.slice(0, remaining); remaining -= cappedBookmarks.length;
        const cappedCctvs = favoriteCctvs.slice(0, Math.max(0, remaining)); remaining -= cappedCctvs.length;
        const cappedWorld = favoriteWorldCams.slice(0, Math.max(0, remaining));
        // 즐겨찾기 섹션: 별 버튼만 노출 (showDelete=false). 별을 누르면 토글 해제.
        html += cappedBookmarks.map(item => renderSearchItem(item, true, { showDelete: false })).join('');
        html += cappedCctvs.map(cctv => renderCctvFavoriteSearchItem(cctv)).join('');
        html += cappedWorld.map(cam => renderWorldTourFavoriteSearchItem(cam)).join('');
    } else {
        html += '<div class="search-section-empty">아직 즐겨찾기한 항목이 없습니다 — 검색 결과의 별 아이콘을 눌러 추가하세요.</div>';
    }

    // History Section (always show) — 별(즐겨찾기 토글) + X(목록에서 제거) 둘 다 노출.
    html += `<div class="search-section-title">최근 검색</div>`;
    if (history.length > 0) {
        const bookmarkNameSet = new Set(bookmarks.map(b => b && b.name).filter(Boolean));
        html += history.map(item => renderSearchItem(item, bookmarkNameSet.has(item.name), { showDelete: true })).join('');
    } else {
        html += '<div class="search-section-empty">최근 검색 주소가 없습니다</div>';
    }

    if (compactPanel) {
        html += '</div>';
    }

    resultsEl.innerHTML = html;
    resultsEl.classList.add('active');
    $('#dim-overlay').classList.add('active');
    renderQualityControls();
}

function renderWorldTourFavoriteSearchItem(cam) {
    const title = cam.title || cam.city || cam.country || 'World Cam';
    const city = cam.city || cam.country || cam.region || '';
    return `
        <div class="search-result-item cctv-favorite-item cctv-favorite-item--world" data-world-cam-id="${escapeHtml(cam.id)}" data-name="${escapeHtml(title)}">
            <div class="search-result-info">
                <div class="search-result-name">${escapeHtml(title)}</div>
                <div class="search-result-address">전세계 · ${escapeHtml(city)}</div>
            </div>
            <div class="search-result-actions">
                <button class="btn-share-search" data-action="share-video" title="공유 링크 복사" aria-label="${escapeHtml(title)} 공유 링크 복사">${SEARCH_VIDEO_SHARE_SVG}</button>
                <button class="btn-bookmark active" data-action="remove-favorite-world" title="즐겨찾기 해제" aria-pressed="true" aria-label="즐겨찾기 해제">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round">
                        <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
                    </svg>
                </button>
            </div>
        </div>
    `;
}

function renderCctvFavoriteSearchItem(cctv) {
    const parsed = parseCctvLabel(cctv.name || 'CCTV');
    const sourceMeta = getSourceMeta(cctv);
    const health = getCameraHealthMeta(cctv);
    const confidence = getCameraPlaybackConfidence(cctv, health);
    const statusLabel = getCctvStatusLabel(cctv);
    const directionHtml = parsed.direction
        ? `<span class="cctv-favorite-direction"> (${escapeHtml(parsed.direction)})</span>`
        : '';
    return `
        <div class="search-result-item cctv-favorite-item" data-cctv-id="${escapeHtml(cctv.id)}">
            <div class="search-result-info">
                <div class="search-result-name">
                    <span class="source-dot" style="background:${sourceMeta.color}" aria-hidden="true"></span>
                    ${renderCctvRouteBadgesHtml(parsed)}${escapeHtml(parsed.main)}${directionHtml}
                    <span class="cctv-status-dot tone-${confidence.tone}" style="display:inline-block; margin-left:6px; vertical-align:middle;" title="${confidence.label} · ${confidence.title}"></span>
                </div>
                <div class="search-result-address">${escapeHtml(sourceMeta.label)}${statusLabel ? ` · ${escapeHtml(statusLabel)}` : ''}</div>
            </div>
            <div class="search-result-actions">
                <button class="btn-share-search" data-action="share-video" title="공유 링크 복사" aria-label="${parsed.main} 공유 링크 복사">${SEARCH_VIDEO_SHARE_SVG}</button>
                <button class="btn-bookmark active" data-action="remove-favorite" title="즐겨찾기 해제" aria-pressed="true" aria-label="즐겨찾기 해제">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round">
                        <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
                    </svg>
                </button>
            </div>
        </div>
    `;
}

function renderSearchItem(item, isBookmarked, options = {}) {
    // showDelete=false → 즐겨찾기 섹션 (별 토글만, X 없음)
    // showDelete=true  → 최근 검색 섹션 (별 + X 둘 다)
    const { showDelete = true } = options;
    const bookmarkClass = isBookmarked ? 'active' : '';
    const isWorld = item?.type === 'world' || item?.isWorldTourCam || item?.worldCamId;
    const hasPoint = Number.isFinite(Number(item?.lat)) && Number.isFinite(Number(item?.lng));
    const dataAttrs = isWorld
        ? `data-type="world" data-world-cam-id="${escapeHtml(item.worldCamId || '')}" data-name="${escapeHtml(item.name)}" data-address="${escapeHtml(item.address || '')}"`
        : `data-lat="${escapeHtml(item.lat)}" data-lng="${escapeHtml(item.lng)}" data-name="${escapeHtml(item.name)}" data-address="${escapeHtml(item.address || '')}"`;
    const deleteHtml = showDelete ? `
                <button class="btn-delete" data-action="delete" title="삭제">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                    </svg>
                </button>
            ` : '';
    return `
        <div class="search-result-item ${isWorld ? 'world-tour-search-result' : ''}" ${dataAttrs}>
            <div class="search-result-info">
                <div class="search-result-name">${escapeHtml(item.name)}</div>
                <div class="search-result-address">${isWorld ? '전세계 라이브 · ' : ''}${escapeHtml(item.address || '')}</div>
            </div>
            <div class="search-result-actions">
                ${(isWorld || hasPoint) ? `<button class="btn-share-search" data-action="share-video" title="${isWorld ? '글로벌 영상 링크 복사' : '4분할 영상 링크 복사'}" aria-label="${isWorld ? '글로벌 영상 링크 복사' : '4분할 영상 링크 복사'}">${SEARCH_VIDEO_SHARE_SVG}</button>` : ''}
                <button class="btn-bookmark ${bookmarkClass}" data-action="bookmark" data-lds-heart="true" data-lds-burst-shape="star" title="${isBookmarked ? '즐겨찾기 해제' : '즐겨찾기 추가'}" aria-pressed="${isBookmarked}" aria-label="${isBookmarked ? '즐겨찾기 해제' : '즐겨찾기 추가'}">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="${isBookmarked ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linejoin="round">
                        <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
                    </svg>
                </button>${deleteHtml}
            </div>
        </div>
    `;
}

// Fix 4: 검색이 끝나기 전까지 드롭다운에 "검색 중…"을 보여준다.
// 카카오가 멈춰도 사용자는 검색이 진행 중인지 알 수 있다. 결과·
// 히스토리가 오면 renderSearchResults/showSearchHistory가 갈아쓴다.
function showSearchProgress() {
    const resultsEl = $('#search-results');
    if (!resultsEl) return;
    /* LDS §32-6 뼈대 먼저 보이기 — 검색 중 목록 자리에 스켈레톤 뼈대 */
    resultsEl.innerHTML = '<div class="lds-skeleton-group" style="padding:12px 14px" aria-hidden="true">'
        + '<span class="lds-skeleton lds-skeleton--title"></span>'
        + '<span class="lds-skeleton lds-skeleton--text"></span>'
        + '<span class="lds-skeleton lds-skeleton--text" style="width:70%"></span>'
        + '<span class="lds-skeleton lds-skeleton--text" style="width:52%"></span></div>'
        + '<div class="search-empty">검색 중…</div>';
    resultsEl.classList.add('active');
    document.querySelector('#dim-overlay')?.classList.add('active');
}

async function handleSearchInput(e) {
    const query = e.target.value.trim();
    if (query.length < 1) {
        showSearchHistory();
        return;
    }

    // 탭별 검색 대상: 4분할·지도=국내 장소/CCTV, 고속도로=노선·지점, 세계=나라·도시·관광지
    if (state.mode === 'highway') {
        renderHighwaySearchResults(query);
        return;
    }
    if (state.mode === 'world') {
        renderWorldSearchResults(query);
        return;
    }

    // Debounce is handled by event listener, but ensuring async behavior
    const requestToken = ++searchRequestToken;
    showSearchProgress();
    try {
        const results = await performHybridSearch(query);
        if (requestToken !== searchRequestToken || $('#search-input').value.trim() !== query) return;
        renderSearchResults(results);
    } catch (error) {
        console.error("Search failed:", error);
    }
}

async function handleSearchSubmit() {
    const query = $('#search-input').value.trim();
    if (!query) {
        /* LDS §32-4 흔들어 알리기 — 빈 검색 제출 */
        const searchInput = $('#search-input');
        if (searchInput) whenMotion(m => m.shake(searchInput));
        return;
    }

    const requestToken = ++searchRequestToken;

    // Hide mobile keyboard
    $('#search-input').blur();

    if (state.mode === 'highway') {
        const hits = searchHighwayRoutes(query, SEARCH_RESULT_LIMIT);
        if (hits.length === 1) {
            openHighwayRouteDetail(hits[0].route.routeName);
            $('#search-results')?.classList.remove('active');
        } else {
            renderHighwaySearchResults(query);
        }
        return;
    }
    if (state.mode === 'world') {
        const cams = await loadWorldTourCams().catch(() => []);
        const needle = normalizeWorldTourText(query);
        const hits = (Array.isArray(cams) ? cams : [])
            .filter(cam => getWorldTourSearchText(cam).includes(needle))
            .slice(0, SEARCH_RESULT_LIMIT);
        if (hits.length === 1) {
            $('#search-results')?.classList.remove('active');
            openWorldTourFromSearchResult(hits[0].id, { name: hits[0].title });
        } else {
            renderWorldSearchResults(query, hits);
        }
        return;
    }

    try {
        showSearchProgress();
        const results = await performHybridSearch(query);
        if (requestToken !== searchRequestToken || $('#search-input').value.trim() !== query) return;

        // Enter means "go there" for an exact place search. Keep the result
        // list for ambiguous queries so a nearby but wrong place is not opened.
        const normalizedQuery = query.replace(/\s+/g, '').toLowerCase();
        const exact = results.find(item => {
            if (item?.isWorldTourCam) return false;
            const name = String(item?.place_name || '').replace(/\s+/g, '').toLowerCase();
            const address = String(item?.address_name || '').replace(/\s+/g, '').toLowerCase();
            return name === normalizedQuery || name.includes(normalizedQuery) || address.includes(normalizedQuery);
        });
        if (exact && Number.isFinite(Number(exact.y)) && Number.isFinite(Number(exact.x))) {
            selectPlace(exact.y, exact.x, exact.place_name, exact.address_name || '');
            return;
        }
        renderSearchResults(results);

    } catch (error) {
        console.error("Search submit failed:", error);
    }
}

// P1-5: search the domestic CCTV catalogue by camera name, so "마석역" can
// offer the 마석사거리 camera directly instead of only moving the map.
// Normalised substring match (spaces stripped); a trailing "역" is also tried
// without the suffix, because place-style queries ("마석역") rarely appear
// verbatim in camera names ("마석사거리"). Only playable, addressable cameras
// are offered; the audit-flag exclusion (with the P0-3 canary defense)
// applies here too. Synchronous scan of ~20k names: a few ms.
function searchDomesticCctvsByName(query, limit = 5) {
    const needle = String(query || '').replace(/\s+/g, '').toLowerCase();
    if (needle.length < 2 || !state.cctvById) return [];
    const base = needle.length > 2 && needle.endsWith('역') ? needle.slice(0, -1) : needle;
    const scored = [];
    for (const cctv of state.cctvById.values()) {
        if (!cctv) continue;
        if (!CctvPlayabilityEngine.isPlayableCandidate(cctv)) continue;
        const name = String(cctv.name || '').replace(/\s+/g, '').toLowerCase();
        if (!name) continue;
        let score = -1;
        if (name.startsWith(needle)) score = 0;
        else if (name.includes(needle)) score = 1;
        else if (base !== needle && name.includes(base)) score = 2;
        if (score < 0) continue;
        scored.push({ cctv, score });
    }
    scored.sort((a, b) => a.score - b.score || String(a.cctv.name || '').length - String(b.cctv.name || '').length);
    return scored.slice(0, limit).map(({ cctv }) => ({
        place_name: cctv.name,
        address_name: `${getSourceMeta(cctv).label} · CCTV`,
        statusLabel: getCctvStatusLabel(cctv),
        y: cctv.lat,
        x: cctv.lng,
        isDomesticCctv: true,
        cctvId: cctv.id
    }));
}

// === Hybrid Search Logic ===
function performHybridSearch(query) {
    return new Promise(async (resolve) => {
        const hasKakaoServices = !!(window.kakao && kakao.maps && kakao.maps.services);
        const ps = hasKakaoServices ? new kakao.maps.services.Places() : null;
        const geocoder = hasKakaoServices ? new kakao.maps.services.Geocoder() : null;

        // 1. Places Search
        const placePromise = new Promise((res) => {
            if (!ps) {
                res([]);
                return;
            }
            ps.keywordSearch(query, (data, status) => {
                if (status === kakao.maps.services.Status.OK) {
                    res(data);
                } else {
                    res([]);
                }
            });
        });

        // 2. Address/Region Search
        const regionPromise = new Promise((res) => {
            if (!geocoder) {
                res([]);
                return;
            }
            geocoder.addressSearch(query, (data, status) => {
                if (status === kakao.maps.services.Status.OK) {
                    // Normalize to match Place format
                    const normalized = data.map(item => ({
                        place_name: item.address_name, // Use address as name for regions
                        address_name: item.address_name,
                        y: item.y,
                        x: item.x,
                        isRegion: true // Flag to style differently if needed
                    }));
                    res(normalized);
                } else {
                    res([]);
                }
            });
        });

        const worldPromise = (typeof loadWorldTourCams === 'function'
            ? loadWorldTourCams().catch(err => {
                console.warn('[search] world tour data unavailable:', err);
                return [];
            })
            : Promise.resolve([])
        );

        // P1-5: domestic CCTV catalogue by camera name (synchronous scan).
        const cctvHits = searchDomesticCctvsByName(query);

        // Fix 4: 카카오 콜백에 타임아웃이 없어 SDK가 멈추면 검색 자체가
        // 영원히 안 끝난다 (25초 넘게 그리드가 안 바뀌는 관찰). 6초가
        // 지나면 온 것만으로 결과를 낸다 — 카메라 이름 검색은 동기라
        // 항상 포함된다.
        const withSearchTimeout = (promise) => Promise.race([
            promise,
            new Promise(resolve => setTimeout(() => resolve([]), SEARCH_TIMEOUT_MS))
        ]);
        // Execute Parallel. World Tour data must be loaded here because the
        // search box is often the first place a user discovers global cams.
        const [places, regions] = await Promise.all([
            withSearchTimeout(placePromise),
            withSearchTimeout(regionPromise),
            withSearchTimeout(worldPromise)
        ]);

        // 3. Korean World Tour cams (경복궁/광안대교/남산타워 등) — surface
        //    in the same dropdown so the user can jump straight to the
        //    global player for Korean famous landmarks.
        const worldCams = (typeof searchWorldTourCamsByQuery === 'function'
            ? searchWorldTourCamsByQuery(query)
            : []
        ).map(cam => ({
            place_name: cam.title,
            address_name: `${cam.city || ''} · ${getWorldTourCountryLabel(cam.country)}`.replace(/^ ·\s+/, ''),
            y: cam.lat,
            x: cam.lng,
            isWorldTourCam: true,
            type: 'world',
            worldCamId: cam.id
        }));

        // Merge order: world-tour Korean cams → domestic CCTV name matches →
        // regions → places. World Tour entries and camera name matches are the
        // most specific (landmark / camera name match), so they win.
        const combined = [...worldCams, ...cctvHits, ...regions, ...places];
        resolve(combined);
    });
}

// 고속도로 탭 검색: 노선명·IC/JC·지점명으로 노선을 찾는다.
function renderHighwaySearchResults(query) {
    const resultsEl = $('#search-results');
    if (!resultsEl) return;
    const hits = searchHighwayRoutes(query, SEARCH_RESULT_LIMIT);
    if (hits.length) {
        resultsEl.innerHTML = hits.map(hit => `
            <div class="search-result-item" data-type="highway" data-hw-route="${escapeHtml(hit.route.routeName)}" data-name="${escapeHtml(hit.route.routeName)}">
                <div class="search-result-icon">🛣️</div>
                <div class="search-result-info">
                    <div class="search-result-name">${escapeHtml(hit.route.routeName)}</div>
                    <div class="search-result-address">${hit.pointHits.length ? escapeHtml(hit.pointHits.join(' · ')) : `고속도로 노선 · CCTV ${hit.route.cctvs.length}대`}</div>
                </div>
                <div class="search-result-actions"><span class="search-result-tag">노선</span></div>
            </div>
        `).join('');
    } else {
        resultsEl.innerHTML = `<div class="search-empty">‘${escapeHtml(query)}’에 맞는 노선이나 지점이 없습니다. 고속도로 이름(예: 경부선)이나 지점 이름으로 다시 검색해 보세요.</div>`;
    }
    resultsEl.classList.add('active');
    $('#dim-overlay').classList.add('active');
}

// 세계 탭 검색: 나라·도시·관광지 이름으로 세계 라이브 카메라를 찾는다.
async function renderWorldSearchResults(query, preloaded) {
    const resultsEl = $('#search-results');
    if (!resultsEl) return;
    const cams = Array.isArray(preloaded)
        ? preloaded
        : (await loadWorldTourCams().catch(() => []));
    const needle = normalizeWorldTourText(query);
    const hits = (Array.isArray(cams) ? cams : [])
        .filter(cam => needle && getWorldTourSearchText(cam).includes(needle))
        .slice(0, SEARCH_RESULT_LIMIT);

    if (hits.length) {
        resultsEl.innerHTML = hits.map(cam => `
            <div class="search-result-item world-tour-search-result" data-type="world" data-world-cam-id="${escapeHtml(cam.id)}" data-name="${escapeHtml(cam.title)}" data-address="${escapeHtml(`${cam.city || ''} · ${getWorldTourCountryLabel(cam.country)}`)}">
                <div class="search-result-icon">🌐</div>
                <div class="search-result-info">
                    <div class="search-result-name">${escapeHtml(cam.title)}</div>
                    <div class="search-result-address">${escapeHtml(cam.city || '')} · ${escapeHtml(getWorldTourCountryLabel(cam.country))}</div>
                </div>
                <div class="search-result-actions"><span class="search-result-tag">세계</span></div>
            </div>
        `).join('');
    } else {
        resultsEl.innerHTML = `<div class="search-empty">‘${escapeHtml(query)}’에 맞는 세계 라이브가 없습니다. 도시나 나라 이름으로 다시 검색해 보세요.</div>`;
    }
    resultsEl.classList.add('active');
    $('#dim-overlay').classList.add('active');
}

function renderSearchResults(data) {
    const resultsEl = $('#search-results');

    if (data.length > 0) {
        resultsEl.innerHTML = data.slice(0, SEARCH_RESULT_LIMIT).map(place => {
            if (place.isDomesticCctv) {
                // P1-5: a domestic CCTV name hit. data-cctv-id routes the click
                // to openVideoLayer (see handleSearchResultsClick).
                return `
                <div class="search-result-item cctv-search-result" data-cctv-id="${escapeHtml(place.cctvId)}" data-lat="${escapeHtml(place.y)}" data-lng="${escapeHtml(place.x)}" data-name="${escapeHtml(place.place_name)}" data-address="${escapeHtml(place.address_name || '')}">
                    <div class="search-result-icon">📹</div>
                    <div class="search-result-info">
                        <div class="search-result-name">${renderCctvDisplayNameHtml(place.place_name)}</div>
                        <div class="search-result-address">${escapeHtml(place.address_name || '')}${place.statusLabel ? ` · ${escapeHtml(place.statusLabel)}` : ''}</div>
                    </div>
                    <div class="search-result-actions">
                        <button class="btn-share-search" data-action="share-video" title="4분할 영상으로 열기" aria-label="4분할 영상으로 열기">${SEARCH_VIDEO_SHARE_SVG}</button>
                        <span class="search-result-tag">CCTV</span>
                    </div>
                </div>`;
            }
            if (place.isWorldTourCam) {
                // Distinct row: jumps into the world-tour player on click.
                return `
                <div class="search-result-item world-tour-search-result" data-type="world" data-world-cam-id="${escapeHtml(place.worldCamId)}" data-name="${escapeHtml(place.place_name)}" data-address="${escapeHtml(place.address_name || '')}">
                    <div class="search-result-icon">🌐</div>
                    <div class="search-result-info">
                        <div class="search-result-name">${escapeHtml(place.place_name)}</div>
                        <div class="search-result-address">전세계 라이브 · ${escapeHtml(place.address_name || '')}</div>
                    </div>
                    <div class="search-result-actions">
                        <button class="btn-share-search" data-action="share-video" title="글로벌 영상 링크 복사" aria-label="글로벌 영상 링크 복사">${SEARCH_VIDEO_SHARE_SVG}</button>
                        <span class="search-result-tag">해외</span>
                    </div>
                </div>`;
            }
            const icon = place.isRegion ? '🏙️' : '📍';
            return `
            <div class="search-result-item" data-lat="${escapeHtml(place.y)}" data-lng="${escapeHtml(place.x)}" data-name="${escapeHtml(place.place_name)}" data-address="${escapeHtml(place.address_name || '')}">
                <div class="search-result-icon">${icon}</div>
                <div class="search-result-info">
                    <div class="search-result-name">${escapeHtml(place.place_name)}</div>
                    <div class="search-result-address">${escapeHtml(place.address_name || '')}</div>
                </div>
                <div class="search-result-actions">
                    <button class="btn-share-search" data-action="share-video" title="4분할 영상으로 열기" aria-label="4분할 영상으로 열기">${SEARCH_VIDEO_SHARE_SVG}</button>
                </div>
            </div>
        `}).join('');
        resultsEl.classList.add('active');
        $('#dim-overlay').classList.add('active');
    } else {
        resultsEl.innerHTML = '<div class="search-empty">찾는 장소가 없습니다. 동·역·도로 이름이나 랜드마크로 다시 검색해 보세요.</div>';
        resultsEl.classList.add('active');
    }
}

function selectSearchResult(item) {
    const lat = parseFloat(item.dataset.lat);
    const lng = parseFloat(item.dataset.lng);
    const name = item.dataset.name;
    const address = item.dataset.address || '';

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        openWorldTourFromSearchResult(item.dataset.worldCamId, { name, address });
        return;
    }

    selectPlace(lat, lng, name, address);
}

function selectPlace(lat, lng, name, address) {
    lat = Number(lat);
    lng = Number(lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        console.warn('[search] ignored place selection with invalid coordinates:', { lat, lng, name, address });
        return;
    }

    state.center = { lat, lng };
    state.keyword = name;
    // Fix 3: 새 장소를 고르면 ?cams= 복원은 끝난다. 지우지 않으면 다음
    // 재순위 때 이전 복원 카메라가 새 검색 결과 위에 다시 붙는다.
    clearRestoredGridCctvs();

    $('#search-input').value = name;
    closeAllOverlays();

    // Save to History
    saveSearchHistory({ lat, lng, name, address });

    // Update CCTVs
    updateNearestCctvs();
    // P2-3: a camera that burned its 2 URL retries in an earlier search gets
    // a fresh budget when the user searches again — otherwise one transient
    // shard failure permanently disables retries for the session.
    state.nearestCctvs.forEach(cctv => { if (cctv) delete cctv._urlAttempts; });
    renderServiceStatusBanner();
    renderVideoGrid();
    renderMapMarkers(); // Update markers on map

    // Update Map if Active
    if (map) {
        const moveLatLon = new kakao.maps.LatLng(lat, lng);
        map.setCenter(moveLatLon);
    }

    if (syncWindyMap) {
        syncWindyMap();
    }

    // Update Search Marker (Red Pin)
    updateSearchMarker(lat, lng);
    syncUrlState();
}

async function resolveWorldTourCamForSearch(worldCamId, meta = {}) {
    try {
        const cams = await loadWorldTourCams();
        if (worldCamId) {
            const byId = cams.find(cam => String(cam.id) === String(worldCamId));
            if (byId) return byId;
        }

        const needle = normalizeWorldTourText([meta.name, meta.address].filter(Boolean).join(' '));
        if (!needle) return null;
        return cams.find(cam => {
            const haystack = getWorldTourSearchText(cam);
            return haystack.includes(needle) || needle.includes(normalizeWorldTourText(cam.title));
        }) || null;
    } catch (err) {
        console.warn('[search] failed to resolve world tour cam:', err);
        return null;
    }
}

async function openWorldTourFromSearchResult(worldCamId, meta = {}) {
    const cam = await resolveWorldTourCamForSearch(worldCamId, meta);
    const resolvedId = cam?.id || worldCamId;
    if (!resolvedId) {
        console.warn('[search] ignored world tour selection without a resolvable camera:', meta);
        return;
    }

    state.selectedWorldTourId = resolvedId;
    state.worldTourRegion = 'All';
    state.worldTourViewMode = 'video';

    if (cam) {
        saveSearchHistory({
            name: cam.title || meta.name || '전세계 라이브',
            address: `${cam.city || ''} · ${getWorldTourCountryLabel(cam.country)}`.replace(/^ ·\s+/, ''),
            worldCamId: cam.id,
            isWorldTourCam: true,
            type: 'world'
        });
    }

    $('#search-results')?.classList.remove('active');
    $('#dim-overlay')?.classList.remove('active');
    openWorldPage({ selectedId: resolvedId, viewMode: 'video' });
}

// === Geolocation ===
async function handleCurrentLocation() {
    const buttons = [$('#location-btn'), $('#search-location')].filter(Boolean);
    if (!navigator.geolocation) {
        alert('이 브라우저는 위치 정보를 지원하지 않습니다.');
        return;
    }

    buttons.forEach(button => button.classList.add('loading'));

    navigator.geolocation.getCurrentPosition(async (position) => {
        const { latitude, longitude } = position.coords;

        // Use Geocoder to get address name
        const geocoder = new kakao.maps.services.Geocoder();
        geocoder.coord2Address(longitude, latitude, (result, status) => {
            buttons.forEach(button => button.classList.remove('loading'));
            if (status === kakao.maps.services.Status.OK) {
                const addr = result[0].address;
                const addressName = addr.address_name;
                // Prefer a slightly more descriptive name if possible
                const name = addr.region_3depth_name || addr.region_2depth_name || '현재 위치';

                selectPlace(latitude, longitude, name, addressName);
            } else {
                // Fallback if Geocoder fails
                selectPlace(latitude, longitude, '현재 위치', '');
            }
        });
    }, (error) => {
        buttons.forEach(button => button.classList.remove('loading'));
        console.error('Geolocation error:', error);
        const msg = error.code === 1 ? '위치 정보 권한이 거부되었습니다.' : '위치 정보를 가져오는데 실패했습니다.';
        alert(msg);
    }, {
        enableHighAccuracy: true,
        timeout: 5000,
        maximumAge: 0
    });
}

function buildGeoIndex(cctvList) {
    const index = new Map();
    const cctvById = new Map();

    cctvList.forEach(cctv => {
        if (cctv.id) {
            cctvById.set(cctv.id, cctv);
        }
        if (!Number.isFinite(cctv.lat) || !Number.isFinite(cctv.lng)) return;

        const key = getGeoCellKey(cctv.lat, cctv.lng);
        if (!index.has(key)) {
            index.set(key, []);
        }
        index.get(key).push(cctv);
    });

    state.geoIndex = index;
    state.cctvById = cctvById;
}

function getGeoCellKey(lat, lng) {
    const latCell = Math.floor(lat / GEO_CELL_SIZE);
    const lngCell = Math.floor(lng / GEO_CELL_SIZE);
    return `${latCell}:${lngCell}`;
}

const _geoCandidatesCache = new Map();
const GEO_CANDIDATES_CACHE_MAX = 60;

function getNearbyCandidates(lat, lng, targetCount = GEO_CANDIDATE_TARGET) {
    if (!state.geoIndex || state.geoIndex.size === 0) {
        return state.cctvData || [];
    }

    const cacheKey = `${Math.round(lat * 100)}:${Math.round(lng * 100)}:${targetCount}`;
    if (_geoCandidatesCache.has(cacheKey)) {
        return _geoCandidatesCache.get(cacheKey);
    }

    const latCell = Math.floor(lat / GEO_CELL_SIZE);
    const lngCell = Math.floor(lng / GEO_CELL_SIZE);
    const candidates = [];
    const seenKeys = new Set();

    for (let ring = 0; ring <= GEO_SEARCH_RING_LIMIT && candidates.length < targetCount; ring += 1) {
        for (let latOffset = -ring; latOffset <= ring; latOffset += 1) {
            for (let lngOffset = -ring; lngOffset <= ring; lngOffset += 1) {
                if (ring > 0 && Math.max(Math.abs(latOffset), Math.abs(lngOffset)) !== ring) {
                    continue;
                }

                const key = `${latCell + latOffset}:${lngCell + lngOffset}`;
                if (seenKeys.has(key)) continue;
                seenKeys.add(key);

                const cellItems = state.geoIndex.get(key);
                if (cellItems && cellItems.length > 0) {
                    candidates.push(...cellItems);
                }
            }
        }
    }

    const result = candidates.length > 0 ? candidates : (state.cctvData || []);
    if (_geoCandidatesCache.size >= GEO_CANDIDATES_CACHE_MAX) {
        const firstKey = _geoCandidatesCache.keys().next().value;
        _geoCandidatesCache.delete(firstKey);
    }
    _geoCandidatesCache.set(cacheKey, result);
    return result;
}

function getUrlParam(url, key) {
    if (!url) return null;

    try {
        return new URL(url, window.location.origin).searchParams.get(key);
    } catch (error) {
        return null;
    }
}

function getYouTubeVideoId(url) {
    if (!url) return null;

    try {
        const parsed = new URL(url, window.location.origin);
        const host = parsed.hostname.replace(/^www\./, '');
        if (host === 'youtu.be') return parsed.pathname.replace(/^\//, '').split('/')[0] || null;
        if (host.endsWith('youtube.com')) {
            if (parsed.searchParams.get('v')) return parsed.searchParams.get('v');
            const embedMatch = parsed.pathname.match(/\/embed\/([^/?#]+)/);
            if (embedMatch) return embedMatch[1];
            const shortsMatch = parsed.pathname.match(/\/shorts\/([^/?#]+)/);
            if (shortsMatch) return shortsMatch[1];
        }
    } catch {
        const match = String(url).match(/(?:v=|youtu\.be\/|embed\/)([A-Za-z0-9_-]{6,})/);
        if (match) return match[1];
    }

    return null;
}

function shouldExcludeCctv(cctv) {
    if (!cctv) return true;

    const url = cctv.directUrl || cctv.url || '';
    // The boot index ships without stream URLs, so fall back to the camera id for
    // YouTube-backed cameras (GIGAEYES_<videoId> / YT_CUSTOM_<videoId>).
    const videoId = url ? getYouTubeVideoId(url) : getYouTubeVideoIdFromCctvId(cctv);
    if (videoId && BLOCKED_YOUTUBE_VIDEO_IDS.has(videoId)) return true;

    return false;
}

function getYouTubeVideoIdFromCctvId(cctv) {
    const source = String(cctv && cctv.source || '').toUpperCase();
    if (!/YOUTUBE|GIGAEYES|YT_CUSTOM/.test(source)) return '';
    const raw = String(cctv.original_id || cctv.id || '');
    // GIGAEYES_16Z1AnS4nvs -> 16Z1AnS4nvs (YouTube ids are 11 characters)
    const tail = raw.includes('_') ? raw.slice(raw.lastIndexOf('_') + 1) : raw;
    if (/^[A-Za-z0-9_-]{11}$/.test(tail)) return tail;
    const match = raw.match(/(?:^|_)([A-Za-z0-9_-]{11})$/);
    return match ? match[1] : '';
}

function normalizeDaejeonStreamId(rawId) {
    const raw = String(rawId || '').trim();
    if (!raw) return null;

    const daejeonMatch = raw.match(/DAEJEON_(CCTV\d+)/i);
    const cctvMatch = raw.match(/^CCTV(\d+)$/i) || (daejeonMatch ? daejeonMatch[1].match(/^CCTV(\d+)$/i) : null);
    if (cctvMatch) return `CTV${cctvMatch[1].padStart(4, '0')}`;

    const ctvMatch = raw.match(/^CTV(\d+)(_SVR)?$/i);
    if (ctvMatch) return `CTV${ctvMatch[1].padStart(4, '0')}${(ctvMatch[2] || '').toUpperCase()}`;

    return null;
}

// 저장된 대전 주소에는 확인된 폴더와 이름이 들어 있다(daejeon_streams.py). 번호로 추측하는 것보다 우선한다.
function parseDaejeonMediaUrl(url) {
    const match = String(url || '').match(/\/(0[12])\/media\/(CTV\w+)\//);
    // 예전 데이터는 51번 이상도 전부 01 폴더로 적혀 있었다. 캐시에 남은 그런 주소는 믿지 않는다.
    if (!match || (match[1] === '01' && Number(match[2].slice(3, 7)) > 50)) return null;
    return { folder: match[1], name: match[2] };
}

function getDaejeonStreamId(cctv, url, selectedOriginalId) {
    const candidates = [
        parseDaejeonMediaUrl(url)?.name,
        getUrlParam(url, 'cctvpasswd'),
        getUrlParam(url, 'id'),
        selectedOriginalId,
        cctv && cctv.original_id,
        cctv && cctv.id
    ];

    for (const candidate of candidates) {
        const streamId = normalizeDaejeonStreamId(candidate);
        if (streamId) return streamId;
    }

    return null;
}

function getDaejeonMediaPath(url, cctvIp, streamId) {
    const media = parseDaejeonMediaUrl(url);
    if (media) return media.folder;
    const ip = String(cctvIp || getUrlParam(url, 'cctvip') || '');
    if (ip === '118' || url.includes('210.99.67.118') || url.includes('192.168.12.101')) return '01';
    if (ip === '119' || url.includes('210.99.67.119') || url.includes('192.168.12.102')) return '02';

    const numMatch = String(streamId || '').match(/CTV0*(\d+)/i);
    if (numMatch) {
        const num = Number(numMatch[1]);
        if (Number.isFinite(num)) return num < 51 ? '01' : '02';
    }

    return '01';
}

function isDaejeonDirectMp4Candidate(cctv, url, selectedSource, selectedKind, selectedCctvIp, selectedOriginalId) {
    if (!cctv || !url) return false;
    if (sourceLooksLikeDaejeon(selectedSource, selectedKind, cctv, url)) {
        return !!getDaejeonStreamId(cctv, url, selectedOriginalId);
    }
    return false;

    function sourceLooksLikeDaejeon(source, kind, item, itemUrl) {
        if (item.urlType === 'daejeon_mp4_dynamic' || source === 'DAEJEON_ITS') return true;
        if (source === 'UTIC' && kind === 'E' && inferRegionKey(item) === 'DAEJEON') return true;
        if (source === 'UTIC' && selectedCctvIp && ['118', '119'].includes(String(selectedCctvIp))) return true;
        return itemUrl.includes('traffic.daejeon.go.kr') || itemUrl.includes('tportal.daejeon.go.kr');
    }
}

async function resolveJejuPlaybackUrl(url) {
    if (!url || !url.includes('/jeju')) return url;

    const response = await fetch(url, {
        cache: 'no-store',
        method: 'HEAD',
        redirect: 'follow'
    });
    if (!response.ok) {
        throw new Error(`jeju ${response.status}`);
    }
    return response.url || url;
}

function isRawIpStreamUrl(url) {
    return /^https?:\/\/\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?/i.test(url || '');
}

function isJejuUticProxyable(cctv) {
    const url = cctv ? (cctv.directUrl || cctv.url || '') : '';
    const source = cctv ? (cctv.source || '') : '';
    const kind = getUrlParam(url, 'kind');
    const streamId = getUrlParam(url, 'id');
    return source === 'UTIC' && kind === 'K' && !!streamId && inferRegionKey(cctv) === 'JEJU';
}

function getZ3CctvIp(cctv) {
    const url = cctv ? (cctv.directUrl || cctv.url || '') : '';
    return getUrlParam(url, 'cctvip');
}

function isZ3PlaybackCandidate(cctv) {
    const url = cctv ? (cctv.directUrl || cctv.url || '') : '';
    const kind = getUrlParam(url, 'kind');
    return !!cctv && (cctv.source === 'NTIC' || kind === 'Z3') && !!getZ3CctvIp(cctv);
}

function getZ3CacheRiskMeta(cctv) {
    if (!isZ3PlaybackCandidate(cctv)) return null;
    if (!z3CacheData) return null;

    const cctvip = getZ3CctvIp(cctv);
    const lastUpdated = z3CacheFetchedAt || null;
    if (z3CacheAgeMs > Z3_CACHE_STALE_MS) {
        return {
            regionKey: 'UTIC_Z3',
            status: 'Z3_CACHE_STALE',
            shortLabel: '토큰 갱신 필요',
            longLabel: `UTIC 국도 토큰 캐시가 오래되어 재생 실패 가능성이 높습니다 (${z3CacheSource})`,
            tone: 'danger',
            penalty: 60,
            lastUpdated
        };
    }

    if (cctvip && !z3CacheData[String(cctvip)]) {
        return {
            regionKey: 'UTIC_Z3',
            status: 'Z3_CACHE_MISS',
            shortLabel: '최신 목록 제외',
            longLabel: `${cctv.name || '이 CCTV'}는 최신 its.go.kr Z3 목록에서 확인되지 않아 재생 실패 가능성이 높습니다`,
            tone: 'danger',
            penalty: 10,
            lastUpdated
        };
    }

    return null;
}

const LEGACY_ACTIVEX_UTIC_KINDS = new Set(['K', '1', 'H', 'J', 'C']);

function isUnsupportedBrowserStream(cctv) {
    if (!cctv) return false;
    const directUrl = String(cctv.directUrl || '');
    if (directUrl.includes('.m3u8') || directUrl.includes('.mp4')) return false;

    const url = cctv.url || '';
    const source = cctv.source || '';
    const kind = getUrlParam(url, 'kind');
    if (isJejuUticProxyable(cctv)) return false;
    return source === 'UTIC' && LEGACY_ACTIVEX_UTIC_KINDS.has(kind);
}

function getGitsCameraId(cctv, url = cctv?.directUrl || cctv?.url || '') {
    if (!cctv) return '';
    // Older GITS catalog rows did not persist original_id, although the
    // numeric camera id is present in the signed URL path.
    const match = String(url || '').match(/gitsview\.gg\.go\.kr\/(\d+)(?:\/|$)/i);
    if (match) return match[1];

    return String(cctv.original_id || '').trim();
}

function inferRegionKey(cctv) {
    if (!cctv) return 'UNKNOWN';

    const id = cctv.id || '';
    const name = cctv.name || '';
    const source = cctv.source || '';
    const prefix = id.includes('_') ? id.split('_')[0] : null;
    const daejeonInlineId = getUrlParam(cctv.directUrl || cctv.url || '', 'id');

    if (cctv.regionKey) return cctv.regionKey;
    if (cctv.urlType === 'daejeon_mp4_dynamic' || id.startsWith('DAEJEON_') || source === 'DAEJEON_ITS') {
        return 'DAEJEON';
    }
    if (source === 'UTIC' && (id.startsWith('E07') || name.includes('대전시'))) {
        return 'DAEJEON';
    }
    if (source === 'UTIC' && daejeonInlineId && daejeonInlineId.startsWith('CCTV')) {
        return 'DAEJEON';
    }
    if (source === 'UTIC' && (id.startsWith('L380') || name.includes('제주'))) {
        return 'JEJU';
    }
    if (source === 'JEJU') return 'JEJU';
    if (source === 'UTIC' && id.startsWith('L12')) return 'PAJU';
    if (source === 'UTIC') {
        const kind = getUrlParam(cctv.directUrl || cctv.url || '', 'kind');
        if (kind === 'Z3') return 'UTIC_Z3';
        if (['EE', 'EEE', 'KB'].includes(kind)) return 'UTIC_DIRECT';
        return 'UTIC_LEGACY';
    }
    if (prefix && REGION_LABELS[prefix]) return prefix;
    if (REGION_ALIASES[source]) return REGION_ALIASES[source];
    if (id.includes('_')) return id.split('_')[0];
    if (source) return source;
    return 'UNKNOWN';
}

function getRegionLabel(regionKey) {
    return REGION_LABELS[regionKey] || regionKey || '미분류';
}

function buildCameraFailureMap(failures) {
    if (!failures || typeof failures !== 'object') return new Map();
    return new Map(Object.entries(failures).filter(([, value]) => value && typeof value === 'object'));
}

function getCameraFailureSceneIndex() {
    // 실패 목록을 매 카메라마다 훑으면 O(카메라×실패) 정규식 연산이 된다.
    // 한 번만 장면 키 인덱스를 만들어 재사용한다.
    if (state._failureSceneIndexFor === state.cameraFailures && state._failureSceneIndex) {
        return state._failureSceneIndex;
    }
    const index = new Map();
    if (state.cameraFailures) {
        for (const [failedId, failedRecord] of state.cameraFailures.entries()) {
            const failedCctv = state.cctvById?.get(failedId);
            if (!failedCctv) continue;
            const key = getCctvSceneKey(failedCctv);
            if (key && !index.has(key)) index.set(key, failedRecord);
        }
    }
    state._failureSceneIndex = index;
    state._failureSceneIndexFor = state.cameraFailures;
    return index;
}

function getCameraFailureRecord(cctv) {
    if (!cctv || !cctv.id || !state.cameraFailures) return null;
    let record = state.cameraFailures.get(cctv.id);

    // If no direct match, check if there is an overlapping scene that failed
    if (!record) {
        const mySceneKey = getCctvSceneKey(cctv);
        if (mySceneKey) {
            const match = getCameraFailureSceneIndex().get(mySceneKey);
            if (match) record = match;
        }
    }

    if (!record) return null;

    const lastFailedAt = Date.parse(record.last_failed_at || record.lastFailedAt || '');
    if (!Number.isFinite(lastFailedAt)) return record;
    if (Date.now() - lastFailedAt > CAMERA_FAILURE_RECENT_MS) return null;
    return record;
}

function getCameraFailureHealthMeta(cctv, regionKey, lastUpdated) {
    const record = getCameraFailureRecord(cctv);
    if (!record) return null;

    const level = record.emergency_level || 'watch';
    const diagnosis = record.diagnosis || {};
    const failedFor = Number(record.failed_for_minutes || 0);
    const failureCount = Number(record.failure_count || 0);
    const cause = diagnosis.likely_cause || record.last_reason || '최근 자동 점검에서 반복 실패가 감지되었습니다';
    const action = diagnosis.recommended_action ? ` 권장 조치: ${diagnosis.recommended_action}` : '';

    if (level === 'critical') {
        return {
            regionKey,
            status: 'CAMERA_CRITICAL',
            shortLabel: '장기 장애',
            longLabel: `${cctv.name || '이 CCTV'}는 ${failedFor}분 동안 ${failureCount}회 실패했습니다. 원인: ${cause}.${action}`,
            tone: 'danger',
            penalty: 14,
            lastUpdated: record.last_failed_at || lastUpdated
        };
    }

    if (level === 'investigate') {
        return {
            regionKey,
            status: 'CAMERA_INVESTIGATE',
            shortLabel: '반복 실패',
            longLabel: `${cctv.name || '이 CCTV'}는 최근 ${failureCount}회 실패했습니다. 원인: ${cause}.${action}`,
            tone: 'danger',
            penalty: 10,
            lastUpdated: record.last_failed_at || lastUpdated
        };
    }

    return {
        regionKey,
        status: 'CAMERA_WATCH',
        shortLabel: '점검 주의',
        longLabel: `${cctv.name || '이 CCTV'}는 최근 점검에서 실패했습니다. 원인: ${cause}.`,
        tone: 'warn',
        penalty: 4,
        lastUpdated: record.last_failed_at || lastUpdated
    };
}

function getDatasetReviewHealthMeta(cctv, regionKey, lastUpdated) {
    if (!cctv) return null;
    if (cctv._probeVerdict === 1) return null;
    const status = String(cctv.status || '').toLowerCase();
    const reason = cctv.health_reason || cctv.disabled_reason || cctv.status_note || '';
    const checkedAt = cctv.health_checked_at || cctv.disabled_at || cctv.checked_at || lastUpdated;

    if (status !== 'manual_check' && status !== 'disabled') return null;

    return {
        regionKey,
        status: 'DATASET_REVIEW',
        shortLabel: '점검 필요',
        longLabel: `${cctv.name || '이 CCTV'}는 자동 점검에서 재생 경로 확인이 실패했습니다. 목록에서는 유지하며, 실제로 재생되면 화면 재생 상태를 우선 반영합니다.${reason ? ` 원인: ${reason}` : ''}`,
        tone: 'warn',
        penalty: 3.2,
        lastUpdated: checkedAt
    };
}

// ============================================================================
// === ARCHITECTURE MODULE 1: Visibility & Playability Decoupled Engines ===
// ============================================================================
const CctvVisibilityEngine = {
    /**
     * Determines whether a CCTV item is valid to be rendered as a map marker or search item.
     * Never hides manual_check or temporary 404 cameras from the map.
     */
    isVisibleOnMap(cctv) {
        if (!cctv) return false;
        const status = String(cctv.status || '').toLowerCase();
        return status !== 'disabled';
    }
};

const CctvPlayabilityEngine = {
    /**
     * Determines whether a CCTV stream is genuinely playable for failover candidate selection.
     */
    isPlayableCandidate(cctv) {
        if (!cctv) return false;
        if (!CctvVisibilityEngine.isVisibleOnMap(cctv)) return false;

        const status = String(cctv.status || '').toLowerCase();
        const reason = String(cctv.health_reason || cctv.disabled_reason || cctv.status_note || '').toLowerCase();

        // P0-3 defense: a recent canary pass (a real HLS segment was reached)
        // beats an audit flag. The UTIC audit probes the worker /utic endpoint
        // rather than the actual stream, so direct-stream cameras can be
        // wrongly flagged http_404 (L180075/L180076). Measured evidence wins
        // over the flag; without a fresh canary record the flag still applies.
        const canaryPassed = getCanaryCameraRecord(cctv)?.ok === true || cctv._probeVerdict === 1;
        if (!canaryPassed && status === 'manual_check' && /(?:http[_ -]?(?:404|410)|maintenance|점검|no[_ -]?stream|stream[_ -]?missing|not[_ -]?found|invalid[_ -]?(?:url|stream))/.test(reason)) {
            return false;
        }

        if (typeof isUnsupportedBrowserStream === 'function' && isUnsupportedBrowserStream(cctv)) {
            return false;
        }

        // Cameras the catalogue ships without any stream URL can never play; the
        // boot index marks them so they are ranked after playable candidates.
        if (cctv._noUrl) return false;

        return true;
    }
};

function isKnownUnavailableCamera(cctv) {
    return !CctvPlayabilityEngine.isPlayableCandidate(cctv);
}

function getCameraQualitySummary(cctv) {
    if (state.qualitySummaryStale) return null;
    if (!cctv || !state.qualitySummary || !state.qualitySummary.cameras) return null;
    return state.qualitySummary.cameras[cctv.id] || null;
}

function getSourceQualitySummary(cctv) {
    if (state.qualitySummaryStale) return null;
    if (!cctv || !state.qualitySummary || !state.qualitySummary.sources) return null;
    const source = cctv.source || 'UNKNOWN';
    return state.qualitySummary.sources[source] || null;
}

function getRegionQualitySummary(regionKey) {
    if (state.qualitySummaryStale) return null;
    if (!regionKey || !state.qualitySummary || !state.qualitySummary.regions) return null;
    return state.qualitySummary.regions[regionKey] || null;
}

function getQualityMetric(summary, snakeName, camelName, fallback = 0) {
    if (!summary) return fallback;
    const value = summary[snakeName] ?? summary[camelName];
    const numberValue = Number(value);
    return Number.isFinite(numberValue) ? numberValue : fallback;
}

function normalizeQualitySummary(summary) {
    if (!summary) return null;

    const samples = getQualityMetric(summary, 'samples', 'samples', getQualityMetric(summary, 'total', 'total', 0));
    const success = getQualityMetric(summary, 'success', 'success', 0);
    const failure = getQualityMetric(summary, 'failure', 'failure', 0);
    const slow = getQualityMetric(summary, 'slow', 'slow', 0);
    const fallback = getQualityMetric(summary, 'fallback', 'fallback', 0);
    const successRate = getQualityMetric(summary, 'success_rate', 'successRate', samples ? success / samples : 0);
    const failureRate = getQualityMetric(summary, 'failure_rate', 'failureRate', samples ? failure / samples : 0);
    const slowRate = getQualityMetric(summary, 'slow_rate', 'slowRate', samples ? slow / samples : 0);
    const fallbackRate = getQualityMetric(summary, 'fallback_rate', 'fallbackRate', samples ? fallback / samples : 0);
    const avgFirstFrameMs = getQualityMetric(summary, 'avg_first_frame_ms', 'avgFirstFrameMs', 0);
    const avgWidth = getQualityMetric(summary, 'avg_width', 'avgWidth', 0);
    const avgHeight = getQualityMetric(summary, 'avg_height', 'avgHeight', 0);

    return {
        samples,
        successRate,
        failureRate,
        slowRate,
        fallbackRate,
        avgFirstFrameMs,
        avgWidth,
        avgHeight,
        updatedAt: summary.updated_at || summary.updatedAt || summary.last_seen_at || summary.lastSeenAt || state.qualitySummary?.generated_at || null
    };
}

function isRecentQualityEvidence(metrics, maxAgeMs = CAMERA_QUALITY_DISPLAY_MAX_AGE_MS) {
    if (!metrics?.updatedAt) return false;
    const updatedAt = Date.parse(metrics.updatedAt);
    return Number.isFinite(updatedAt) && Date.now() - updatedAt <= maxAgeMs;
}

function getEffectiveQualitySummary(cctv, regionKey) {
    const cameraSummary = getCameraQualitySummary(cctv);
    const cameraMetrics = normalizeQualitySummary(cameraSummary);
    if (cameraMetrics && cameraMetrics.samples >= 3) {
        return {
            scope: 'camera',
            label: cctv?.name || '현재 CCTV',
            summary: cameraSummary,
            metrics: cameraMetrics,
            weight: 1
        };
    }

    const sourceSummary = getSourceQualitySummary(cctv);
    const sourceMetrics = normalizeQualitySummary(sourceSummary);
    if (sourceMetrics && sourceMetrics.samples >= 10) {
        return {
            scope: 'source',
            label: `${cctv?.source || 'UNKNOWN'} 소스`,
            summary: sourceSummary,
            metrics: sourceMetrics,
            weight: 0.58
        };
    }

    const regionSummary = getRegionQualitySummary(regionKey);
    const regionMetrics = normalizeQualitySummary(regionSummary);
    if (regionMetrics && regionMetrics.samples >= 12) {
        return {
            scope: 'region',
            label: `${getRegionLabel(regionKey)} 지역`,
            summary: regionSummary,
            metrics: regionMetrics,
            weight: 0.45
        };
    }

    return null;
}

function getQualitySummaryAdjustment(cctv) {
    const effective = getEffectiveQualitySummary(cctv, inferRegionKey(cctv));
    if (!effective) return 0;
    const { metrics } = effective;

    // Keep old aggregate data visible on the dashboard, but do not allow it
    // to keep demoting nearby cameras after the evidence window has expired.
    if (!isRecentQualityEvidence(metrics, 24 * 60 * 60 * 1000)) return 0;

    let adjustment = 0;
    if (metrics.successRate < 0.5) adjustment += 6;
    else if (metrics.successRate < 0.72) adjustment += 3.2;
    else if (metrics.successRate < 0.85) adjustment += 1.2;

    if (metrics.failureRate >= 0.45) adjustment += 2;
    if (metrics.slowRate >= 0.4) adjustment += 1.4;
    if (metrics.fallbackRate >= 0.5) adjustment += 1;

    if (metrics.avgFirstFrameMs > 12000) adjustment += 2.4;
    else if (metrics.avgFirstFrameMs > QUALITY_SLOW_FIRST_FRAME_MS) adjustment += 1.2;

    // Prefer feeds that consistently deliver a useful picture, not merely a
    // feed that happened to answer once. Resolution is intentionally a small
    // ranking factor so a nearby reliable SD camera still beats a distant HD
    // camera.
    const pixelCount = metrics.avgWidth * metrics.avgHeight;
    if (pixelCount > 0 && pixelCount < 320 * 240) adjustment += 1.2;
    else if (pixelCount > 0 && pixelCount < 640 * 360) adjustment += 0.45;
    else if (pixelCount >= 1280 * 720 && metrics.successRate >= 0.85) adjustment -= 0.35;

    if (metrics.samples >= 6 && metrics.successRate >= 0.9 && metrics.avgFirstFrameMs > 0 && metrics.avgFirstFrameMs < 3500) {
        adjustment -= 1;
    }

    const confidence = Math.min(1, Math.max(0.25, metrics.samples / 30));
    return Math.max(-1.2, Math.min(8, adjustment * effective.weight * confidence));
}

function getQualitySummaryHealthMeta(cctv, regionKey) {
    const effective = getEffectiveQualitySummary(cctv, regionKey);
    if (!effective) return null;

    const { metrics } = effective;
    if (!isRecentQualityEvidence(metrics)) return null;
    const label = effective.label || getRegionLabel(regionKey);
    const timeText = metrics.updatedAt || state.qualitySummary?.generated_at || null;
    const aggregate = effective.scope !== 'camera';
    const downFailureRate = aggregate ? 0.62 : 0.55;
    const downSuccessRate = aggregate ? 0.38 : 0.45;
    const slowRate = aggregate ? 0.5 : 0.4;
    const slowFirstFrameMs = aggregate ? 10000 : QUALITY_SLOW_FIRST_FRAME_MS;

    // A source/region aggregate is a routing signal, not proof that every
    // marker in that area is broken. Only recent camera-specific evidence may
    // turn a marker red; aggregate trouble remains amber.
    if (effective.scope === 'camera' && (metrics.failureRate >= downFailureRate || metrics.successRate < downSuccessRate)) {
        return {
            regionKey,
            status: 'QUALITY_DOWN',
            shortLabel: '실사용 불안정',
            longLabel: `${label} 실사용 재생 실패가 최근 많이 감지되었습니다`,
            tone: 'danger',
            penalty: aggregate ? 4.2 : 7,
            lastUpdated: timeText
        };
    }

    if (effective.scope !== 'camera' && (metrics.failureRate >= downFailureRate || metrics.successRate < downSuccessRate)) {
        return {
            regionKey,
            status: 'QUALITY_SLOW',
            shortLabel: '소스 재확인',
            longLabel: `${label} 집계에서 실패가 늘어 재검증 중입니다. 개별 카메라 재생 결과가 우선입니다`,
            tone: 'warn',
            penalty: 1.6,
            lastUpdated: timeText
        };
    }

    if (metrics.slowRate >= slowRate || metrics.avgFirstFrameMs > slowFirstFrameMs) {
        return {
            regionKey,
            status: 'QUALITY_SLOW',
            shortLabel: '로딩 느림',
            longLabel: `${label} 실사용 기준 첫 화면 로딩이 느린 편입니다`,
            tone: 'warn',
            penalty: aggregate ? 1.8 : 3.2,
            lastUpdated: timeText
        };
    }

    if ((effective.scope === 'camera' && metrics.samples >= 5 && metrics.successRate >= 0.88)
        || (aggregate && metrics.samples >= 20 && metrics.successRate >= 0.9)) {
        return {
            regionKey,
            status: 'QUALITY_OK',
            shortLabel: '실사용 정상',
            longLabel: `${label} 실사용 재생 성공률이 안정적입니다`,
            tone: metrics.avgFirstFrameMs > 6000 ? 'ok-soft' : 'ok',
            penalty: metrics.avgFirstFrameMs > 6000 ? (aggregate ? 0.2 : 0.4) : 0,
            lastUpdated: timeText
        };
    }

    return null;
}

function getCanaryCameraRecord(cctv) {
    if (state.canaryStatusStale) return null;
    if (!cctv || !cctv.id || !state.canaryCameras) return null;
    return state.canaryCameras.get(cctv.id) || null;
}

function getCanaryRegionRecord(regionKey, cctv) {
    if (state.canaryStatusStale) return null;
    if (!state.canaryRegions) return null;
    const source = cctv?.source || '';
    const name = `${cctv?.name || ''} ${cctv?.address || ''}`.toLowerCase();
    if (state.canaryRegions.jindo && name.includes('진도')) return state.canaryRegions.jindo;
    if (state.canaryRegions.jeju && (regionKey === 'JEJU' || name.includes('제주') || name.includes('서귀포'))) return state.canaryRegions.jeju;
    if (state.canaryRegions.daejeon && (regionKey === 'DAEJEON' || name.includes('대전'))) return state.canaryRegions.daejeon;
    if (state.canaryRegions.guri && (name.includes('구리') || name.includes('수택') || name.includes('왕숙') || name.includes('돌다리'))) return state.canaryRegions.guri;
    if (state.canaryRegions.namyangju && (name.includes('남양주') || name.includes('마석') || name.includes('화도') || name.includes('평내') || name.includes('호평'))) return state.canaryRegions.namyangju;
    if (state.canaryRegions.highway_seoul && parseHighwayCctvName(cctv?.name)) return state.canaryRegions.highway_seoul;
    if (state.canaryRegions.dokdo && (name.includes('독도') || name.includes('울릉'))) return state.canaryRegions.dokdo;
    if (source === 'UTIC' && regionKey === 'UTIC_Z3' && name.includes('진도')) return state.canaryRegions.jindo || null;
    return null;
}

function getCanaryHealthMeta(cctv, regionKey) {
    if (!state.canaryStatusLoaded) return null;

    const camera = getCanaryCameraRecord(cctv);
    if (camera) {
        const checkedAt = camera.checked_at || state.canaryStatus?.generated_at || null;
        if (camera.ok) {
            return {
                regionKey,
                status: 'CANARY_OK',
                shortLabel: '카나리 재생 확인',
                longLabel: `${camera.region_label || getRegionLabel(regionKey)} 카나리 점검에서 이 CCTV의 스트림 접근이 확인되었습니다`,
                tone: Number(camera.elapsed_ms || 0) > QUALITY_SLOW_FIRST_FRAME_MS ? 'ok-soft' : 'ok',
                penalty: Number(camera.elapsed_ms || 0) > QUALITY_SLOW_FIRST_FRAME_MS ? 0.4 : 0,
                lastUpdated: checkedAt
            };
        }

        return {
            regionKey,
            status: 'CANARY_FAIL',
            shortLabel: '카나리 재확인',
            longLabel: `${camera.region_label || getRegionLabel(regionKey)} 카나리 점검에서 이 CCTV가 실패했습니다. 단, 실제 브라우저 재생 성공 시 즉시 정상으로 반영합니다. 원인: ${camera.reason || camera.category || '확인 필요'}`,
            tone: 'warn',
            penalty: 2.6,
            lastUpdated: checkedAt
        };
    }

    const region = getCanaryRegionRecord(regionKey, cctv);
    if (!region) return null;

    const checkedAt = state.canaryStatus?.generated_at || null;
    if (region.status === 'IMPACT' || region.status === 'NO_CANDIDATES') {
        const shared = region.shared_incident;
        const incidentText = shared?.message
            ? ` ${shared.message} 개별 카메라 고장으로 처리하지 않습니다.`
            : '';
        return {
            regionKey,
            status: 'CANARY_REGION_IMPACT',
            shortLabel: '핵심지역 주의',
            longLabel: `${region.label || getRegionLabel(regionKey)} 카나리 정상 후보가 기준 미달입니다. 개별 카메라는 실제 재생을 우선 확인합니다.${incidentText} ${region.recommended_action || ''}`,
            tone: 'warn',
            penalty: 2.8,
            lastUpdated: checkedAt
        };
    }

    if (region.status === 'DEGRADED') {
        return {
            regionKey,
            status: 'CANARY_REGION_DEGRADED',
            shortLabel: '핵심지역 불안정',
            longLabel: `${region.label || getRegionLabel(regionKey)} 카나리 일부 후보가 실패했습니다. 정상 후보를 우선 추천합니다.`,
            tone: 'warn',
            penalty: 2.4,
            lastUpdated: checkedAt
        };
    }

    return null;
}

function getStoredPlaybackHealthTimestamp(health) {
    if (!health) return 0;
    const storedAt = Number(health.storedAt);
    if (Number.isFinite(storedAt) && storedAt > 0) return storedAt;

    const parsed = Date.parse(health.lastUpdated || '');
    return Number.isNaN(parsed) ? 0 : parsed;
}

function getStoredPlaybackHealthTtl(health) {
    if (!health) return 0;
    return health.tone === 'danger' || health.status === 'PLAYBACK_ERROR'
        ? PLAYBACK_HEALTH_PROBLEM_TTL_MS
        : PLAYBACK_HEALTH_OK_TTL_MS;
}

function isStoredPlaybackHealthFresh(health, now = Date.now()) {
    const storedAt = getStoredPlaybackHealthTimestamp(health);
    if (!storedAt) return false;
    return now - storedAt <= getStoredPlaybackHealthTtl(health);
}

function sanitizeStoredPlaybackHealth(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const storedAt = getStoredPlaybackHealthTimestamp(entry);
    const penalty = Number(entry.penalty);

    return {
        status: entry.status || 'UNKNOWN',
        shortLabel: entry.shortLabel || '최근 확인',
        longLabel: entry.longLabel || '현재 브라우저에서 확인한 최근 재생 상태',
        tone: entry.tone || 'unknown',
        penalty: Number.isFinite(penalty) ? penalty : 1.5,
        lastUpdated: entry.lastUpdated || (storedAt ? new Date(storedAt).toISOString() : new Date().toISOString()),
        storedAt: storedAt || Date.now()
    };
}

function hydrateStoredPlaybackHealth() {
    try {
        if (!window.localStorage) return;
        const raw = window.localStorage.getItem(PLAYBACK_HEALTH_STORAGE_KEY);
        if (!raw) return;

        const parsed = JSON.parse(raw);
        if (parsed?.version !== PLAYBACK_HEALTH_SCHEMA_VERSION) {
            window.localStorage.removeItem(PLAYBACK_HEALTH_STORAGE_KEY);
            return;
        }

        const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
        let restoredCount = 0;
        let needsPrune = false;

        entries.forEach(entry => {
            const id = entry?.id;
            if (!id || (state.cctvById.size > 0 && !state.cctvById.has(id))) {
                needsPrune = true;
                return;
            }

            const health = sanitizeStoredPlaybackHealth(entry);
            if (!health || !isStoredPlaybackHealthFresh(health)) {
                needsPrune = true;
                return;
            }

            state.cameraPlaybackHealth.set(id, health);
            restoredCount++;
        });

        if (needsPrune) queueStoredPlaybackHealthPersist();
        if (restoredCount > 0) console.log(`[Playback] Restored ${restoredCount} recent camera health entries`);
    } catch (error) {
        console.warn('[Playback] Stored camera health ignored:', error);
    }
}

function queueStoredPlaybackHealthPersist() {
    if (playbackHealthPersistTimer) {
        clearTimeout(playbackHealthPersistTimer);
    }

    playbackHealthPersistTimer = setTimeout(() => {
        playbackHealthPersistTimer = null;
        persistStoredPlaybackHealth();
    }, 180);
}

function persistStoredPlaybackHealth() {
    try {
        if (!window.localStorage) return;
        const now = Date.now();
        const entries = Array.from(state.cameraPlaybackHealth.entries())
            .map(([id, health]) => ({ id, ...health }))
            .filter(entry => state.cctvById.has(entry.id) && isStoredPlaybackHealthFresh(entry, now))
            .sort((a, b) => getStoredPlaybackHealthTimestamp(b) - getStoredPlaybackHealthTimestamp(a))
            .slice(0, PLAYBACK_HEALTH_MAX_ENTRIES);

        window.localStorage.setItem(PLAYBACK_HEALTH_STORAGE_KEY, JSON.stringify({
            version: PLAYBACK_HEALTH_SCHEMA_VERSION,
            savedAt: now,
            entries
        }));
    } catch (error) {
        console.warn('[Playback] Could not persist camera health:', error);
    }
}

function getCameraHealthMeta(cctv) {
    const playbackHealth = cctv && cctv.id ? state.cameraPlaybackHealth.get(cctv.id) : null;
    if (playbackHealth) {
        if (!isStoredPlaybackHealthFresh(playbackHealth)) {
            state.cameraPlaybackHealth.delete(cctv.id);
            queueStoredPlaybackHealthPersist();
        } else if (playbackHealth.status === 'PLAYING') {
            // P1-3 (second display path): the layer title and panel health
            // read shortLabel/longLabel straight from the stored record. A
            // record from minutes ago must not read as a live frame either.
            return {
                regionKey: inferRegionKey(cctv),
                status: playbackHealth.status,
                shortLabel: '최근에 재생됨',
                longLabel: `${cctv.name || 'CCTV'} 최근에 이 브라우저에서 재생된 적이 있습니다`,
                tone: 'ok-soft',
                penalty: playbackHealth.penalty,
                lastUpdated: playbackHealth.lastUpdated
            };
        } else {
            return {
                regionKey: inferRegionKey(cctv),
                status: playbackHealth.status,
                shortLabel: playbackHealth.shortLabel,
                longLabel: playbackHealth.longLabel,
                tone: playbackHealth.tone,
                penalty: playbackHealth.penalty,
                lastUpdated: playbackHealth.lastUpdated
            };
        }
    }

    const regionKey = inferRegionKey(cctv);
    const healthEntry = state.regionHealth[regionKey];
    const lastUpdated = healthEntry && healthEntry.checked_at
        ? healthEntry.checked_at
        : (state.healthSnapshot ? state.healthSnapshot.last_updated : null);
    const staleSuffix = state.healthSnapshotStale ? ' (점검 지연)' : '';

    if (isUnsupportedBrowserStream(cctv)) {
        return {
            regionKey,
            status: 'UNSUPPORTED',
            shortLabel: '웹 미지원',
            longLabel: `${getRegionLabel(regionKey)} 원본은 구형 전용 플레이어 기반이라 현재 웹 앱에서 재생할 수 없습니다`,
            tone: 'danger',
            penalty: 12,
            lastUpdated
        };
    }

    const z3CacheMeta = getZ3CacheRiskMeta(cctv);
    if (z3CacheMeta) return z3CacheMeta;

    const canaryMeta = getCanaryHealthMeta(cctv, regionKey);
    if (canaryMeta) return canaryMeta;

    const cameraFailureMeta = getCameraFailureHealthMeta(cctv, regionKey, lastUpdated);
    if (cameraFailureMeta) return cameraFailureMeta;

    // The health snapshot only carries the latest 500 failures out of
    // thousands, so repeated failures also arrive with the boot index.
    if (cctv._probeVerdict === 2) {
        return {
            regionKey,
            status: 'PROBE_FAILING',
            shortLabel: '반복 실패',
            longLabel: `${cctv.name || '이 CCTV'}는 자동 점검에서 연속으로 영상을 받지 못했습니다. 가까운 다른 카메라를 먼저 보여드립니다`,
            tone: 'danger',
            penalty: 10,
            lastUpdated
        };
    }

    const datasetReviewMeta = getDatasetReviewHealthMeta(cctv, regionKey, lastUpdated);
    if (datasetReviewMeta) return datasetReviewMeta;

    const qualityMeta = getQualitySummaryHealthMeta(cctv, regionKey);
    if (qualityMeta) return qualityMeta;

    if (state.healthSnapshotStale) {
        return {
            regionKey,
            status: 'STALE',
            shortLabel: '실시간 확인',
            longLabel: `${getRegionLabel(regionKey)} 점검 정보가 오래되어 실제 재생 상태를 우선 확인합니다`,
            tone: 'unknown',
            penalty: 0.6,
            lastUpdated
        };
    }

    if (!healthEntry) {
        return {
            regionKey,
            status: 'UNKNOWN',
            shortLabel: '상태 미확인',
            longLabel: `${getRegionLabel(regionKey)} 상태 정보 없음`,
            tone: 'unknown',
            penalty: 1.5,
            lastUpdated
        };
    }

    if (healthEntry.status === 'DOWN') {
        const usingFallback = healthEntry.active_source === 'sub';
        return {
            regionKey,
            status: 'DOWN',
            shortLabel: (usingFallback ? '대체 권장' : '점검 실패') + staleSuffix,
            longLabel: usingFallback
                ? `${getRegionLabel(regionKey)} 자동 점검에서 원본 소스 실패가 감지되어 대체 소스를 우선 권장합니다${staleSuffix}`
                : `${getRegionLabel(regionKey)} 자동 점검 샘플이 실패했습니다. 현재 영상이 재생되면 화면의 실제 재생 상태가 우선입니다${staleSuffix}`,
            tone: usingFallback ? 'warn' : 'danger',
            penalty: usingFallback ? 4.2 : 8,
            lastUpdated
        };
    }

    if (healthEntry.status === 'DEGRADED') {
        return {
            regionKey,
            status: 'DEGRADED',
            shortLabel: '불안정' + staleSuffix,
            longLabel: `${getRegionLabel(regionKey)} 일부 카메라 불안정${staleSuffix}`,
            tone: 'warn',
            penalty: 3,
            lastUpdated
        };
    }

    const hasFailures = Number(healthEntry.failed || 0) > 0;
    const okTone = state.healthSnapshotStale ? 'ok-soft' : (hasFailures ? 'ok-soft' : 'ok');
    return {
        regionKey,
        status: 'OK',
        shortLabel: state.healthSnapshotStale ? '최근 점검 정상' : (hasFailures ? '대체 가능' : '안정적'),
        longLabel: hasFailures ? `${getRegionLabel(regionKey)} 일부 샘플은 대체 소스로 회복${staleSuffix}` : `${getRegionLabel(regionKey)} 최근 점검 정상${staleSuffix}`,
        tone: okTone,
        penalty: hasFailures ? 0.8 : 0,
        lastUpdated
    };
}

// P1-3: only the panel that is showing THIS camera right now can claim a
// confirmed frame. Video elements carry the camera they show in
// dataset.activeCctvId (set by renderVideoGrid / attachStreamToPanel /
// openVideoLayer), so a decoded frame is checkable in one query.
function isCameraCurrentlyPlayingFrames(cctv) {
    if (!cctv?.id || typeof document === 'undefined') return false;
    let video = null;
    try {
        video = document.querySelector(`video[data-active-cctv-id="${CSS.escape(cctv.id)}"]`);
    } catch (_) {
        return false;
    }
    return Boolean(video && video.readyState >= 2 && video.videoWidth > 0);
}

function getCameraPlaybackConfidence(cctv, health = getCameraHealthMeta(cctv)) {
    // P1-3: "프레임 확인됨" is only honest for the panel that is showing this
    // camera right now. A stored record only proves it played at some point
    // in the last 15 minutes — downgraded to "recently played" below.
    if (isCameraCurrentlyPlayingFrames(cctv)) {
        return {
            tone: 'ok',
            label: '프레임 확인됨',
            title: '현재 화면에서 영상 프레임이 확인되었습니다.'
        };
    }
    const playbackHealth = cctv && cctv.id ? state.cameraPlaybackHealth.get(cctv.id) : null;
    if (playbackHealth && isStoredPlaybackHealthFresh(playbackHealth)) {
        if (playbackHealth.status === 'PLAYING') {
            return {
                tone: 'ok-soft',
                label: '최근에 재생됨',
                title: `최근 ${Math.max(1, Math.round(PLAYBACK_HEALTH_OK_TTL_MS / 60000))}분 안에 이 브라우저에서 재생된 적이 있습니다. 현재 화면의 재생 상태와 다를 수 있습니다.`
            };
        }
        if (playbackHealth.status === 'PLAYBACK_ERROR' || playbackHealth.tone === 'danger') {
            return {
                tone: 'danger',
                label: '최근 재생 실패',
                title: '최근 이 브라우저에서 영상 재생 실패가 감지되었습니다.'
            };
        }
    }

    const cameraMetrics = normalizeQualitySummary(getCameraQualitySummary(cctv));
    if (cameraMetrics && isRecentQualityEvidence(cameraMetrics) && cameraMetrics.samples >= 5) {
        if (cameraMetrics.failureRate >= 0.25 || cameraMetrics.successRate < 0.72) {
            return {
                tone: 'danger',
                label: '실사용 실패 많음',
                title: `최근 실사용 ${cameraMetrics.samples}건 기준 재생 실패율이 높습니다.`
            };
        }
        if (cameraMetrics.successRate >= 0.92 && cameraMetrics.failureRate <= 0.08 && cameraMetrics.slowRate <= 0.25) {
            return {
                tone: cameraMetrics.avgFirstFrameMs > 6500 ? 'ok-soft' : 'ok',
                label: '실사용 재생 검증',
                title: `최근 실사용 ${cameraMetrics.samples}건 기준 재생 성공률이 높습니다.`
            };
        }
        if (cameraMetrics.slowRate >= 0.35 || cameraMetrics.avgFirstFrameMs > QUALITY_SLOW_FIRST_FRAME_MS) {
            return {
                tone: 'warn',
                label: '재생은 되나 느림',
                title: `최근 실사용 ${cameraMetrics.samples}건 기준 첫 화면 로딩이 느립니다.`
            };
        }
    }

    if (health.status === 'CANARY_OK') {
        return {
            tone: health.tone === 'ok-soft' ? 'ok-soft' : 'ok',
            label: health.shortLabel || '카나리 재생 확인',
            title: health.longLabel || '핵심 카나리 점검에서 재생 접근이 확인되었습니다.'
        };
    }

    if (health.status === 'CANARY_FAIL' || health.status === 'CANARY_REGION_IMPACT') {
        return {
            tone: 'warn',
            label: health.shortLabel || '카나리 재확인',
            title: health.longLabel || '카나리는 주의 신호이며, 실제 브라우저 재생 결과가 우선입니다.'
        };
    }

    if (isAggregateOnlyHealthWarning(cctv, health)) {
        return {
            tone: 'unknown',
            label: '직접 확인 전',
            title: '소스 단위 점검은 불안정하지만, 이 카메라는 브라우저 재생 리졸버로 별도 확인합니다.'
        };
    }

    if (['PROBE_FAILING', 'CAMERA_CRITICAL', 'CAMERA_INVESTIGATE'].includes(health.status)) {
        return {
            tone: 'danger',
            label: health.shortLabel,
            title: health.longLabel || '자동 점검에서 반복 장애가 확인되었습니다.'
        };
    }

    if (health.status === 'UNSUPPORTED' || health.status === 'QUALITY_DOWN' || health.status === 'PLAYBACK_ERROR' || health.tone === 'danger') {
        return {
            tone: 'danger',
            label: health.shortLabel || '연결 불안정',
            title: health.longLabel || '현재 재생 실패 가능성이 높습니다.'
        };
    }

    if (health.status === 'DEGRADED' || health.status === 'QUALITY_SLOW' || health.status === 'DATASET_REVIEW' || health.tone === 'warn') {
        return {
            tone: 'warn',
            label: health.shortLabel || '주의',
            title: health.longLabel || '재생이 느리거나 불안정할 수 있습니다.'
        };
    }

    // Region/source-level OK is not strong enough to promise a specific camera will play.
    return {
        tone: 'unknown',
        label: '아직 직접 확인 전',
        title: '이 카메라 단위의 최근 재생 성공 근거가 아직 충분하지 않습니다.'
    };
}

function getCameraDisplayHealthMeta(cctv, health = getCameraHealthMeta(cctv)) {
    const confidence = getCameraPlaybackConfidence(cctv, health);
    const statusByTone = {
        danger: 'DISPLAY_DANGER',
        warn: 'DISPLAY_WARN',
        ok: 'DISPLAY_OK',
        'ok-soft': 'DISPLAY_OK_SOFT',
        unknown: 'DISPLAY_UNKNOWN'
    };

    return {
        ...health,
        status: statusByTone[confidence.tone] || health.status || 'DISPLAY_UNKNOWN',
        shortLabel: confidence.label || health.shortLabel || '상태 미확인',
        longLabel: confidence.title || health.longLabel || '현재 재생 상태를 확인 중입니다.',
        tone: confidence.tone || health.tone || 'unknown'
    };
}

function isKbResolverPlaybackCandidate(cctv) {
    const url = cctv?.directUrl || cctv?.url || '';
    const kind = getUrlParam(url, 'kind');
    const cctvip = getUrlParam(url, 'cctvip');
    return cctv?.source === 'UTIC' && ['EE', 'EEE', 'KB'].includes(kind) && !!cctvip;
}

function hasCameraSpecificPlaybackProblem(cctv) {
    const failureRecord = getCameraFailureRecord(cctv);
    if (failureRecord && ['investigate', 'critical'].includes(failureRecord.emergency_level || '')) {
        return true;
    }

    const playbackHealth = cctv && cctv.id ? state.cameraPlaybackHealth.get(cctv.id) : null;
    if (playbackHealth && isStoredPlaybackHealthFresh(playbackHealth)) {
        return playbackHealth.status === 'PLAYBACK_ERROR' || playbackHealth.tone === 'danger';
    }

    const z3CacheMeta = getZ3CacheRiskMeta(cctv);
    if (z3CacheMeta && z3CacheMeta.status === 'Z3_CACHE_MISS') {
        return true;
    }

    const cameraMetrics = normalizeQualitySummary(getCameraQualitySummary(cctv));
    if (cameraMetrics && cameraMetrics.samples >= 3) {
        return cameraMetrics.failureRate >= 0.25 || cameraMetrics.successRate < 0.72;
    }

    return false;
}

function isProxyResolverBackedCandidate(cctv) {
    const url = cctv?.directUrl || cctv?.url || '';
    const source = cctv?.source || '';
    const kind = getUrlParam(url, 'kind');
    return isKbResolverPlaybackCandidate(cctv)
        || isJejuUticProxyable(cctv)
        || cctv?.urlType === 'daejeon_mp4_dynamic'
        || (source === 'UTIC' && kind === 'E' && inferRegionKey(cctv) === 'DAEJEON')
        || (source === 'UTIC' && kind === 'Z3' && !!getUrlParam(url, 'cctvip'))
        // GANGWON/HRFCO iframe 임베드 카메라는 health monitor 가 m3u8/mp4 못 받아서 frame_only 로 잘못 분류하지만
        // 클라이언트는 이미 iframe 으로 직접 임베드해서 정상 재생함. region DOWN 신호를 받아도 격리하지 않도록.
        || isFrameOnlyPlaybackCandidate(cctv)
        // YouTube 카메라(GIGAEYES) 도 동일 — 원본이 YouTube 라이브이므로 health monitor 의 frame_or_bad_content 는 오탐.
        || /(?:youtube\.com|youtu\.be)/.test(url);
}

function isAggregateOnlyHealthWarning(cctv, health) {
    if (!health || !cctv) return false;
    if (hasCameraSpecificPlaybackProblem(cctv)) return false;
    if (!['DOWN', 'DEGRADED', 'QUALITY_DOWN', 'QUALITY_SLOW'].includes(health.status)) return false;

    // Source/region-wide health buckets are intentionally conservative. They
    // should lower confidence, not erase nearby cameras that may still play.
    // This is especially important for local city HLS feeds around Namyangju
    // and Guri, where aggregate GITS/UTIC checks can be noisy.
    return isProxyResolverBackedCandidate(cctv) || isDirectVideoPlaybackCandidate(cctv);
}

function getRankingHealthPenalty(cctv, health, distanceKm) {
    const basePenalty = Number(health?.penalty || 0);
    if (basePenalty <= 0) return 0;
    if (!cctv) return basePenalty;

    const playbackHealth = cctv.id ? state.cameraPlaybackHealth.get(cctv.id) : null;
    if (playbackHealth && isStoredPlaybackHealthFresh(playbackHealth) && playbackHealth.status === 'PLAYING') {
        return 0;
    }

    if (health?.status === 'UNSUPPORTED' || health?.status === 'PLAYBACK_ERROR' || hasCameraSpecificPlaybackProblem(cctv)) {
        return basePenalty;
    }

    if (isAggregateOnlyHealthWarning(cctv, health)) {
        if (!Number.isFinite(distanceKm)) return Math.min(basePenalty, 2.8);
        if (distanceKm <= 1) return Math.min(basePenalty, 0.35);
        if (distanceKm <= 2.5) return Math.min(basePenalty, 0.75);
        if (distanceKm <= 5) return Math.min(basePenalty, 1.4);
        return Math.min(basePenalty, 2.8);
    }

    if (!isProxyResolverBackedCandidate(cctv)) return basePenalty;
    if (!Number.isFinite(distanceKm)) return Math.min(basePenalty, 2.8);

    // Source-wide checks can be noisy for mixed UTIC subtypes. Nearby cameras
    // with a fresh resolver should stay discoverable until camera-level evidence
    // proves that this exact camera is broken.
    if (distanceKm <= 1) return Math.min(basePenalty, 0.35);
    if (distanceKm <= 2.5) return Math.min(basePenalty, 0.75);
    if (distanceKm <= 5) return Math.min(basePenalty, 1.4);
    return Math.min(basePenalty, 2.8);
}

function isFrameOnlyPlaybackCandidate(cctv) {
    const url = cctv?.directUrl || cctv?.url || '';
    return url.includes('its.gn.go.kr/popup')
        || url.includes('gangneung_player.html')
        || url.includes('cctvPopup.do')
        || url.includes('hrfco.go.kr');
}

function shouldIsolateProblemCamera(cctv) {
    if (isKnownUnavailableCamera(cctv)) return true;
    const health = cctv?._health || getCameraHealthMeta(cctv);
    if (!health) return false;
    if (health.status === 'UNSUPPORTED') return true;
    if (['PROBE_FAILING', 'CAMERA_CRITICAL', 'CAMERA_INVESTIGATE', 'PLAYBACK_ERROR', 'QUALITY_DOWN', 'Z3_CACHE_MISS'].includes(health.status)) {
        return true;
    }
    if (health.status === 'DOWN' && !isAggregateOnlyHealthWarning(cctv, health) && hasCameraSpecificPlaybackProblem(cctv)) {
        return true;
    }
    return false;
}

function isDirectVideoPlaybackCandidate(cctv) {
    const url = cctv?.directUrl || cctv?.url || '';
    const source = cctv?.source || '';
    const kind = getUrlParam(url, 'kind');
    return cctv?.urlType === 'daejeon_mp4_dynamic'
        || isDaejeonDirectMp4Candidate(cctv, url, source, kind, getUrlParam(url, 'cctvip'), cctv?.original_id)
        || url.includes('.mp4')
        || url.includes('.m3u8')
        || url.includes('/kb?cctvip=')
        || url.includes('/jeju?id=')
        || url.includes('workers.dev')
        || url.includes('sslip.io')
        || ['JEJU', 'NOWJEJU', 'TRENDWORLD', 'KBS', 'GITS'].includes(source)
        || (source === 'UTIC' && ['Z3', 'EE', 'EEE', 'KB'].includes(kind));
}

function getStreamQualityScore(cctv) {
    const url = cctv.directUrl || cctv.url || '';
    const source = cctv.source || '';
    const kind = getUrlParam(url, 'kind');
    const daejeonDirectMp4Candidate = isDaejeonDirectMp4Candidate(
        cctv,
        url,
        source,
        kind,
        getUrlParam(url, 'cctvip'),
        cctv.original_id
    );
    let score = SOURCE_QUALITY_SCORES[source] || 0.72;

    if (isDirectVideoPlaybackCandidate(cctv)) {
        score += 0.08;
    }
    if (isFrameOnlyPlaybackCandidate(cctv)) {
        score -= 0.24;
    }

    const z3CacheMeta = getZ3CacheRiskMeta(cctv);
    if (z3CacheMeta?.status === 'Z3_CACHE_MISS') {
        score -= 0.28;
    } else if (z3CacheMeta?.status === 'Z3_CACHE_STALE') {
        score -= 0.08;
    }

    if (cctv.backup_urls && cctv.backup_urls.length > 0) {
        score += 0.04;
    }

    if (cctv.urlType === 'daejeon_mp4_dynamic') {
        score += 0.08;
    }
    if (daejeonDirectMp4Candidate) {
        score += 0.12;
    }
    if (url.includes('.m3u8') || url.includes('/kb?cctvip=') || url.includes('workers.dev')) {
        score += 0.06;
    }
    if (source === 'JEJU' || url.includes(`${PUBLIC_PROXY_HOST}/jeju`)) {
        score += 0.08;
    }
    if (source === 'UTIC' && kind === 'E' && inferRegionKey(cctv) === 'DAEJEON' && !daejeonDirectMp4Candidate) {
        score -= 0.04;
    }
    if (url.includes('cctvlo.geumriver.go.kr')) {
        score -= 0.22;
    }
    if ((url.includes('openDataCctvStream.jsp') || url.includes('utic.go.kr/jsp')) && !daejeonDirectMp4Candidate) {
        score -= 0.08;
    }
    if (url.includes('its.gn.go.kr/popup') || url.includes('gangneung_player.html') || url.includes('cctvPopup.do')) {
        score -= 0.1;
    }

    const policy = state.qualityPolicy?.cameras?.[cctv.id] || state.qualityPolicy?.sources?.[source];
    if (policy && Number(policy.confidence) >= 20 && Number.isFinite(Number(policy.score))) {
        score = (score * 0.35) + ((Number(policy.score) / 100) * 0.65);
    }
    return Math.max(0.4, Math.min(0.98, score));
}

function getRoadContextPriority(cctv, distanceKm) {
    const normalizedName = String(cctv.name || '').replace(/\s+/g, '');
    const source = cctv.source || '';
    const looksScenic = SCENIC_CONTEXT_PATTERN.test(normalizedName) || source === 'KBS';
    const looksOutskirt = source === 'NTIC' || OUTSKIRT_CONTEXT_PATTERN.test(normalizedName);
    const looksUrban = URBAN_CONTEXT_PATTERN.test(normalizedName) && !looksOutskirt;

    let score = 0;

    if (looksOutskirt) {
        score += looksUrban ? 2.0 : 4.5;
    }

    if (looksUrban) {
        score -= 1.2;
    } else if (!looksOutskirt && distanceKm < 1.2) {
        score -= 0.5;
    }

    if (looksScenic && !looksUrban) {
        score += Number.isFinite(distanceKm) && distanceKm < 3 ? 1.6 : 0.8;
    }

    return score;
}

function getTrafficContextPriority(cctv, distanceKm) {
    const normalizedName = String(cctv.name || '').replace(/\s+/g, '');
    const source = cctv.source || '';
    const url = cctv.directUrl || cctv.url || '';
    const kind = getUrlParam(url, 'kind');
    const looksTraffic = TRAFFIC_CONTEXT_PATTERN.test(normalizedName);
    const looksOutskirt = source === 'NTIC' || OUTSKIRT_CONTEXT_PATTERN.test(normalizedName);
    const looksUrban = URBAN_CONTEXT_PATTERN.test(normalizedName) && !looksOutskirt;
    const looksScenic = SCENIC_CONTEXT_PATTERN.test(normalizedName);
    const isUticRoad = source === 'UTIC';
    const isNationalTraffic = source === 'NTIC' || kind === 'Z3';

    let score = 0;

    if (isNationalTraffic) score -= 7;
    if (isUticRoad) score -= 3;
    if (looksTraffic) score -= 4.5;
    if (looksOutskirt) score -= 2.5;

    if (looksUrban) score += 1.8;
    if (looksScenic || ['NOWJEJU', 'TRENDWORLD', 'YOUTUBE'].includes(source)) score += 3;
    if (Number.isFinite(distanceKm) && distanceKm > 12) score += Math.min(4, (distanceKm - 12) * 0.22);

    return score;
}

function getSourceResilienceAdjustment(cctv, health, distanceKm) {
    const source = cctv?.source || '';
    const jejuHealth = state.regionHealth.JEJU;
    const jejuStatus = jejuHealth?.status || '';
    const jejuIsUnstable = ['DEGRADED', 'DOWN'].includes(jejuStatus);

    if (!jejuIsUnstable) return 0;

    if (source === 'JEJU' || isJejuUticProxyable(cctv)) {
        if (Number.isFinite(distanceKm) && distanceKm <= 2) {
            return -Math.max(0, (health?.penalty || 0) - 0.8);
        }
        return 0;
    }

    if (['NOWJEJU', 'TRENDWORLD'].includes(source) && Number.isFinite(distanceKm) && distanceKm <= DYNAMIC_BACKUP_RADIUS_KM) {
        return 0;
    }

    if (health?.status === 'UNSUPPORTED') {
        return 4;
    }

    return 0;
}

function getSortPriorityScore(parts) {
    const {
        distance,
        healthPenalty,
        streamQuality,
        roadContextPriority,
        trafficContextPriority = 0,
        sourceResilience,
        backupBonus,
        qualityAdjustment
    } = parts;

    switch (state.sortMode) {
        case 'nearest':
            return distance + (healthPenalty * 0.65) + qualityAdjustment + sourceResilience - (backupBonus * 0.4);
        case 'urban':
            return distance + healthPenalty + ((1 - streamQuality) * 4) + (roadContextPriority * 1.9) + qualityAdjustment + sourceResilience - backupBonus;
        case 'traffic':
            return (distance * 0.72) + (healthPenalty * 0.85) + ((1 - streamQuality) * 4.5) + trafficContextPriority + (qualityAdjustment * 0.85) + sourceResilience - (backupBonus * 0.7);
        case 'stability':
            return (distance * 0.55) + (healthPenalty * 1.35) + ((1 - streamQuality) * 5.5) + (qualityAdjustment * 1.45) + roadContextPriority + sourceResilience - backupBonus;
        default:
            return distance + (healthPenalty * 0.65) + qualityAdjustment + sourceResilience - (backupBonus * 0.4);
    }
}

function decorateNearestCandidate(cctv, lat, lng) {
    const distance = getDistance(lat, lng, cctv.lat, cctv.lng);
    const health = getCameraHealthMeta(cctv);
    const streamQuality = getStreamQualityScore(cctv);
    const backupBonus = cctv.backup_urls && cctv.backup_urls.length > 0 ? 0.6 : 0;
    const roadContextPriority = getRoadContextPriority(cctv, distance);
    const trafficContextPriority = getTrafficContextPriority(cctv, distance);
    const sourceResilience = getSourceResilienceAdjustment(cctv, health, distance);
    const qualityAdjustment = getQualitySummaryAdjustment(cctv);
    const rankingHealthPenalty = getRankingHealthPenalty(cctv, health, distance);
    const priorityScore = getSortPriorityScore({
        distance,
        healthPenalty: rankingHealthPenalty,
        streamQuality,
        roadContextPriority,
        trafficContextPriority,
        sourceResilience,
        backupBonus,
        qualityAdjustment
    });

    return {
        ...cctv,
        distance,
        _health: health,
        _streamQuality: streamQuality,
        _roadContextPriority: roadContextPriority,
        _trafficContextPriority: trafficContextPriority,
        _sourceResilience: sourceResilience,
        _qualityAdjustment: qualityAdjustment,
        _rankingHealthPenalty: rankingHealthPenalty,
        _priorityScore: priorityScore
    };
}

function getExpandedCandidatesWithinRadius(lat, lng, radiusKm) {
    if (!Array.isArray(state.cctvData)) return [];
    const latDelta = radiusKm / 111;
    const lngDelta = radiusKm / Math.max(35, 111 * Math.cos((lat * Math.PI) / 180));

    return state.cctvData
        .filter(cctv => {
            if (!Number.isFinite(cctv.lat) || !Number.isFinite(cctv.lng)) return false;
            if (Math.abs(cctv.lat - lat) > latDelta || Math.abs(cctv.lng - lng) > lngDelta) return false;
            return getDistance(lat, lng, cctv.lat, cctv.lng) <= radiusKm;
        });
}

function hasPositivePlaybackEvidence(cctv, health = getCameraHealthMeta(cctv)) {
    if (!cctv) return false;
    if (health?.status === 'PLAYING' || health?.status === 'CANARY_OK' || health?.status === 'QUALITY_OK') return true;

    const canary = getCanaryCameraRecord(cctv);
    if (canary?.ok || cctv._probeVerdict === 1) return true;

    const metrics = normalizeQualitySummary(getCameraQualitySummary(cctv));
    return Boolean(metrics && metrics.samples >= 3 && metrics.successRate >= 0.88 && metrics.failureRate <= 0.12);
}

function isStabilityModePlayableCandidate(cctv) {
    if (!cctv || !cctv.id) return false;
    const health = cctv._health || getCameraHealthMeta(cctv);
    if (isUnsupportedBrowserStream(cctv)) return false;
    if (health?.status === 'UNSUPPORTED') {
        return false;
    }
    return Boolean(cctv.directUrl || cctv.url);
}

function getStabilityModeAssuranceScore(cctv) {
    const health = cctv._health || getCameraHealthMeta(cctv);
    const confidence = getCameraPlaybackConfidence(cctv, health);
    const source = cctv.source || '';
    const url = cctv.directUrl || cctv.url || '';
    const distance = Number(cctv.distance);
    const streamQuality = Number.isFinite(cctv._streamQuality) ? cctv._streamQuality : getStreamQualityScore(cctv);
    const qualityAdjustment = Number.isFinite(cctv._qualityAdjustment) ? cctv._qualityAdjustment : getQualitySummaryAdjustment(cctv);
    const penalty = Number(cctv._rankingHealthPenalty ?? health?.penalty ?? 0) || 0;
    const isDirect = isDirectVideoPlaybackCandidate(cctv);
    const hasEvidence = hasPositivePlaybackEvidence(cctv, health);

    const tonePenalty = {
        ok: -16,
        'ok-soft': -10,
        unknown: 0,
        warn: 12,
        danger: 90
    }[confidence.tone] ?? 4;

    let score = (Number.isFinite(distance) ? distance * 0.82 : 70)
        + (penalty * 3.6)
        + ((1 - streamQuality) * 15)
        + (qualityAdjustment * 2.2)
        + tonePenalty;

    if (hasEvidence) score -= 18;
    if (health?.status === 'QUALITY_OK') score -= 8;
    if (isDirect) score -= 8;
    if (url.includes('.m3u8') || url.includes('.mp4') || url.includes('/kb?cctvip=') || url.includes('/jeju?id=')) score -= 5;
    if (source === 'SPATIC') score -= 7;
    if (source === 'TOPIS' || source === 'BUSAN_ITS' || source === 'DAEGU') score -= 4;
    if (cctv.backup_urls && cctv.backup_urls.length > 0) score -= 3;
    if (isFrameOnlyPlaybackCandidate(cctv)) score += 12;
    if (source === 'GITS' && !hasEvidence) score += 8;
    if (source === 'UTIC' && getUrlParam(url, 'kind') === 'Z3' && !hasEvidence) score += 7;
    if (health?.status === 'DOWN' && !isAggregateOnlyHealthWarning(cctv, health)) score += 55;
    if (health?.status === 'QUALITY_DOWN') score += 45;

    return score;
}

function buildStabilityModeOrdering(ranked, lat, lng) {
    const byId = new Map();
    ranked.forEach(cctv => {
        if (cctv?.id) byId.set(cctv.id, cctv);
    });

    const addExpanded = (radiusKm) => {
        getExpandedCandidatesWithinRadius(lat, lng, radiusKm).forEach(cctv => {
            if (!cctv?.id || byId.has(cctv.id)) return;
            byId.set(cctv.id, decorateNearestCandidate(cctv, lat, lng));
        });
    };

    addExpanded(STABILITY_MODE_EXPANDED_RADIUS_KM);
    let playable = Array.from(byId.values()).filter(isStabilityModePlayableCandidate);
    if (playable.length < STABILITY_MODE_PRIMARY_TARGET * 2) {
        addExpanded(STABILITY_MODE_EMERGENCY_RADIUS_KM);
        playable = Array.from(byId.values()).filter(isStabilityModePlayableCandidate);
    }

    const scoredPlayable = playable
        .map(cctv => ({
            ...cctv,
            _stabilityAssuranceScore: getStabilityModeAssuranceScore(cctv)
        }))
        .sort((a, b) => a._stabilityAssuranceScore - b._stabilityAssuranceScore || a.distance - b.distance);

    const reserved = new Set();
    const picked = [];
    scoredPlayable.forEach(cctv => {
        if (picked.length >= STABILITY_MODE_PRIMARY_TARGET) return;
        if (hasReservedCctvKey(cctv, reserved)) return;
        picked.push(cctv);
        addCctvReservationKeys(reserved, cctv);
    });

    const pickedIds = new Set(picked.map(cctv => cctv.id));
    const remainingPlayable = scoredPlayable.filter(cctv => !pickedIds.has(cctv.id));
    const isolated = Array.from(byId.values())
        .filter(cctv => !pickedIds.has(cctv.id) && !remainingPlayable.some(item => item.id === cctv.id))
        .sort((a, b) => (a._priorityScore ?? 99) - (b._priorityScore ?? 99) || a.distance - b.distance);

    return picked.concat(remainingPlayable, isolated);
}

function getStableModulo(value, modulo) {
    if (!modulo) return 0;
    const text = String(value || '');
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) {
        hash = ((hash * 31) + text.charCodeAt(i)) >>> 0;
    }
    return hash % modulo;
}

function formatDistance(distanceKm) {
    if (!Number.isFinite(distanceKm)) return '거리 미확인';
    if (distanceKm < 1) return `${Math.round(distanceKm * 1000)}m`;
    return `${distanceKm.toFixed(distanceKm < 10 ? 1 : 0)}km`;
}

function formatRelativeTime(timestamp) {
    if (!timestamp) return '업데이트 시각 없음';

    const parsed = parseHealthTimestamp(timestamp);

    if (Number.isNaN(parsed.getTime())) {
        return timestamp;
    }

    const diffMs = Date.now() - parsed.getTime();
    const diffMinutes = Math.max(0, Math.round(diffMs / 60000));

    if (diffMinutes < 1) return '방금 전 점검';
    if (diffMinutes < 60) return `${diffMinutes}분 전 점검`;

    const diffHours = Math.round(diffMinutes / 60);
    if (diffHours < 24) return `${diffHours}시간 전 점검`;

    return formatKstDateTime(parsed);
}

/* 날짜·시각 표기 — LDS §27 · docs/DATE_FORMAT.md (렛츠뷰)
 *   formatKstDateTime(값)  → 26.12.30 (수) 15:50   (약식 일시, KST)
 *   값: Date · ISO 문자열. 해석 못 하면 원문 그대로. */
const KST_DAYS = ['일', '월', '화', '수', '목', '금', '토'];
function formatKstDateTime(value) {
    if (!value) return '';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const k = new Date(date.getTime() + 9 * 3600000);
    const p = (n) => (n < 10 ? '0' : '') + n;
    return `${p(k.getUTCFullYear() % 100)}.${p(k.getUTCMonth() + 1)}.${p(k.getUTCDate())} (${KST_DAYS[k.getUTCDay()]}) ${p(k.getUTCHours())}:${p(k.getUTCMinutes())}`;
}

function parseHealthTimestamp(timestamp) {
    if (!timestamp) return new Date(NaN);
    const normalized = String(timestamp).trim();
    if (!normalized) return new Date(NaN);

    if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(normalized)) {
        return new Date(normalized);
    }

    // GitHub Actions writes bare timestamps in UTC. Without the Z suffix,
    // browsers treat them as local time and make fresh checks look 9 hours old in Korea.
    return new Date(normalized.replace(' ', 'T') + 'Z');
}

function isStaleHealthTimestamp(timestamp, maxAgeMs = HEALTH_STALE_MS) {
    const parsed = parseHealthTimestamp(timestamp);
    if (Number.isNaN(parsed.getTime())) return true;
    return Date.now() - parsed.getTime() > maxAgeMs;
}

function renderServiceStatusBanner() {
    // Camera health remains visible on each player; the global overlay is disabled.
    hideServiceStatusBanner(true);
}

function clearServiceStatusBannerTimers() {
    if (state.serviceBannerTimer) {
        clearTimeout(state.serviceBannerTimer);
        state.serviceBannerTimer = null;
    }

    if (state.serviceBannerCountdownTimer) {
        clearInterval(state.serviceBannerCountdownTimer);
        state.serviceBannerCountdownTimer = null;
    }
}

function hideServiceStatusBanner(clearContent = false) {
    const banner = $('#service-status-banner');
    if (!banner) return;

    clearServiceStatusBannerTimers();
    banner.classList.add('hidden');
    if (clearContent) banner.innerHTML = '';
}

function showStreamLoadingIndicator(wrapper, title, detail) {
    if (!wrapper) return null;
    const existing = wrapper.querySelector('.video-loading-indicator');
    if (existing) existing.remove();

    const indicator = document.createElement('div');
    indicator.className = 'video-loading-indicator';
    indicator.innerHTML = `
        <span class="video-loading-spinner" aria-hidden="true"></span>
        <span class="video-loading-copy">
            <strong>${escapeHtml(title)}</strong>
            <span>${escapeHtml(detail)}</span>
        </span>
    `;
    wrapper.appendChild(indicator);
    return indicator;
}

function bindStreamLoadingIndicator(wrapper, media, indicator) {
    if (!wrapper || !media || !indicator) return;
    if (media.classList && media.classList.contains('video-placeholder')) {
        indicator.remove();
        return;
    }

    let settled = false;
    const cleanupFns = [];
    const clear = () => {
        if (settled) return;
        settled = true;
        cleanupFns.forEach(fn => fn());
        if (indicator.parentElement) indicator.remove();
    };

    // F11: 10초가 지나도 준비되지 않으면 '연결이 늦어지고 있어요'와 '다시 시도'·'다른 카메라' 버튼을 보여준다.
    const slowTimer = setTimeout(() => {
        if (settled || !indicator.isConnected) return;
        indicator.classList.add('is-slow');
        const titleEl = indicator.querySelector('.video-loading-copy strong');
        const copyEl = indicator.querySelector('.video-loading-copy span');
        if (titleEl) titleEl.textContent = '연결이 늦어지고 있어요';
        if (copyEl) copyEl.textContent = '회선이 느리거나 응답이 지연되고 있습니다.';
        if (!indicator.querySelector('.video-loading-actions')) {
            const actions = document.createElement('div');
            actions.className = 'video-loading-actions';
            actions.innerHTML = `
                <button type="button" class="video-loading-btn is-retry" data-loading-retry>다시 시도</button>
                <button type="button" class="video-loading-btn is-swap" data-loading-swap>다른 카메라</button>
            `;
            const panel = wrapper.closest ? wrapper.closest('.video-panel') : null;
            actions.querySelector('[data-loading-retry]')?.addEventListener('click', (e) => {
                e.stopPropagation();
                const cctv = panel ? getPanelCctv(panel) : (media._activeCctv || null);
                clear();
                if (panel && cctv && typeof populatePanel === 'function') {
                    populatePanel(panel, cctv, Number(panel.dataset.slotIndex || 0));
                } else if (cctv) {
                    openVideoLayer(cctv, { keepIntent: false });
                } else {
                    renderVideoGrid();
                }
            });
            actions.querySelector('[data-loading-swap]')?.addEventListener('click', (e) => {
                e.stopPropagation();
                if (panel) {
                    const trigger = panel.querySelector('.cctv-select-trigger');
                    if (trigger) trigger.click();
                } else if (typeof navigateVideoLayer === 'function') {
                    navigateVideoLayer(1);
                }
            });
            indicator.appendChild(actions);
        }
    }, 10000);
    cleanupFns.push(() => clearTimeout(slowTimer));

    if (media.tagName === 'VIDEO') {
        ['loadeddata', 'playing', 'canplay', 'timeupdate'].forEach(eventName => {
            const handler = () => {
                if (media.readyState >= 2 && media.videoWidth > 0) clear();
            };
            media.addEventListener(eventName, handler);
            cleanupFns.push(() => media.removeEventListener(eventName, handler));
        });

        // Fix 3: 표시 자체의 상한 — 워치독·페일오버가 멈춘 경로에서도
        // 15초 뒤에는 정직한 실패 상태로 전환한다 (역곡고가사거리처럼
        // "대체 영상 연결 중"이 2분 넘게 남은 경우). 워치독이 먼저 처리하면
        // 표시가 이미 사라져 있어 아무것도 안 한다. 제주 카메라는 시작
        // 상한이 18초라 그쪽을 존중한다.
        const hardTimeoutMs = Math.max(URL_PREPARE_TIMEOUT_MS, getPlaybackTimeoutMs(media._activeCctv || null));
        const hardTimer = setTimeout(() => {
            if (settled || !indicator.isConnected) return;
            // Fix 5: 얼어붙은 첫 프레임은 재생이 아니다. readyState만
            // 보고 넘기면 단독에서 "대체 영상 연결 중"이 무기한 남는다.
            if (isVideoProgressing(media)) {
                clear();
                return;
            }
            const panel = wrapper.closest ? wrapper.closest('.video-panel') : null;
            // Fix 5: 단독 레이어(#video-frame)에는 .video-panel 조상이
            // 없어서 지금까지는 여기서 그냥 끝났다. 단독에서도 같은
            // 실패 상태(재시도·다른 카메라)를 보여준다. 카메라는
            // video에 붙은 _activeCctv에서 읽는다.
            const stuckCctv = panel
                ? getPanelCctv(panel)
                : (media._activeCctv
                    || (media.dataset?.activeCctvId ? findCctvById(media.dataset.activeCctvId) : null));
            const slotIndex = panel ? Number(panel.dataset.slotIndex) : NaN;
            clear();
            cleanupVideo(wrapper);
            if (!stuckCctv) return;
            if (panel && !panel.isConnected) return;
            const retryIndex = Number.isFinite(slotIndex) ? slotIndex : 0;
            const errPh = createErrorPlaceholder({
                message: '영상 연결이 지연되고 있습니다',
                detail: '연결이 오래 걸리고 있습니다. 다시 시도하거나 다른 카메라를 골라 보세요.',
                retryFn: () => {
                    if (panel) {
                        if (panel.isConnected) attachStreamToPanel(panel, stuckCctv, retryIndex, { newIntent: true });
                    } else if (typeof openVideoLayer === 'function') {
                        openVideoLayer(stuckCctv);
                    }
                },
                cctv: stuckCctv
            });
            wrapper.appendChild(errPh);
        }, hardTimeoutMs);
        cleanupFns.push(() => clearTimeout(hardTimer));
    } else if (media.tagName === 'IFRAME') {
        const timer = setTimeout(clear, 1200);
        cleanupFns.push(() => clearTimeout(timer));
    } else {
        clear();
    }
}

function getStreamLoadingCopy(cctv, isFallback = false, fallbackIndex = 0, backupCount = 0) {
    if (isFallback) {
        return {
            title: '대체 영상 연결 중',
            detail: `${cctv?.name || '대체 영상'}으로 전환합니다. (${fallbackIndex}/${backupCount})`
        };
    }

    const isJejuCandidate = inferRegionKey(cctv) === 'JEJU';
    if (isJejuCandidate) {
        return {
            title: '원본 영상 연결 중',
            detail: '최대 18초까지 기다린 뒤 실패하면 대체 영상을 연결합니다.'
        };
    }

    return {
        title: '영상 연결 중',
        detail: '재생 준비가 끝나면 자동으로 표시됩니다.'
    };
}

function renderPanelHealthBadge(panel, cctv) {
    // The "● 재생 불안정" pill that used to sit next to the CCTV
    // name was redundant with the colored status dot inside the
    // .cctv-select-trigger button. Strip any leftover badge node
    // and skip rendering.
    panel?.querySelector?.('.panel-health-badge')?.remove?.();
}

function renderSelectTrigger(panel, cctv, fallbackLabel) {
    const trigger = panel.querySelector('.cctv-select-trigger');
    if (!trigger) return;

    const health = getCameraHealthMeta(cctv);
    const confidence = getCameraPlaybackConfidence(cctv, health);
    const fullLabel = cctv?.name || fallbackLabel || 'CCTV 선택';
    const parsed = parseCctvLabel(fullLabel);
    const sourceMeta = getSourceMeta(cctv);
    const statusLabel = getCctvStatusLabel(cctv);
    trigger.innerHTML = '';

    // The data-source dot (SPATIC / UTIC / NTIC) used to sit on the LEFT
    // of the name, paired with the playback-status dot on the right.
    // That made the trigger feel double-decorated. We keep only the
    // status dot (right) which conveys playback health — the more useful
    // signal — and surface the source label through the tooltip.

    const name = document.createElement('span');
    name.className = 'cctv-select-name';
    appendCctvBadgeNodes(name, parsed);
    if (parsed.direction) {
        // "장소 (방향)" 형식 — direction은 흐리게 강조
        const mainSpan = document.createElement('span');
        mainSpan.className = 'cctv-select-main';
        mainSpan.textContent = parsed.main;
        const dirSpan = document.createElement('span');
        dirSpan.className = 'cctv-select-direction';
        dirSpan.textContent = ` (${parsed.direction})`;
        name.append(mainSpan, dirSpan);
    } else {
        name.append(document.createTextNode(parsed.main));
    }

    const dot = document.createElement('span');
    dot.className = `cctv-status-dot tone-${confidence.tone}`;
    dot.setAttribute('aria-hidden', 'true');

    trigger.append(name, dot);
    trigger.title = `${parsed.full}${statusLabel ? ` · ${statusLabel}` : ''} · ${sourceMeta.label} · ${confidence.label} · ${confidence.title} · ${formatRelativeTime(health.lastUpdated)}`;
    trigger.setAttribute('aria-label', `${parsed.full}${statusLabel ? `, ${statusLabel}` : ''}, ${sourceMeta.label}, ${confidence.label}`);
    renderPanelTrafficBadge(panel, cctv);
}

function getPanelCctv(panel) {
    const cctvId = panel && panel.dataset ? panel.dataset.cctvId : null;
    if (!cctvId) return null;
    return state.nearestCctvs.find(item => item.id === cctvId) || findCctvById(cctvId);
}

function updatePanelHealthUi(panel, cctv) {
    if (!panel || !cctv) return;
    renderSelectTrigger(panel, cctv);
    renderPanelHealthBadge(panel, cctv);
    updatePanelPinUi(panel, Number(panel.dataset.slotIndex || 0), cctv);
    populateSelectOptions(panel, Number(panel.dataset.cctvIndex || panel.dataset.slotIndex || 0));
}

function refreshVisiblePanelHealth() {
    document.querySelectorAll('.video-panel').forEach(panel => {
        const cctv = getPanelCctv(panel);
        if (cctv) updatePanelHealthUi(panel, cctv);
    });
}

function updateVideoLayerHealthUi(cctv) {
    if (!cctv || state.activeCctvId !== cctv.id) return;
    const layer = $('#video-layer');
    if (!layer || !layer.classList.contains('active')) return;

    const subTitle = $('#video-layer-title .video-title-sub');
    if (!subTitle) return;

    const health = getCameraHealthMeta(cctv);
    const sourceMeta = getSourceMeta(cctv);

    subTitle.innerHTML = `
        <span class="source-dot" style="background:${sourceMeta.color}" aria-hidden="true"></span>
        <span class="video-title-source">${escapeHtml(sourceMeta.label)}</span>
        <span class="panel-health-sep">·</span>
        <span class="tone-${health.tone}">${health.shortLabel}</span>
        <span class="panel-health-sep">·</span>
        <span>${formatRelativeTime(health.lastUpdated)}</span>
    `;
}

function setPlaybackHealth(cctv, nextHealth) {
    if (!cctv || !cctv.id) return;
    const now = Date.now();
    state.cameraPlaybackHealth.set(cctv.id, {
        status: nextHealth.status,
        shortLabel: nextHealth.shortLabel,
        longLabel: nextHealth.longLabel,
        tone: nextHealth.tone,
        penalty: nextHealth.penalty,
        lastUpdated: new Date(now).toISOString(),
        storedAt: now
    });
    queueStoredPlaybackHealthPersist();
    updateVideoLayerHealthUi(cctv);
}

function getTelemetrySampleDecision() {
    try {
        const existing = localStorage.getItem(TELEMETRY_SAMPLE_STORAGE_KEY);
        if (existing === 'in') return true;
        if (existing === 'out') return false;

        const bytes = new Uint8Array(1);
        if (!window.crypto || typeof window.crypto.getRandomValues !== 'function') return false;
        window.crypto.getRandomValues(bytes);
        const sampledIn = (bytes[0] / 255) < QUALITY_TELEMETRY_SAMPLE_RATE;
        localStorage.setItem(TELEMETRY_SAMPLE_STORAGE_KEY, sampledIn ? 'in' : 'out');
        return sampledIn;
    } catch {
        return false;
    }
}

function canQueueQualityTelemetry() {
    if (!QUALITY_TELEMETRY_ENDPOINT || !getTelemetrySampleDecision()) return false;

    try {
        const today = new Date().toISOString().slice(0, 10);
        const raw = localStorage.getItem(TELEMETRY_DAILY_STORAGE_KEY);
        const stateForDay = raw ? JSON.parse(raw) : {};
        const count = stateForDay.date === today ? Number(stateForDay.count || 0) : 0;
        if (count >= QUALITY_TELEMETRY_DAILY_LIMIT) return false;

        localStorage.setItem(TELEMETRY_DAILY_STORAGE_KEY, JSON.stringify({ date: today, count: count + 1 }));
        return true;
    } catch {
        return false;
    }
}

function sanitizeTelemetryText(value, maxLength = 80) {
    return String(value || '').replace(/[^\p{L}\p{N}\s._@()[\]-]/gu, '').trim().slice(0, maxLength);
}

function recordQualityEvent(cctv, eventType, details = {}) {
    if (!cctv || !cctv.id || !canQueueQualityTelemetry()) return;

    const payload = {
        app_version: APP_BUILD_VERSION,
        event_type: eventType,
        camera_id: sanitizeTelemetryText(cctv.id, 96),
        camera_name: sanitizeTelemetryText(cctv.name, 80),
        source: sanitizeTelemetryText(cctv.source || inferRegionKey(cctv), 32),
        region: sanitizeTelemetryText(inferRegionKey(cctv), 32),
        source_index: Number.isFinite(Number(details.sourceIndex)) ? Number(details.sourceIndex) : 0,
        used_fallback: Boolean(details.usedFallback),
        first_frame_ms: Number.isFinite(Number(details.firstFrameMs)) ? Math.round(Number(details.firstFrameMs)) : null,
        fail_ms: Number.isFinite(Number(details.failMs)) ? Math.round(Number(details.failMs)) : null,
        stall_count: Number.isFinite(Number(details.stallCount)) ? Math.max(0, Math.round(Number(details.stallCount))) : 0,
        video_width: Number.isFinite(Number(details.videoWidth)) ? Math.round(Number(details.videoWidth)) : null,
        video_height: Number.isFinite(Number(details.videoHeight)) ? Math.round(Number(details.videoHeight)) : null,
        bandwidth_kbps: Number.isFinite(Number(details.bandwidthEstimateKbps)) ? Math.round(Number(details.bandwidthEstimateKbps)) : null,
        hls_level: Number.isFinite(Number(details.currentLevel)) ? Math.round(Number(details.currentLevel)) : null,
        reason: sanitizeTelemetryText(details.reason || '', 48),
        ts: new Date().toISOString()
    };

    state.qualityTelemetryQueue.push(payload);
    if (state.qualityTelemetryQueue.length > QUALITY_TELEMETRY_QUEUE_LIMIT) {
        state.qualityTelemetryQueue.splice(0, state.qualityTelemetryQueue.length - QUALITY_TELEMETRY_QUEUE_LIMIT);
    }

    if (state.qualityTelemetryQueue.length >= 3) {
        flushQualityTelemetry();
    } else if (!qualityTelemetryFlushTimer) {
        qualityTelemetryFlushTimer = setTimeout(flushQualityTelemetry, 1200);
    }
}

function flushQualityTelemetry() {
    if (qualityTelemetryFlushTimer) {
        clearTimeout(qualityTelemetryFlushTimer);
        qualityTelemetryFlushTimer = null;
    }

    if (!QUALITY_TELEMETRY_ENDPOINT || state.qualityTelemetryQueue.length === 0) return;
    const events = state.qualityTelemetryQueue.splice(0, state.qualityTelemetryQueue.length);
    const body = JSON.stringify({ events });

    try {
        if (navigator.sendBeacon) {
            const sent = navigator.sendBeacon(QUALITY_TELEMETRY_ENDPOINT, new Blob([body], { type: 'application/json' }));
            if (sent) return;
        }
        fetch(QUALITY_TELEMETRY_ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            keepalive: true
        }).catch(() => {});
    } catch {
        // Telemetry is optional; playback must never depend on it.
    }
}

function initVideoQualityTelemetry(panel, cctv, video) {
    if (!panel || !cctv || !video || video._qualityTelemetryInitialized) return;
    video._qualityTelemetryInitialized = true;
    video._qualityStartedAt = performance.now();
    video._qualityStallCount = 0;
    video._qualitySourceIndex = Number(video.dataset.sourceIndex || 0);

    const markStall = () => {
        video._qualityStallCount = Number(video._qualityStallCount || 0) + 1;
    };
    video.addEventListener('waiting', markStall);
    video.addEventListener('stalled', markStall);
}

function recordVideoQualitySuccess(video, cctv) {
    if (!video || !cctv || video._qualityReported) return;
    if (video.tagName === 'VIDEO' && (video.readyState < 2 || video.videoWidth <= 0)) return;

    video._qualityReported = true;
    const firstFrameMs = performance.now() - Number(video._qualityStartedAt || performance.now());
    const hls = video.hls || video._hlsInstance;
    const bandwidth = hls && hls.bandwidthEstimate > 0 ? Math.round(hls.bandwidthEstimate / 1000) : null;
    const currentLevel = hls ? hls.currentLevel : null;

    recordQualityEvent(cctv, firstFrameMs > QUALITY_SLOW_FIRST_FRAME_MS ? 'slow' : 'success', {
        firstFrameMs,
        stallCount: Number(video._qualityStallCount || 0),
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        sourceIndex: Number(video._qualitySourceIndex || 0),
        usedFallback: Number(video._qualitySourceIndex || 0) > 0,
        bandwidthEstimateKbps: bandwidth,
        currentLevel: currentLevel
    });
}

function recordVideoQualityFailure(video, cctv, reason) {
    if (!video || !cctv || video._qualityReported) return;

    video._qualityReported = true;
    recordQualityEvent(cctv, 'failure', {
        failMs: performance.now() - Number(video._qualityStartedAt || performance.now()),
        stallCount: Number(video._qualityStallCount || 0),
        sourceIndex: Number(video._qualitySourceIndex || 0),
        usedFallback: Number(video._qualitySourceIndex || 0) > 0,
        reason
    });
}

function getPlaybackTimeoutMs(cctv) {
    const source = cctv?.source || '';
    const regionKey = inferRegionKey(cctv);
    if (source === 'JEJU' || regionKey === 'JEJU') return JEJU_PLAYBACK_STARTUP_TIMEOUT_MS;
    return PLAYBACK_STARTUP_TIMEOUT_MS;
}

function getPlaybackStartupTimeoutMs(cctv, source, url) {
    if (source === 'JEJU' || inferRegionKey(cctv) === 'JEJU') {
        return JEJU_PLAYBACK_STARTUP_TIMEOUT_MS;
    }

    // Direct feeds either respond quickly or are unavailable. Do not block a
    // panel for the old 22-second generic HLS timeout before using a fallback.
    const isDirectHls = /\.m3u8(?:[?#]|$)/i.test(String(url || ''));
    const isFastSource = ['GITS', 'UTIC', 'ITS', 'NOWJEJU'].includes(String(source || '').toUpperCase());
    if (isDirectHls || isFastSource) return 9000;
    return getPlaybackTimeoutMs(cctv);
}

function armVideoPlaybackWatchdog(video, cctv, onUnhealthy, options = {}) {
    if (!video || video.tagName !== 'VIDEO' || typeof onUnhealthy !== 'function') return;

    const startupTimeoutMs = options.startupTimeoutMs || getPlaybackTimeoutMs(cctv);
    const stallTimeoutMs = options.stallTimeoutMs || PLAYBACK_STALL_TIMEOUT_MS;
    let failed = false;
    let hasStarted = false;
    let lastProgressAt = Date.now();
    let lastCurrentTime = 0;
    let stallStartedAt = null;
    const timers = [];
    let interval = null;

    const cleanup = () => {
        timers.forEach(timer => clearTimeout(timer));
        if (interval) clearInterval(interval);
        video.removeEventListener('loadeddata', markHealthy);
        video.removeEventListener('playing', markHealthy);
        video.removeEventListener('canplay', markHealthy);
        video.removeEventListener('timeupdate', markProgress);
        video.removeEventListener('waiting', markStall);
        video.removeEventListener('stalled', markStall);
        video.removeEventListener('error', failFast);
        video.removeEventListener('ended', handleEnded);
    };

    const fail = (reason) => {
        if (failed) return;
        failed = true;
        cleanup();
        console.warn(`[Playback] ${cctv?.name || 'CCTV'} unhealthy: ${reason}`);
        recordVideoQualityFailure(video, cctv, reason);
        setPlaybackHealth(cctv, {
            status: 'PLAYBACK_ERROR',
            shortLabel: '재생 불안정',
            longLabel: `${cctv?.name || 'CCTV'} 영상 재생 실패 감지`,
            tone: 'danger',
            penalty: 6
        });
        onUnhealthy(reason);
    };

    const recoverStall = (reason) => {
        if (typeof options.onStallRecovery !== 'function') return false;

        stallStartedAt = null;
        lastProgressAt = Date.now();
        lastCurrentTime = Number(video.currentTime || 0);

        try {
            options.onStallRecovery(reason);
            return true;
        } catch (error) {
            console.warn(`[Playback] ${cctv?.name || 'CCTV'} stall recovery failed:`, error);
            return false;
        }
    };

    function markHealthy() {
        if (video.readyState >= 2 && video.videoWidth > 0) {
            hasStarted = true;
            stallStartedAt = null;
            lastProgressAt = Date.now();
            const wrapper = video.closest('.video-content-wrapper') || video.parentElement;
            if (wrapper) wrapper.dataset.autoRetryPrimaryCount = '0';
            // Fix 4: 프레임이 잡히면 (시도 단위) 세션은 끝난다. 나중에
            // 같은 카메라가 멈추면 그때 새 세션으로 다시 잰다.
            // Fix 5: 단, 의도 앵커는 첫 프레임에 풀지 않는다. 얼어붙은
            // 프레임이 세션 시한을 무력화하는 것이 이슈 c의 원인이다.
            // 앵커는 실제 시간 흐름(markProgress)이 확인될 때만 풀린다.
            if (wrapper) clearFailoverSession(wrapper);
        }
    }

    // A looping clip jumps back to 0; without this the next lap reads as a stall.
    function noteLoopRestart(currentTime) {
        if (video.loop && currentTime + 1 < lastCurrentTime) lastCurrentTime = 0;
    }

    function markProgress() {
        const currentTime = Number(video.currentTime || 0);
        noteLoopRestart(currentTime);
        if (currentTime > lastCurrentTime + 0.05) {
            hasStarted = true;
            stallStartedAt = null;
            lastProgressAt = Date.now();
            lastCurrentTime = currentTime;
            // Fix 4: 시간이 흐르면 재생 중인 것이다. 세션 상한을 푼다.
            // Fix 5: 실제 재생이 확인됐을 때만 의도 앵커도 푼다.
            // 첫 프레임만 잡힌(markHealthy) 상태에서는 앵커가 유지돼
            // 18초 시한이 계속 잰다.
            video._lastProgressAt = Date.now();
            const progressWrapper = video.closest('.video-content-wrapper') || video.parentElement;
            clearFailoverSession(progressWrapper);
            clearFailoverIntent(progressWrapper);
        }
    }

    function markStall() {
        if (!stallStartedAt) stallStartedAt = Date.now();
    }

    function failFast() {
        if (options.ignoreTransientErrors && video.dataset.allowTransientErrors === 'true') {
            return;
        }
        fail('video-error');
    }

    function handleEnded() {
        if (options.ignoreTransientErrors && video.dataset.allowTransientErrors === 'true') {
            return;
        }
        fail('stream-ended');
    }

    video.addEventListener('loadeddata', markHealthy);
    video.addEventListener('playing', markHealthy);
    video.addEventListener('canplay', markHealthy);
    video.addEventListener('timeupdate', markProgress);
    video.addEventListener('waiting', markStall);
    video.addEventListener('stalled', markStall);
    video.addEventListener('error', failFast);
    video.addEventListener('ended', handleEnded);

    timers.push(setTimeout(() => {
        if (!hasStarted && (video.readyState < 2 || video.videoWidth === 0)) {
            fail('startup-timeout');
        }
    }, startupTimeoutMs));

    interval = setInterval(() => {
        if (!video.parentElement) {
            cleanup();
            return;
        }
        if (video.readyState >= 2 && video.videoWidth > 0) {
            const currentTime = Number(video.currentTime || 0);
            noteLoopRestart(currentTime);
            const progressed = currentTime > lastCurrentTime + 0.05;
            if (progressed) {
                hasStarted = true;
                stallStartedAt = null;
                lastProgressAt = Date.now();
                lastCurrentTime = currentTime;
                return;
            }
            const effectiveStallTimeout = Math.max(stallTimeoutMs || 9000, 8000);
            if ((!video.paused || video.ended) && Date.now() - lastProgressAt > effectiveStallTimeout) {
                if (!recoverStall('playback-stalled')) {
                    fail('playback-stalled');
                }
            }
        } else if (stallStartedAt && Date.now() - stallStartedAt > stallTimeoutMs) {
            if (!hasStarted || !recoverStall('network-stalled')) {
                fail('network-stalled');
            }
        }
    }, 1200);

    video._watchdogCleanup = cleanup;
}

function handlePanelVideoHealthEvent(event) {
    const video = event.target;
    if (!video || video.tagName !== 'VIDEO') return;

    const panel = video.closest('.video-panel');
    const activeCctv = video._activeCctv || (video.dataset.activeCctvId ? findCctvById(video.dataset.activeCctvId) : null);
    const cctv = activeCctv || getPanelCctv(panel);
    if (!panel || !cctv) return;

    if (event.type === 'error') {
        if (video.dataset.allowTransientErrors === 'true') {
            return;
        }
        recordVideoQualityFailure(video, cctv, 'video-error');
        setPlaybackHealth(cctv, {
            status: 'PLAYBACK_ERROR',
            shortLabel: '재생 불안정',
            longLabel: `${cctv.name || 'CCTV'} 영상 재생 오류 감지`,
            tone: 'danger',
            penalty: 6
        });
    } else {
        if (state.autoRetryCounts && cctv.id) {
            state.autoRetryCounts[cctv.id] = 0;
        }
        recordVideoQualitySuccess(video, cctv);
        setPlaybackHealth(cctv, {
            status: 'PLAYING',
            shortLabel: '✅ 재생 확인됨',
            longLabel: `${cctv.name || 'CCTV'} 현재 브라우저에서 재생 확인`,
            tone: 'ok',
            penalty: 0
        });
    }

    updatePanelHealthUi(panel, cctv);
    updateVideoLayerHealthUi(cctv);
}

function scheduleVideoHealthProbe(panel, cctv, video) {
    if (!panel || !cctv || !video || video.tagName !== 'VIDEO') return;
    initVideoQualityTelemetry(panel, cctv, video);

    [600, 1600, 3200, 5200].forEach(delay => {
        setTimeout(() => {
            if (!video.parentElement || !panel.contains(video)) return;
            if (video.readyState >= 2 && video.videoWidth > 0) {
                recordVideoQualitySuccess(video, cctv);
                setPlaybackHealth(cctv, {
                    status: 'PLAYING',
                    shortLabel: '재생 정상',
                    longLabel: `${cctv.name || 'CCTV'} 현재 브라우저에서 재생 확인`,
                    tone: 'ok',
                    penalty: 0
                });
                updatePanelHealthUi(panel, cctv);
            }
        }, delay);
    });
}

function removePanelHealthBadge(panel) {
    const badge = panel.querySelector('.panel-health-badge');
    if (badge) badge.remove();
}

function findCctvById(cctvId) {
    if (!cctvId) return null;
    return state.cctvById.get(cctvId) || null;
}

// === 카메라 고정 주소 (서비스 간 원장 연결 규격: cctv/?cctv=<id>) ===
// 국내 카메라는 단독 상세(영상 레이어)를, 세계 카메라는 세계 탭의 해당 카메라
// 영상을 연다. 카메라 id 기준이라 이름 변경·정렬 변경·데이터 갱신에도 유지된다.
const CAMERA_LEDGER_RETIRED_URL = 'ledger/retired-ids.json';

function showCameraPermalinkNotice(message) {
    let notice = document.getElementById('camera-permalink-notice');
    if (!notice) {
        notice = document.createElement('div');
        notice.id = 'camera-permalink-notice';
        notice.className = 'camera-permalink-notice';
        notice.setAttribute('role', 'status');
        notice.setAttribute('aria-live', 'polite');
        document.body.appendChild(notice);
    }
    notice.textContent = message;
    notice.classList.add('active');
    clearTimeout(notice._hideTimer);
    notice._hideTimer = setTimeout(() => notice.classList.remove('active'), 8000);
}

async function fetchLedgerIdSet(url) {
    try {
        const response = await fetch(`${url}?v=${APP_BUILD_VERSION}`, { cache: 'force-cache' });
        if (!response.ok) return null;
        const payload = await response.json();
        const ids = Array.isArray(payload) ? payload : payload?.ids;
        return Array.isArray(ids) ? new Set(ids.map(String)) : null;
    } catch {
        return null;
    }
}

async function explainMissingCameraPermalink(cctvId) {
    const retired = await fetchLedgerIdSet(CAMERA_LEDGER_RETIRED_URL);
    if (retired && retired.has(String(cctvId))) {
        showCameraPermalinkNotice('이 카메라는 현재 제공되지 않습니다. 주변 카메라 영상을 보여 드립니다.');
        return 'retired';
    }
    showCameraPermalinkNotice('요청한 카메라를 찾을 수 없습니다. 주소의 카메라 ID를 확인해 주세요.');
    return 'unknown';
}

async function openWorldTourPermalink(worldId) {
    state.pendingWorldOptions = { selectedId: worldId, viewMode: 'video' };
    if (state.mode !== 'world') {
        switchMode('world');
    } else {
        const pending = state.pendingWorldOptions;
        state.pendingWorldOptions = null;
        openWorldPage({ ...pending, keepSelected: true });
    }
}

async function verifyWorldTourPermalink(worldId) {
    let cams = [];
    try {
        cams = await loadWorldTourCams();
    } catch {
        return;
    }
    if (!cams.some(cam => String(cam.id) === String(worldId))) {
        await explainMissingCameraPermalink(worldId);
    }
}

async function resolveCameraPermalink(cctvId) {
    const domestic = findCctvById(cctvId);
    if (domestic) {
        state.permalinkCctvId = domestic.id;
        openVideoLayer(domestic);
        return 'domestic';
    }
    let cams = [];
    try {
        cams = await loadWorldTourCams();
    } catch {
        cams = [];
    }
    const world = cams.find(cam => String(cam.id) === String(cctvId));
    if (world) {
        await openWorldTourPermalink(world.id);
        return 'world';
    }
    return explainMissingCameraPermalink(cctvId);
}

function buildShareUrl(cctv) {
    const params = new URLSearchParams();
    params.set('lat', state.center.lat.toFixed(6));
    params.set('lng', state.center.lng.toFixed(6));
    params.set('name', state.keyword);
    params.set('mode', state.mode);
    if (state.mode === 'map' && state.highwayRouteActive && state.highwayRouteName) {
        params.set('route', state.highwayRouteName);
    } else if (state.mode === 'video' && state.activeHighwayVideoRoute) {
        params.set('route', state.activeHighwayVideoRoute);
        params.set('name', state.activeHighwayVideoRoute);
    }
    if (cctv && cctv.id) {
        params.set('cctv', cctv.id);
    }
    // Fix 3: syncUrlState가 이 URL로 교체하므로, 그리드 카메라를 남기지
    // 않으면 ?cams= 복원 정보가 첫 부트 직후 URL에서 사라진다. 현재
    // 그리드의 카메라를 함께 남겨 새로고침 뒤에도 같은 그리드가 복원되게
    // 한다 (공유 링크도 같은 그리드를 복원한다).
    // Fix 5: 패널 id를 그대로 쓰면 렌더 도중(슬롯 타이머 1개만 끝난
    // 상태)에 syncUrlState가 돌 때 ?cams=가 1개로 잘린다
    // (NOWJEJU_15,L380015,L380014,L380045 → NOWJEJU_1). 부분
    // 목록은 쓰지 않는다: 패널 id(중복 제거) → 현재 그리드 앞 N대 →
    // 복원 기록 순으로 보이는 패널 수만큼 채운다. 렌더 도중에도
    // URL은 온전한 4개를 유지하고, 새로고침 뒤 복원도 그 4개로 된다.
    // cams는 4분할 그리드 복원용이므로 영상(4분할) 화면에서만 남긴다. 지도 탭
    // URL에 묻으면 지도를 옮긴 뒤에도 옛 지역 그리드가 남아 다음 로드에서 현재
    // 지도 주변 목록 맨 앞에 끼어든다 (지도 클릭 → 다른 지역 영상 사고).
    if (state.mode === 'video') {
        const panelCount = document.querySelectorAll('.video-panel').length;
        const seenGridIds = new Set();
        const gridIds = [];
        const pushGridId = (id) => {
            if (!id || seenGridIds.has(id)) return;
            seenGridIds.add(id);
            gridIds.push(id);
        };
        document.querySelectorAll('.video-panel').forEach(p => {
            pushGridId(p.dataset.cctvId);
        });
        if (gridIds.length < panelCount && Array.isArray(state.nearestCctvs)) {
            state.nearestCctvs.forEach(cctv => {
                if (gridIds.length >= panelCount) return;
                if (cctv && cctv.id) pushGridId(cctv.id);
            });
        }
        // Fix 4: 부트 직후에는 패널의 dataset.cctvId가 아직 안 채워져 있다
        // (renderVideoGrid의 슬롯 타이머가 비동기로 채운다). 그 상태에서
        // syncUrlState가 URL을 갈아쓰면 ?cams=가 사라진다. 패널에 id가
        // 없으면 state에서 같은 그리드를 읽어 URL을 보존한다. 복원 기록이
        // 있으면 그것을, 없으면 지금 보이는 그리드 앞 4대를 쓴다.
        if (gridIds.length < panelCount && Array.isArray(state.restoredGridCctvIds)) {
            state.restoredGridCctvIds.forEach(pushGridId);
        }
        if (gridIds.length > 0) {
            params.set('cams', gridIds.join(','));
        }
    }
    return `${window.location.origin}${window.location.pathname}?${params.toString()}#${MODE_TAB_NAMES.includes(state.mode) ? state.mode : 'video'}`;
}

function buildCctvVideoShareUrl(cctv) {
    if (!cctv || !Number.isFinite(Number(cctv.lat)) || !Number.isFinite(Number(cctv.lng))) {
        return null;
    }

    const params = new URLSearchParams();
    params.set('lat', Number(cctv.lat).toFixed(6));
    params.set('lng', Number(cctv.lng).toFixed(6));
    params.set('name', cctv.name || 'CCTV');
    params.set('mode', 'video');
    if (cctv.id) params.set('cctv', cctv.id);
    return `${window.location.origin}${window.location.pathname}?${params.toString()}`;
}

function buildSearchPointVideoUrl(itemData) {
    const lat = Number(itemData?.lat);
    const lng = Number(itemData?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

    const params = new URLSearchParams();
    params.set('lat', lat.toFixed(6));
    params.set('lng', lng.toFixed(6));
    params.set('name', itemData?.name || '검색 지점');
    params.set('mode', 'video');
    return `${window.location.origin}${window.location.pathname}?${params.toString()}`;
}

function buildWorldTourShareUrl(camOrId, options = {}) {
    const id = typeof camOrId === 'object' ? camOrId?.id : camOrId;
    if (!id) return null;

    const params = new URLSearchParams();
    params.set('mode', 'world');
    params.set('world', id);
    params.set('worldMode', ['map', 'video', 'list'].includes(options.viewMode) ? options.viewMode : 'video');
    const title = typeof camOrId === 'object' ? (camOrId?.title || camOrId?.name) : null;
    if (title) params.set('name', title);
    return `${window.location.origin}${window.location.pathname}?${params.toString()}#world`;
}

function fallbackCopyText(text) {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);

    let copied = false;
    try {
        copied = document.execCommand('copy');
    } catch (error) {
        copied = false;
    }
    textarea.remove();
    return copied;
}

function showShareFeedback(message, tone = 'ok') {
    const previous = document.querySelector('.share-copy-toast');
    if (previous) previous.remove();

    const toast = document.createElement('div');
    toast.className = `share-copy-toast ${tone === 'warn' ? 'is-warn' : ''}`;
    toast.textContent = message;
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('active'));
    window.setTimeout(() => {
        toast.classList.remove('active');
        window.setTimeout(() => toast.remove(), 220);
    }, 2200);
}

async function copyShareUrl(url, options = {}) {
    if (!url) return false;
    const successMessage = options.successMessage || '공유링크가 복사되었습니다.';

    try {
        if (navigator.clipboard?.writeText && window.isSecureContext) {
            await navigator.clipboard.writeText(url);
            showShareFeedback(successMessage);
            return true;
        }

        if (fallbackCopyText(url)) {
            showShareFeedback(successMessage);
            return true;
        }
    } catch (error) {
        console.warn('Clipboard copy failed:', error);
    }

    window.prompt('아래 링크를 복사해 주세요.', url);
    showShareFeedback('브라우저 권한 때문에 직접 복사가 필요합니다.', 'warn');
    return false;
}

function syncWorldTourUrlState(cam, options = {}) {
    const nextUrl = buildWorldTourShareUrl(cam, {
        viewMode: options.viewMode || state.worldTourViewMode || 'video'
    });
    if (nextUrl) {
        window.history.replaceState({}, '', nextUrl);
    }
}

async function copyWorldTourShareLink(cam, options = {}) {
    const shareUrl = buildWorldTourShareUrl(cam, {
        viewMode: options.viewMode || state.worldTourViewMode || 'video'
    });
    return copyShareUrl(shareUrl, {
        successMessage: '공유링크가 복사되었습니다.'
    });
}

async function copyWorldTourShareLinkById(worldCamId, fallbackMeta = {}) {
    if (!worldCamId && !fallbackMeta?.worldCamId) return false;
    const id = worldCamId || fallbackMeta.worldCamId;
    const cams = Array.isArray(state.worldTourCams) ? state.worldTourCams : [];
    const cam = cams.find(item => String(item.id) === String(id));
    if (cam) {
        return copyWorldTourShareLink(cam, { viewMode: 'video' });
    }

    return copyWorldTourShareLink({
        id,
        title: fallbackMeta.name || fallbackMeta.place_name || '전세계 라이브'
    }, { viewMode: 'video' });
}

async function openSearchPointVideoView(itemData) {
    const shareUrl = buildSearchPointVideoUrl(itemData);
    if (!shareUrl) return;

    saveSearchHistory({
        lat: Number(itemData.lat),
        lng: Number(itemData.lng),
        name: itemData.name || '검색 지점',
        address: itemData.address || ''
    });

    await copyShareUrl(shareUrl, {
        successMessage: '공유링크가 복사되었습니다.'
    });
}

// Configure once the worker is deployed. Leave as null to disable dynamic OG.
const CCTV_OG_WORKER_URL = null; // e.g. 'https://cctv-og.pyw31337.workers.dev/og'

function buildOgImageUrl(cctv) {
    if (!CCTV_OG_WORKER_URL || !cctv) return null;
    const params = new URLSearchParams();
    params.set('id', cctv.id);
    const parsed = parseCctvLabel(cctv.name || '');
    const title = [parsed.badges.join(' '), parsed.main, parsed.direction ? `(${parsed.direction})` : ''].filter(Boolean).join(' ');
    params.set('title', title);
    const sourceMeta = getSourceMeta(cctv);
    if (cctv.city) params.set('city', cctv.city);
    else if (sourceMeta?.label) params.set('city', sourceMeta.label);
    if (cctv.snapshotUrl) params.set('snap', cctv.snapshotUrl);
    return `${CCTV_OG_WORKER_URL}?${params.toString()}`;
}

function syncUrlState() {
    const activeCctv = findCctvById(state.activeCctvId);
    // ?mode=... 는 공유 링크 호환용으로 남기고, 탭 상태는 해시(#video/#map/#highway/#world)로도
    // 남겨 새로고침·뒤로가기에서 지금 보던 탭을 그대로 복원한다.
    if (state.mode === 'world' && state.selectedWorldTourId) {
        const worldUrl = buildWorldTourShareUrl(state.selectedWorldTourId, { viewMode: state.worldTourViewMode });
        if (worldUrl) {
            window.history.replaceState({}, '', worldUrl);
            return;
        }
    }
    if (state.mode === 'saved') {
        // 저장 탭 주소는 지금 보던 장소만 남긴다(세계 카메라·노선 값은 버린다).
        const params = new URLSearchParams();
        if (state.center && Number.isFinite(state.center.lat) && Number.isFinite(state.center.lng)) {
            params.set('lat', Number(state.center.lat).toFixed(6));
            params.set('lng', Number(state.center.lng).toFixed(6));
            if (state.keyword) params.set('name', state.keyword);
        }
        params.set('mode', 'saved');
        // Fix 5: 저장 탭에서 단독을 열어도 cctv가 남아야 새로고침
        // 뒤 단독이 복원된다.
        if (state.activeCctvId) params.set('cctv', state.activeCctvId);
        window.history.replaceState({}, '', `${window.location.origin}${window.location.pathname}?${params.toString()}#saved`);
        return;
    }
    if (state.mode === 'highway') {
        const params = new URLSearchParams(window.location.search);
        params.set('mode', 'highway');
        // 고속도로 화면은 4분할 그리드가 아니므로 옛 cams= 를 따라다니게 두지 않는다.
        params.delete('cams');
        if (state.highwayDetailRoute) params.set('route', state.highwayDetailRoute);
        else params.delete('route');
        // Fix 5: 노선 모드에서 단독을 열면 cctv가 URL에 안 남아
        // 새로고침 시 단독이 복원되지 않았다. 이 분기는 기존 URL
        // 파라미터를 그대로 두기만 해서, 열 때 cctv를 새로 붙이지
        // 않았다. 레이어가 열려 있으면 cctv를 남기고, 닫혀 있으면
        // 지운다.
        if (state.activeCctvId) params.set('cctv', state.activeCctvId);
        else params.delete('cctv');
        window.history.replaceState({}, '', `${window.location.origin}${window.location.pathname}?${params.toString()}#highway`);
        return;
    }
    const nextUrl = buildShareUrl(activeCctv);
    window.history.replaceState({}, '', nextUrl);
}

async function shareCurrentView(cctv) {
    const shareUrl = buildShareUrl(cctv);
    // Dynamic OG image (no-op when CCTV_OG_WORKER_URL is null). Share APIs
    // that respect URL preview metadata will surface this richer card.
    const ogImageUrl = buildOgImageUrl(cctv);
    if (ogImageUrl) {
        try {
            document.querySelector('meta[property="og:image"]')?.setAttribute('content', ogImageUrl);
            document.querySelector('meta[name="twitter:image"]')?.setAttribute('content', ogImageUrl);
        } catch (_) { /* meta updates are best-effort */ }
    }

    return copyShareUrl(shareUrl);
}

function openIssueReporter(cctv) {
    if (!cctv) return;

    const health = cctv._health || getCameraHealthMeta(cctv);
    const body = [
        '## 제보 내용',
        '',
        '- 장소: ' + state.keyword,
        '- CCTV 이름: ' + cctv.name,
        '- CCTV ID: ' + cctv.id,
        '- 지역 상태: ' + health.longLabel,
        '- 최근 점검: ' + formatRelativeTime(health.lastUpdated),
        '- 공유 링크: ' + buildShareUrl(cctv),
        '',
        '## 증상',
        '',
        '- [ ] 영상이 재생되지 않음',
        '- [ ] 재생이 매우 느림',
        '- [ ] 다른 영상이 보임',
        '- [ ] CCTV 명칭과 실제 화면이 맞지 않음',
        '- [ ] 지역 상태 안내와 실제 동작이 다름',
        '',
        '## 추가 메모',
        '',
        '여기에 관찰한 내용을 적어주세요.'
    ].join('\n');

    const issueUrl = `https://github.com/pyw31337/cctv/issues/new?title=${encodeURIComponent(`[CCTV] ${cctv.name} 연결 이슈`)}&body=${encodeURIComponent(body)}`;
    window.open(issueUrl, '_blank', 'noopener');
}

// === Selection stability (hysteresis) ===
// Health and quality data refresh every few minutes and each sample is noisy,
// so score-based ranking alone reshuffled the 4-up grid on every visit to the
// same place. Once a place has shown a top-4, keep showing it on later visits
// (30 days, refreshed on each visit) and replace a camera only after it has
// looked broken continuously for 10 minutes. (Restored from e8d3a5f.)
const STICKY_SELECTION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const STICKY_SELECTION_PIN_COUNT = 4;
const STICKY_SELECTION_STORAGE_KEY = 'stickyCamSelections_v3';
const STICKY_SELECTION_MAX_ENTRIES_PER_KIND = 60;
const STICKY_SELECTION_BROKEN_GRACE_MS = 10 * 60 * 1000;
const STICKY_LOCATION_GRID = 3000; // ~35m cells, used when there is no search keyword
const STICKY_KEYWORD_RADIUS_KM = 0.5;

function readStickySelectionStore() {
    try {
        const parsed = JSON.parse(localStorage.getItem(STICKY_SELECTION_STORAGE_KEY) || 'null');
        return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (_) {
        return {};
    }
}

function writeStickySelectionStore(store) {
    try {
        // Trim searched places and map positions separately, so panning around
        // the map cannot evict the cameras remembered for a searched place.
        const entries = Object.entries(store);
        const kept = ['kw:', 'geo:'].flatMap(prefix => entries
            .filter(([key]) => key.startsWith(prefix))
            .sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0))
            .slice(0, STICKY_SELECTION_MAX_ENTRIES_PER_KIND));
        localStorage.setItem(STICKY_SELECTION_STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
    } catch (_) { /* storage may be unavailable (private mode, quota) */ }
}

function getStickyLocationKey(lat, lng, store) {
    const mode = state.sortMode || 'nearest';
    // The searched place name identifies "the same place" better than
    // coordinates, which drift slightly between geocodes of the same name.
    // (Not getCurrentSearchContextKeyword: it also folds in the search box
    // text, so clearing the box would change the key.)
    const keyword = String(state.keyword || '').replace(/\s+/g, '').toLowerCase();
    if (keyword) {
        const key = `kw:${keyword}:${mode}`;
        const entry = store[key];
        // ...but only near where it was searched: dragging the map away while
        // the old keyword is still set must not overwrite that place's picks.
        if (!entry || !Number.isFinite(Number(entry.lat)) || !Number.isFinite(Number(entry.lng))
            || getDistance(lat, lng, entry.lat, entry.lng) <= STICKY_KEYWORD_RADIUS_KM) {
            return key;
        }
    }
    const latCell = Math.round(Number(lat) * STICKY_LOCATION_GRID);
    const lngCell = Math.round(Number(lng) * STICKY_LOCATION_GRID);
    return `geo:${latCell}:${lngCell}:${mode}`;
}

function applySelectionHysteresis(ordered, lat, lng) {
    const store = readStickySelectionStore();
    const locationKey = getStickyLocationKey(lat, lng, store);
    const stored = store[locationKey];
    const entry = stored && (Date.now() - Number(stored.ts || 0) <= STICKY_SELECTION_TTL_MS) ? stored : null;
    const brokenSince = { ...(entry?.brokenSince || {}) };

    let result = ordered;
    if (Array.isArray(entry?.ids) && entry.ids.length > 0) {
        const byId = new Map(ordered.map(cctv => [cctv.id, cctv]));
        const pinned = [];
        const now = Date.now();
        for (const id of entry.ids) {
            const cctv = byId.get(id);
            if (!cctv) continue; // no longer in today's candidate pool
            if (shouldIsolateProblemCamera(cctv)) {
                brokenSince[id] = brokenSince[id] || now;
                // One noisy health sample doesn't evict a settled pick.
                if (now - brokenSince[id] >= STICKY_SELECTION_BROKEN_GRACE_MS) continue;
            } else {
                delete brokenSince[id];
            }
            pinned.push(cctv);
            if (pinned.length >= STICKY_SELECTION_PIN_COUNT) break;
        }
        if (pinned.length > 0) {
            const pinnedIds = new Set(pinned.map(cctv => cctv.id));
            result = [...pinned, ...ordered.filter(cctv => !pinnedIds.has(cctv.id))];
        }
    }
    return { ordered: result, store, locationKey, entry, brokenSince };
}

// Remember what was actually shown (after de-duplication), not the raw ranking.
function rememberSelection(selection, shown, lat, lng) {
    const topIds = shown.slice(0, STICKY_SELECTION_PIN_COUNT).map(cctv => cctv.id).filter(Boolean);
    if (topIds.length === 0) return;
    const topIdSet = new Set(topIds);
    const brokenSince = Object.fromEntries(
        Object.entries(selection.brokenSince).filter(([id]) => topIdSet.has(id))
    );
    // Keep the first anchor so small pans cannot walk a searched place away.
    const anchor = selection.entry && Number.isFinite(Number(selection.entry.lat)) ? selection.entry : { lat, lng };
    selection.store[selection.locationKey] = {
        ids: topIds,
        ts: Date.now(),
        brokenSince,
        lat: Number(anchor.lat),
        lng: Number(anchor.lng)
    };
    writeStickySelectionStore(selection.store);
}

// === CCTV Logic ===
function updateNearestCctvs() {
    const { lat, lng } = state.center;
    const candidates = getNearbyCandidates(lat, lng, GEO_CANDIDATE_TARGET);

    const ranked = candidates
        .map(cctv => decorateNearestCandidate(cctv, lat, lng))
        .sort((a, b) => a._priorityScore - b._priorityScore || a.distance - b.distance);

    const available = ranked.filter(cctv => !isKnownUnavailableCamera(cctv));
    const selectable = available.filter(cctv => CctvVisibilityEngine.isVisibleOnMap(cctv));
    const preferred = selectable.filter(cctv => !shouldIsolateProblemCamera(cctv) && CctvPlayabilityEngine.isPlayableCandidate(cctv));
    const isolated = selectable.filter(cctv => shouldIsolateProblemCamera(cctv) || !CctvPlayabilityEngine.isPlayableCandidate(cctv));
    const ordered = state.sortMode === 'stability'
        ? buildStabilityModeOrdering(selectable, lat, lng)
        : preferred.concat(isolated);

    const canaryAware = applyCoreCanarySuccessPriority(ordered, lat, lng);
    const localAware = applyLocalPlacePriority(canaryAware, lat, lng);
    const selection = applySelectionHysteresis(localAware, lat, lng);

    const sceneAware = dedupeSceneCandidates(selection.ordered, GEO_CANDIDATE_TARGET);
    state.nearestCctvs = dedupePlaybackCandidates(sceneAware, NEAREST_RESULT_LIMIT);

    // Fix 3: ?cams= 복원은 이 함수가 새로 계산할 때마다 날아갔다 (지연 로드·
    // 지도 이동·정렬 변경이 모두 이 함수를 거친다). 기록된 복원 목록이
    // 있으면 앞에 다시 붙인다. 사용자가 장소를 바꾸면 기록이 지워져 있어
    // (clearRestoredGridCctvs) 새 선택이 그대로 반영된다.
    reapplyRestoredGridCctvs();

    // Apply user-pinned slots for this location if present
    const locationKey = getPinnedLocationKey(lat, lng, state.keyword);
    const allPins = getAllPinnedSlots()[locationKey];
    if (allPins) {
        Object.entries(allPins).forEach(([slotStr, pinnedId]) => {
            const slotIdx = Number(slotStr);
            if (Number.isInteger(slotIdx) && slotIdx >= 0 && slotIdx < NEAREST_RESULT_LIMIT) {
                const pinnedCam = findCctvById(pinnedId);
                if (pinnedCam) {
                    const existingIdx = state.nearestCctvs.findIndex(c => c && c.id === pinnedId);
                    if (existingIdx !== -1 && existingIdx !== slotIdx) {
                        state.nearestCctvs[existingIdx] = state.nearestCctvs[slotIdx];
                    }
                    state.nearestCctvs[slotIdx] = decorateNearestCandidate(pinnedCam, lat, lng);
                }
            }
        });
    }

    rememberSelection(selection, state.nearestCctvs, lat, lng);
}

function getCurrentSearchContextKeyword() {
    // Fix 5: URL name 파라미터는 selectPlace가 syncUrlState를 부르기
    // 전까지 이전 장소 이름이다. 랭킹 도중 읽으면 이전 검색의 지역
    // 승격(마석 크라운모텔 등)이 새 검색에 그대로 먹는다. 현재
    // 검색어(state.keyword/입력값)가 있으면 URL 값은 쓰지 않고,
    // 둘 다 비어 있을 때(부트 직후)만 URL 값을 쓴다.
    const searchInput = $('#search-input');
    const inputValue = searchInput?.value || '';
    if (state.keyword || inputValue) {
        return [state.keyword, inputValue]
            .filter(Boolean)
            .join(' ')
            .replace(/\s+/g, '')
            .toLowerCase();
    }
    try {
        return (new URLSearchParams(window.location.search).get('name') || '')
            .replace(/\s+/g, '')
            .toLowerCase();
    } catch (_) {
        return '';
    }
}

function getActiveCoreCanaryRegion(lat = state.center?.lat, lng = state.center?.lng) {
    if (!state.canaryRegions || state.canaryStatusStale) return null;

    const keyword = getCurrentSearchContextKeyword();
    const checks = [
        { key: 'jindo', terms: ['진도'], lat: 34.456845, lng: 126.242558, radius: 35 },
        { key: 'jeju', terms: ['제주', '서귀포', '올레'], lat: 33.3617, lng: 126.5292, radius: 55 },
        { key: 'daejeon', terms: ['대전', '갑천', '엑스포', '한밭'], lat: 36.3504, lng: 127.3845, radius: 35 },
        { key: 'guri', terms: ['구리', '수택', '제이헤어', '왕숙', '돌다리'], lat: 37.5943, lng: 127.1296, radius: 12 },
        { key: 'namyangju', terms: ['남양주', '화도', '마석', '크라운모텔', '평내', '호평'], lat: 37.6574, lng: 127.2650, radius: 28 },
        { key: 'dokdo', terms: ['독도', '울릉'], lat: 37.23936, lng: 131.8686, radius: 120 }
    ];

    return checks.find(item => {
        if (!state.canaryRegions[item.key]) return false;
        if (item.terms.some(term => keyword.includes(term))) return true;
        if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return false;
        return getDistance(Number(lat), Number(lng), item.lat, item.lng) <= item.radius;
    }) || null;
}

function getCanarySuccessfulCamerasForRegion(regionKey, lat = state.center?.lat, lng = state.center?.lng) {
    const region = regionKey ? state.canaryRegions?.[regionKey] : null;
    if (!region) return [];

    const passedIds = Array.isArray(region.passed_ids) ? region.passed_ids : [];
    return passedIds
        .map(id => findCctvById(id))
        .filter(Boolean)
        .filter(cctv => !isUnsupportedBrowserStream(cctv) && !isKnownUnavailableCamera(cctv) && !shouldIsolateProblemCamera(cctv))
        .map(cctv => decorateNearestCandidate(cctv, lat, lng))
        .filter(cctv => Number.isFinite(cctv.distance) && cctv.distance <= 3.0)
        .sort((a, b) => {
            const aCanary = getCanaryCameraRecord(a);
            const bCanary = getCanaryCameraRecord(b);
            const aMs = Number(aCanary?.elapsed_ms || 999999);
            const bMs = Number(bCanary?.elapsed_ms || 999999);
            return (a.distance - b.distance) || (aMs - bMs) || String(a.id).localeCompare(String(b.id));
        });
}

function applyCoreCanarySuccessPriority(ordered, lat, lng) {
    const region = getActiveCoreCanaryRegion(lat, lng);
    if (!region) return ordered;

    const successes = getCanarySuccessfulCamerasForRegion(region.key, lat, lng);
    if (!successes.length) return ordered;

    // For canary regions, the user's intent is usually "show me something that
    // definitely plays nearby". We therefore seed the first slots with recent
    // canary successes, while keeping every catalog item available later.
    const protectedSlots = state.sortMode === 'stability' ? 4 : 2;
    const promoted = [];
    const reserved = new Set();
    for (const cctv of successes) {
        if (promoted.length >= protectedSlots) break;
        if (hasReservedCctvKey(cctv, reserved)) continue;
        if (Number.isFinite(cctv.distance) && cctv.distance > 3.0) continue;
        promoted.push(cctv);
        addCctvReservationKeys(reserved, cctv);
    }

    if (!promoted.length) return ordered;
    const promotedIds = new Set(promoted.map(cctv => cctv.id));
    const promotedSceneKeys = new Set(promoted.map(getCctvSceneKey).filter(Boolean));
    const rest = (ordered || []).filter(cctv => {
        if (!cctv || promotedIds.has(cctv.id)) return false;
        const sceneKey = getCctvSceneKey(cctv);
        return !(sceneKey && promotedSceneKeys.has(sceneKey));
    });
    return promoted.concat(rest);
}

function normalizeCctvSceneName(name) {
    return String(name || '')
        .replace(/\[[^\]]+\]/g, '')
        // Numeric suffixes like "(1)" / "(2)" often represent different
        // directions of the same intersection, so keep them for de-duping.
        .replace(/\((\d+)\)/g, '방향$1')
        .replace(/\([^)]*\)/g, '')
        .replace(/[@#]/g, '')
        .replace(/\s+/g, '')
        .replace(/(교차로|사거리|삼거리|네거리)$/g, '')
        .replace(/([가-힣]{2,})R$/i, '$1')
        .toLowerCase();
}

const cctvSceneKeyCache = new WeakMap();

// Fix 2: 같은 물리 카메라를 소스별로 묶는 스트림 번호. UTIC Z3 행은 `id`
// 쿼리 앞부분(271 in `id=271/<token>`), GITS 행은 경로 첫 부분
// (`gitsview.gg.go.kr/271/...`)이 같은 번호를 쓴다 — 시흥영업소가 두
// 쪽 모두 271이다. `cctvip`은 이 번호가 아니다: 지역 서버 코드라 대전
// E07xxx 행 전체가 118/119를 공유하므로 단독 식별자로 쓰면 안 된다.
function getCctvStreamNumber(cctv) {
    const url = String(cctv?.directUrl || cctv?.url || '').trim();
    if (!url) return '';
    try {
        const parsed = new URL(url, window.location.href);
        const host = (parsed.hostname || '').toLowerCase();
        if (/openDataCctvStream\.jsp/i.test(parsed.pathname)) {
            if ((parsed.searchParams.get('kind') || '') === 'Z3') {
                const head = (parsed.searchParams.get('id') || '').split('/')[0];
                if (/^\d+$/.test(head)) return `num:${head}`;
            }
            return '';
        }
        if (host.includes('gitsview.gg.go.kr')) {
            const seg = parsed.pathname.split('/').filter(Boolean)[0] || '';
            if (/^\d+$/.test(seg)) return `num:${seg}`;
        }
        const media = parsed.pathname.match(/\/media\/(L\d+)/i)?.[1];
        if (media) return `media:${media.toUpperCase()}`;
        return '';
    } catch (_) {
        return '';
    }
}

// Fix 3: 이름이 다른 소스 간 같은 피드 — [서해안선]발안(UTIC Z3 id 105)과
// 발안IC(GITS 경로 105)는 같은 "서해안선 발안 299" 화면인데 이름이 달라
// 2차 수정의 같은 이름·150m 병합을 피했다. 천안IC/[경부선]천안(117)도
// 같다. 스트림 번호만으로는 지역마다 재사용돼서 단독 식별자가 안 되고
// (파주가월 5590이 ~100km 떨어져 두 곳에 존재), 이름 토큰만으로는 우연
// 일치가 있어, 세 신호를 함께 요구한다: 같은 스트림 번호 + 같은 거친 셀
// (약 2km) 또는 2km 이내 + 정규화 이름에 2자 이상 공통 부분 문자열
// (장소 토큰). 2026-12-11 카탈로그 측정: (번호, 셀) 그룹 1,647개 중
// 이름이 다른 그룹 40개가 모두 토큰을 공유했고 (33개 500m 이내, 7개
// 최대 1,693m), 셀 경계를 넘는 쌍 9개도 거리 조건으로 잡힌다. 토큰이
// 없는 같은 번호 쌍은 2km 이내에 0개라, 토큰 조건이 오탐을 막는 실질적인
// 가드다. 번호는 URL 샤드에서 뒤늦게 오므로 URL이 없는 행은 이 병합이
// 안 된다 — 렌더 시점 claimDistinctGridSlot이 URL을 받은 뒤 다시 잡는다.
function cctvNamesSharePlaceToken(a, b) {
    const na = normalizeCctvSceneName(a?.name || '');
    const nb = normalizeCctvSceneName(b?.name || '');
    if (na.length < 2 || nb.length < 2) return false;
    // 1자 토큰(교·로 등)은 너무 흔해 오탐을 부른다. 2자 이상 공통 부분
    // 문자열만 장소 토큰으로 본다.
    for (let i = 0; i < na.length; i += 1) {
        for (let j = 0; j < nb.length; j += 1) {
            let k = 0;
            while (i + k < na.length && j + k < nb.length && na[i + k] === nb[j + k]) k += 1;
            if (k >= 2) return true;
        }
    }
    return false;
}

function cctvSharesStreamWith(a, b) {
    if (!a || !b || a.id === b.id) return false;
    if (((a.id === 'L180076' && b.id === 'GITS_6692') || (a.id === 'GITS_6692' && b.id === 'L180076'))
        && String(a.name || '').replace(/\s+/g, '') === '마석윗3'
        && String(b.name || '').replace(/\s+/g, '') === '마석윗3') return true;
    const numA = getCctvStreamNumber(a);
    if (!numA || numA !== getCctvStreamNumber(b)) return false;
    const latA = Number(a.lat);
    const lngA = Number(a.lng);
    const latB = Number(b.lat);
    const lngB = Number(b.lng);
    if (![latA, lngA, latB, lngB].every(Number.isFinite)) return false;
    // 2차 수정의 scene-num 키와 같은 거친 셀(약 2km). 셀 경계에 걸친 같은
    // 피드(예: 동의정부IC북측/동의정부IC, 1,564m)도 잡히게 2km 거리 조건을
    // 함께 둔다.
    const sameCell = Math.round(latA * 50) === Math.round(latB * 50)
        && Math.round(lngA * 50) === Math.round(lngB * 50);
    if (!sameCell && getDistance(latA, lngA, latB, lngB) > 2) return false;
    return cctvNamesSharePlaceToken(a, b);
}

function findStreamTwinInSelected(cctv, selected) {
    for (const item of selected || []) {
        if (cctvSharesStreamWith(cctv, item)) return item;
    }
    return null;
}

function getCctvSceneKey(cctv) {
    if (!cctv) return '';
    // GITS 6692와 UTIC L180076은 좌표 기록이 달라도 같은 L180009 영상이다.
    if ((cctv.id === 'L180076' || cctv.id === 'GITS_6692')
        && String(cctv.name || '').replace(/\s+/g, '') === '마석윗3') {
        return 'scene-alias:maseok-upper3:L180009';
    }
    if (typeof cctv === 'object') {
        const cached = cctvSceneKeyCache.get(cctv);
        if (cached !== undefined) return cached;
    }
    const url = String(cctv.directUrl || cctv.url || '').trim();
    const originalId = String(cctv.original_id || '').trim();
    const source = String(cctv.source || '').trim();
    const lat = Number(cctv.lat);
    const lng = Number(cctv.lng);
    const normalizedName = normalizeCctvSceneName(cctv.name);
    const streamNumber = getCctvStreamNumber(cctv);

    let key = '';
    if (normalizedName.length >= 2 && streamNumber && Number.isFinite(lat) && Number.isFinite(lng)) {
        // Fix 2: 한 물리 카메라가 UTIC(Z3)와 GITS에 같은 스트림 번호로
        // 올라와 있다. 번호만으로는 지역마다 재사용돼서(파주가월 5590이
        // ~100km 떨어져 두 곳에 존재) 같은 카메라로 볼 수 없으므로, 이름과
        // 약 2km coarse 셀을 함께 묶는다. 2026-12-11 카탈로그 측정:
        // (이름, 번호) 그룹 1,762개/3,943대, Z3 id-prefix 공유 1,601개
        // 중 1,595개가 하나의 정규화 이름을 공유한다.
        const latCell = Math.round(lat * 50);
        const lngCell = Math.round(lng * 50);
        key = `scene-num:${normalizedName}:${streamNumber}:${latCell}:${lngCell}`;
    } else if (normalizedName.length >= 2 && Number.isFinite(lat) && Number.isFinite(lng)) {
        // 0.00025 degrees is roughly 20-28m in Korea. This catches duplicated
        // scene feeds such as "[SPATIC] 온수" and "온수R" without merging nearby
        // but visually different intersections too aggressively.
        const latCell = Math.round(lat * 4000);
        const lngCell = Math.round(lng * 4000);
        key = `scene:${normalizedName}:${latCell}:${lngCell}`;
    } else if (url && /\.(m3u8|mp4)(?:[?#]|$)/i.test(url)) {
        key = `url:${url}`;
    } else if (source && originalId && !['SPATIC', 'GITS'].includes(source)) {
        key = `origin:${source}:${originalId}`;
    } else if (Number.isFinite(lat) && Number.isFinite(lng)) {
        key = `point:${Math.round(lat * 8000)}:${Math.round(lng * 8000)}`;
    } else {
        key = cctv.id ? `id:${cctv.id}` : '';
    }
    // Fix 2: 스트림 번호는 URL 샤드로 뒤늦게 도착한다. URL이 아직 없는
    // 객체의 키를 캐시하면 번호 분기가 영원히 적용되지 않으므로, URL이
    // 있거나 주소 없음(_noUrl)이 확정된 경우에만 캐시한다.
    const urlSettled = Boolean(url) || Boolean(cctv._noUrl);
    if (typeof cctv === 'object' && urlSettled) cctvSceneKeyCache.set(cctv, key);
    return key;
}

function getCctvPlaybackKey(cctv) {
    if (!cctv || !isDirectVideoPlaybackCandidate(cctv) || isFrameOnlyPlaybackCandidate(cctv)) return '';
    try {
        const parsed = new URL(String(cctv.directUrl || cctv.url || ''), window.location.href);
        const media = parsed.pathname.match(/\/media\/(L\d+)/i)?.[1];
        if (media) return `stream:${(parsed.hostname || '').toLowerCase()}:${media.toUpperCase()}`;
        const cctvId = parsed.searchParams.get('cctvid');
        if (cctvId) return `camera:${(parsed.hostname || '').toLowerCase()}:${cctvId.toUpperCase()}`;
        const id = parsed.searchParams.get('id');
        if (id && /^L\d+$/i.test(id)) return `stream:${(parsed.hostname || '').toLowerCase()}:${id.toUpperCase()}`;
        return parsed.protocol && parsed.hostname ? `url:${parsed.protocol}//${parsed.hostname}${parsed.pathname}` : '';
    } catch (_) { return ''; }
}

function dedupePlaybackCandidates(candidates, limit = NEAREST_RESULT_LIMIT) {
    const selected = [];
    const seen = new Set();
    for (const candidate of candidates || []) {
        const key = getCctvPlaybackKey(candidate);
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        selected.push(candidate);
        if (selected.length >= limit) break;
    }
    return selected;
}

// Fix 2: 같은 이름의 카메라가 ~150m 안에 있으면 같은 물리 장면으로 본다.
// 소스별 좌표가 최대 ~110m까지 벌어져 있어(시흥영업소 UTIC/GITS 3행)
// 25m 지오 셀만으로는 같은 장면으로 묶이지 않았다. 2026-12-11 카탈로그
// 측정: 같은 이름·150m 이내 그룹 2,598개/5,723대. 방향 변형(온수/온수R)
// 은 기존 정규화가 이미 한 장면으로 취급하므로 같은 장면 의미론을 따른다.
function findNearSelectedSceneKey(cctv, selected) {
    const name = normalizeCctvSceneName(cctv?.name);
    if (name.length < 2) return '';
    const lat = Number(cctv?.lat);
    const lng = Number(cctv?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '';
    for (const item of selected) {
        if (normalizeCctvSceneName(item?.name) !== name) continue;
        const ilat = Number(item?.lat);
        const ilng = Number(item?.lng);
        if (!Number.isFinite(ilat) || !Number.isFinite(ilng)) continue;
        if (getDistance(lat, lng, ilat, ilng) <= SAME_SCENE_PROXIMITY_KM) return getCctvSceneKey(item);
    }
    return '';
}

function dedupeSceneCandidates(candidates, limit = NEAREST_RESULT_LIMIT) {
    const selected = [];
    const sceneKeys = new Set();
    const idKeys = new Set();
    const variantsByScene = new Map();

    // A single physical camera is often published by both UTIC and a local
    // provider. Keep one visible slot for that scene, but retain every source
    // as a playback fallback instead of throwing the duplicate away.
    const mergeVariants = (variants) => {
        if (!variants || variants.length === 0) return null;
        const rank = (item) => {
            const health = item?._health || getCameraHealthMeta(item);
            const status = health?.status || '';
            const confidence = {
                PLAYING: 0,
                CANARY_OK: 0,
                QUALITY_OK: 0,
                OK: 1,
                UNKNOWN: 2,
                DATASET_REVIEW: 3,
                DEGRADED: 5,
                DOWN: 8,
                PLAYBACK_ERROR: 20,
                CAMERA_INVESTIGATE: 20,
                PROBE_FAILING: 20,
                CAMERA_CRITICAL: 30,
                UNSUPPORTED: 40
            }[status] ?? 2;
            const quality = Number(item?._streamQuality ?? getStreamQualityScore(item)) || 0;
            const direct = isDirectVideoPlaybackCandidate(item) ? 1 : 0;
            const sourcePreference = item?.source === 'GITS' ? 0.08 : 0;
            return (confidence * 100) - (quality * 10) - (direct * 4) - sourcePreference;
        };

        const primary = variants.slice().sort((a, b) => rank(a) - rank(b))[0];
        const knownUrls = new Set([
            primary.directUrl || primary.url,
            ...(Array.isArray(primary.backup_urls) ? primary.backup_urls.map(item => normalizeBackupEntry(item, primary)?.url) : [])
        ].filter(Boolean));
        const backups = Array.isArray(primary.backup_urls)
            ? primary.backup_urls.map(item => normalizeBackupEntry(item, primary)).filter(Boolean)
            : [];

        variants.forEach(variant => {
            if (!variant || variant.id === primary.id) return;
            const url = variant.directUrl || variant.url;
            if (!url || knownUrls.has(url)) return;
            knownUrls.add(url);
            backups.push({
                id: variant.id,
                source: variant.source || primary.source || '',
                url,
                name: variant.name || primary.name,
                original_id: variant.original_id,
                lat: variant.lat,
                lng: variant.lng
            });
        });

        return backups.length > 0 ? { ...primary, backup_urls: backups } : primary;
    };

    for (const cctv of candidates || []) {
        if (!cctv || !cctv.id || idKeys.has(cctv.id)) continue;
        let sceneKey = getCctvSceneKey(cctv);
        // Fix 2: 지오 셀은 달라도 같은 이름·150m 이내면 같은 장면의
        // 변형으로 합친다. 변형은 버려지지 않고 mergeVariants가
        // backup_urls로 모아 두어 재생 폴백으로 쓴다.
        if (sceneKey) {
            const nearKey = findNearSelectedSceneKey(cctv, selected);
            if (nearKey && nearKey !== sceneKey) {
                sceneKey = nearKey;
            } else {
                // Fix 3: 이름이 달라도 스트림 번호·셀·이름 토큰이 일치하면 같은
                // 피드의 변형으로 합친다 (발안/발안IC, 천안/천안IC). 변형은
                // 버려지지 않고 mergeVariants가 backup_urls로 모아 재생
                // 폴백으로 쓴다.
                const twin = findStreamTwinInSelected(cctv, selected);
                if (twin) {
                    const twinKey = getCctvSceneKey(twin);
                    if (twinKey && twinKey !== sceneKey) sceneKey = twinKey;
                }
            }
        }
        if (sceneKey) {
            const variants = variantsByScene.get(sceneKey) || [];
            variants.push(cctv);
            variantsByScene.set(sceneKey, variants);
            if (sceneKeys.has(sceneKey)) continue;
            sceneKeys.add(sceneKey);
        }
        selected.push(sceneKey ? mergeVariants(variantsByScene.get(sceneKey)) : cctv);
        idKeys.add(cctv.id);
        if (selected.length >= limit) break;
    }

    // The ranked list can contain a lower-ranked source variant after the
    // representative was inserted. Refresh representatives with all variants
    // collected before returning the list.
    return selected.map(item => {
        const sceneKey = getCctvSceneKey(item);
        return sceneKey && variantsByScene.has(sceneKey)
            ? mergeVariants(variantsByScene.get(sceneKey))
            : item;
    });
}

function applyLocalPlacePriority(ordered, lat, lng) {
    // 1. Jei Hair (Guri Sutaek-dong) pinpoint core 4 cameras
    if (isJeiHairSearchContext(lat, lng)) {
        // Prioritize true nearest and verified active GITS cameras around Sutaek-dong (Guri)
        const jeiHairPriorityIds = ['GITS_6739', 'GITS_9510', 'GITS_6740', 'GITS_9535', 'GITS_9608', 'GITS_7356', 'GITS_6741', 'KBS_9974'];
        const byId = new Map((ordered || []).map(cctv => [cctv.id, cctv]));
        const promoted = [];
        const seenNames = new Set();
        
        for (const id of jeiHairPriorityIds) {
            const cctv = byId.get(id) || findCctvById(id);
            if (cctv && !seenNames.has(cctv.name)) {
                promoted.push(byId.get(cctv.id) || decorateNearestCandidate(cctv, lat, lng));
                seenNames.add(cctv.name);
            }
            if (promoted.length >= 4) break;
        }

        if (promoted.length > 0) {
            const promotedIds = new Set(promoted.map(cctv => cctv.id));
            const rest = (ordered || []).filter(cctv => !promotedIds.has(cctv.id));
            return promoted.concat(rest);
        }
    }

    // 2. Crown Motel (Namyangju Hwado-eup Maseok) pinpoint core 4 cameras
    if (isCrownMotelSearchContext(lat, lng)) {
        // These four locked direct streams are probe-verified. Do not seed the
        // grid with retired GITS IDs that can only create a needless failover.
        const priorityIds = ['L180076', 'L180075', 'L180196', 'L180195', 'L180074', 'GITS_95550', 'KBS_9974'];
        const byId = new Map((ordered || []).map(cctv => [cctv.id, cctv]));
        const promoted = [];
        const seenNames = new Set();

        for (const id of priorityIds) {
            const cctv = byId.get(id) || findCctvById(id);
            if (cctv && !seenNames.has(cctv.name)) {
                promoted.push(byId.get(cctv.id) || decorateNearestCandidate(cctv, lat, lng));
                seenNames.add(cctv.name);
            }
            if (promoted.length >= 4) break;
        }

        if (promoted.length > 0) {
            const promotedIds = new Set(promoted.map(cctv => cctv.id));
            const rest = (ordered || []).filter(cctv => !promotedIds.has(cctv.id));
            return promoted.concat(rest);
        }
    }

    return ordered;
}

function isJeiHairSearchContext(lat, lng) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
    // 좌표가 실제로 그 장소 근처일 때만 승격한다. 검색어(키워드)만 남은 채 지도를
    // 다른 지역으로 옮기면 옛 지역 카메라 4대가 현재 주변 목록 맨 앞에 끼어들어
    // 빨간 마커 클릭·이전/다음이 엉뚱한 지역으로 갔다.
    const nearJeiHair = getDistance(lat, lng, 37.5980, 127.1432) <= 3.5
        || getDistance(lat, lng, 37.5943, 127.1296) <= 3.5;
    if (nearJeiHair) return true;
    const keyword = getCurrentSearchContextKeyword();
    const jeiKeyword = keyword.includes('제이헤어') || keyword.includes('수택동') || keyword.includes('수택');
    return jeiKeyword && (getDistance(lat, lng, 37.5980, 127.1432) <= 5
        || getDistance(lat, lng, 37.5943, 127.1296) <= 5);
}

function isCrownMotelSearchContext(lat, lng) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
    // 마찬가지로 '크라운모텔' 검색어가 URL·상태에 남아 있어도 지도 중심이
    // 마석·화도 일대가 아니면 승격하지 않는다 (예: 크라운모텔 → 하남으로 이동).
    const nearCrownMotel = getDistance(lat, lng, 37.6509, 127.3111) <= 2.5;
    if (nearCrownMotel) return true;
    const keyword = getCurrentSearchContextKeyword();
    const crownKeyword = keyword.includes('크라운모텔') || keyword.includes('화도읍') || keyword.includes('마석') || keyword.includes('화도');
    return crownKeyword && getDistance(lat, lng, 37.6509, 127.3111) <= 5;
}

// (Mobile 1+3 layout removed by user request — keep simple 2×2 / 1×4 grid.)
// Fix 2: 그리드 마지막 방어선 — 선택 시점 중복 제거가 놓친 쌍(좌표가
// 150m 넘게 벌어졌지만 URL의 스트림 번호가 같은 경우 등)이 같은 피드를
// 두 슬롯에 올리지 않게 한다. 슬롯 콜백이 URL을 받은 뒤에 호출하므로
// 스트림 번호 분기가 살아 있는 장면 키로 판정한다. 같은 피드가 없으면
// 다음 서로 다른 카메라로 건너뛴다.
function claimDistinctGridSlot(cctv, slotIndex, renderToken) {
    const claimed = state.videoGridClaimedScenes;
    if (!cctv || !claimed || claimed.renderToken !== renderToken) return null;
    const key = getCctvSceneKey(cctv);
    if (!key) return null;
    if (claimed.bySlot.get(slotIndex) === key) return null;
    // Fix 3: 장면 키만으로는 이름이 다른 같은 피드(발안/발안IC)를 못 잡는다.
    // 이미 차지한 슬롯의 카메라와 스트림 쌍둥이인지도 함께 본다.
    const claimedCctvs = claimed.cctvs || (claimed.cctvs = []);
    const hasStreamTwin = claimedCctvs.some(item => cctvSharesStreamWith(cctv, item));
    if (!claimed.keys.has(key) && !hasStreamTwin && !claimed.ids.has(cctv.id)) {
        claimed.keys.add(key);
        claimed.ids.add(cctv.id);
        claimed.bySlot.set(slotIndex, key);
        claimedCctvs.push(cctv);
        return null;
    }
    for (let i = 0; i < state.nearestCctvs.length; i++) {
        const spare = state.nearestCctvs[i];
        if (!spare || !spare.id || claimed.ids.has(spare.id)) continue;
        const spareKey = getCctvSceneKey(spare);
        if (spareKey && claimed.keys.has(spareKey)) continue;
        if (claimedCctvs.some(item => cctvSharesStreamWith(spare, item))) continue;
        if (spareKey) claimed.keys.add(spareKey);
        claimed.ids.add(spare.id);
        claimed.bySlot.set(slotIndex, spareKey || `id:${spare.id}`);
        claimedCctvs.push(spare);
        return { cctv: spare, sourceIndex: i };
    }
    return null;
}

function renderVideoGrid() {
    if (isWorldTourModeActiveOrPending()) {
        cleanupDomesticVideoGrid();
        return;
    }

    const grid = $('#video-grid');
    const strayStrip = grid.querySelector(':scope > .video-thumb-strip');
    if (strayStrip) {
        Array.from(strayStrip.children).forEach(child => grid.appendChild(child));
        strayStrip.remove();
        grid.classList.remove('video-grid-mobile-1plus3');
    }
    const panels = grid.querySelectorAll('.video-panel');
    const visiblePanelCount = panels.length;
    const renderToken = (state.videoGridRenderToken || 0) + 1;
    state.videoGridRenderToken = renderToken;
    // Fix 2: 이번 렌더의 슬롯별 장면 소유권 (위 claimDistinctGridSlot 참조).
    // Fix 3: cctvs는 스트림 쌍둥이 판정용으로 차지한 카메라 자체를 둔다.
    state.videoGridClaimedScenes = { renderToken, keys: new Set(), ids: new Set(), bySlot: new Map(), cctvs: [] };
    // Fix 5: 폴백 후보는 URL이 있는 카메라만 될 수 있다. 렌더 시작 때
    // 보이는 그리드 앞 16대의 URL 샤드를 미리 받아 두면, 근처 카메라가
    // 사전 검증 폴백 후보에 들어간다. (기존에는 오래 전에 재생한 먼
    // 카메라만 URL을 갖고 있어 먼 폴백이 뽑혔다.) fire-and-forget:
    // 슬롯 타이머가 각자 primary URL을 기다린다. 샤드는 캐시된다.
    try {
        const warm = state.nearestCctvs.slice(0, 16).filter(c => c && !cctvHasUrl(c));
        if (warm.length > 0) {
            Promise.resolve(ensureUrlsFor(warm)).catch(() => {});
        }
    } catch (_) {}

    panels.forEach((panel, index) => {
        const cctv = state.nearestCctvs[index];

        // Ensure Wrapper exists
        let wrapper = panel.querySelector('.video-content-wrapper');
        if (!wrapper) {
            wrapper = document.createElement('div');
            wrapper.className = 'video-content-wrapper';
            // Move existing placeholder or video into wrapper if naive structure
            const existingContent = panel.querySelector('.video-placeholder, iframe, video');
            if (existingContent) wrapper.appendChild(existingContent);
            panel.appendChild(wrapper);
            // Ensure controls are still on top (they are absolute)
        }

        // Clear wrapper content
        if (panel._loadingTimer) {
            clearTimeout(panel._loadingTimer);
            panel._loadingTimer = null;
        }
        cleanupVideo(wrapper);
        panel.classList.remove('panel-suspended');
        resetPanelRetryState(panel);

        if (cctv) {
            // P0-2: record what this slot is about to show BEFORE any async
            // work, so late URL callbacks for the previous camera can be
            // recognised as stale (see refreshCameraPlayer).
            panel.dataset.expectedCctvId = cctv.id;
            panel.dataset.renderToken = String(renderToken);
            // Fix 4: 이 슬롯이 보여줄 카메라를 청구한다. URL 대기·사전
            // 검증이 끝나기 전에 다른 슬롯이 같은 피드를 폴백으로
            // 고르지 못하게 한다.
            claimPanelCctv(panel, cctv);
            const delay = index * 120; // Start all four feeds quickly without a request burst.
            // Warm the verified fallback while the primary feed is loading.
            prepareManualRetryFallback(panel, cctv);
            panel._loadingTimer = setTimeout(async () => {
                panel._loadingTimer = null;
                // The boot index ships without stream URLs; pull this camera's
                // 0.08° URL shard (1-7KB) before building the player.
                if (!cctvHasUrl(cctv)) {
                    await withTimeout(ensureUrlsFor([cctv]), 2500);
                }
                if (state.videoGridRenderToken !== renderToken) return;
                // Show "connecting" at once so the slot is not blank while the
                // primary probe below runs.
                const loadingCopy = getStreamLoadingCopy(cctv);
                const loadingIndicator = showStreamLoadingIndicator(wrapper, loadingCopy.title, loadingCopy.detail);
                // P1-1: pre-verify the primary camera before drawing it. A
                // failed primary is swapped for a verified nearby fallback
                // from the start instead of showing a black panel for 12s.
                // Resolver-only cameras (no probeable URL) skip straight to
                // the player; the watchdog + failover still cover them.
                // At most 4 probes run at once (one per slot).
                let slotCctv = cctv;
                let sourceIndex = index;
                // Fix 2: 최대 두 번 돈다. 첫 번째는 선택된 카메라, 두 번째는
                // 렌더 시점 중복 제거가 같은 피드의 다른 행을 골랐을 때만
                // 돈다(교체된 카메라도 URL 대기·사전 검증을 거친다).
                for (let attempt = 0; attempt < 2; attempt += 1) {
                    if (cctvHasUrl(slotCctv) && getStandbyProbeUrl(slotCctv)) {
                        const primaryOk = await probePrimaryCamera(slotCctv);
                        if (state.videoGridRenderToken !== renderToken) return;
                        if (!primaryOk) {
                            const verifiedFallback = await withTimeout(
                                prepareVerifiedManualRetryFallback(panel, slotCctv), 6000, null
                            );
                            if (state.videoGridRenderToken !== renderToken) return;
                            if (verifiedFallback) slotCctv = verifiedFallback;
                        }
                    }
                    // Fix 2: 같은 피드가 다른 슬롯에 이미 있으면 다음 서로
                    // 다른 카메라로 교체한다 (claimDistinctGridSlot 참조).
                    const swap = claimDistinctGridSlot(slotCctv, index, renderToken);
                    if (!swap) break;
                    slotCctv = swap.cctv;
                    sourceIndex = swap.sourceIndex;
                    if (!cctvHasUrl(slotCctv)) {
                        await withTimeout(ensureUrlsFor([slotCctv]), 2500);
                    }
                    if (state.videoGridRenderToken !== renderToken) return;
                }
                if (sourceIndex !== index) {
                    // 교체된 카메라에 맞게 드롭다운·상태 표시를 다시 그린다.
                    renderSelectTrigger(panel, slotCctv, `CCTV ${index + 1}`);
                    populateSelectOptions(panel, sourceIndex);
                    renderPanelHealthBadge(panel, slotCctv);
                }
                // Create and insert video element
                const video = createVideoElement(slotCctv);
                wrapper.appendChild(video);
                if (video.tagName === 'VIDEO') {
                    video.dataset.activeCctvId = slotCctv.id;
                    video.dataset.sourceIndex = '0';
                    video._activeCctv = slotCctv;
                }
                bindStreamLoadingIndicator(wrapper, video, loadingIndicator);
                // Fix 4: 이 슬롯의 재생 시도 세션을 새로 잰다. 사전 검증에서
                // 교체된 카메라는 바뀐 쪽으로 청구한다.
                startFailoverSession(wrapper, slotCctv, { force: true });
                // Fix 5: 슬롯 의도의 18초 시한도 여기서 잰다. 이후
                // 페일오버(attachStreamToPanel 경유)는 앵커를 유지한다.
                armFailoverIntentDeadline(wrapper, slotCctv);
                claimPanelCctv(panel, slotCctv);

                panel.dataset.cctvId = slotCctv.id;
                panel.dataset.expectedCctvId = slotCctv.id;
                panel.dataset.renderToken = String(renderToken);
                panel.dataset.slotIndex = index;
                panel.dataset.cctvIndex = sourceIndex;
                scheduleVideoHealthProbe(panel, slotCctv, video);
                prepareManualRetryFallback(panel, slotCctv);
            }, delay);

            // Update dropdown trigger with compact status dot instead of status text.
            renderSelectTrigger(panel, cctv, `CCTV ${index + 1}`);

            renderPanelHealthBadge(panel, cctv);
            updatePanelPinUi(panel, index, cctv);

            // Populate dropdown options (up to 20 nearby CCTVs)
            populateSelectOptions(panel, index);
        } else {
            // Fix 3: 빈 슬롯은 재시도도 드롭다운도 없는 막다른 화면이었다
            // (정적 'No CCTV' 문구만 남았다). 정직한 실패 상태로 보여
            // 재시도 버튼을 달고, 드롭다운은 현재 목록으로 채워 빈 슬롯에서도
            // 다른 카메라를 고를 수 있게 한다. createErrorPlaceholder는
            // 5초 뒤 자동 재시도를 걸어 전체 그리드를 반복해서 다시
            // 그리는데, 빈 슬롯은 목록이 짧아서 생긴 문제라 재시도가
            // 소용없을 때가 많아 수동 버튼만 단다.
            const ph = document.createElement('div');
            ph.className = 'video-placeholder error';
            ph.innerHTML = `
                <div class="error-message-block">
                    <span class="error-message-icon" aria-hidden="true">📡</span>
                    <span class="error-message-title">영상 연결을 다시 시도해 주세요</span>
                    <span class="error-message-body">이 슬롯에 표시할 카메라가 없습니다</span>
                    <span class="error-message-meta">주변 카메라를 다시 찾아보거나 드롭다운에서 다른 카메라를 골라 보세요.</span>
                </div>
                <div class="error-actions"><button class="retry-btn" type="button">재시도</button></div>
            `;
            const retryBtn = ph.querySelector('.retry-btn');
            if (retryBtn) {
                retryBtn.onclick = (e) => {
                    e.stopPropagation();
                    updateNearestCctvs();
                    const retryCctv = state.nearestCctvs[index];
                    if (retryCctv && panel.isConnected) {
                        attachStreamToPanel(panel, retryCctv, index, { newIntent: true });
                    } else if (panel.isConnected) {
                        renderVideoGrid();
                    }
                };
            }
            wrapper.appendChild(ph);
            // 낡은 카메라 이름이 헤더에 남지 않게 슬롯 번호로 되돌린다.
            const triggerName = panel.querySelector('.cctv-select-name');
            if (triggerName) triggerName.textContent = `CCTV ${index + 1}`;
            populateSelectOptions(panel, index);
            removePanelHealthBadge(panel);
            panel.querySelector('.panel-traffic-badge')?.remove();
        }
    });

    // Attach event listeners (delegated)
    initPanelControls();
}

function getManualRetryCount(panel) {
    if (!panel || !panel.dataset) return 0;
    const count = Number(panel.dataset.manualRetryCount || 0);
    return Number.isFinite(count) ? Math.max(0, count) : 0;
}

function setManualRetryCount(panel, count) {
    if (!panel || !panel.dataset) return;
    panel.dataset.manualRetryCount = String(Math.max(0, Number(count) || 0));
}

function resetPanelRetryState(panel) {
    if (!panel || !panel.dataset) return;
    setManualRetryCount(panel, 0);
    panel._preparedRetryFallback = null;
    panel._verifiedRetryFallback = null;
    panel._verifiedRetryFallbackPromise = null;
    delete panel.dataset.preparedRetryFallbackId;
    delete panel.dataset.retrySourceId;
    delete panel.dataset.autoFallbackAttemptedFor;
}

function getManualRetryFallbackDistance(sourceCctv, candidate) {
    const sourceLat = Number(sourceCctv?.lat);
    const sourceLng = Number(sourceCctv?.lng);
    const candidateLat = Number(candidate?.lat);
    const candidateLng = Number(candidate?.lng);

    if (Number.isFinite(sourceLat) && Number.isFinite(sourceLng)
        && Number.isFinite(candidateLat) && Number.isFinite(candidateLng)) {
        return getDistance(sourceLat, sourceLng, candidateLat, candidateLng);
    }

    const candidateDistance = Number(candidate?.distance);
    if (Number.isFinite(candidateDistance)) return candidateDistance;

    if (Number.isFinite(candidateLat) && Number.isFinite(candidateLng)
        && Number.isFinite(Number(state.center?.lat)) && Number.isFinite(Number(state.center?.lng))) {
        return getDistance(state.center.lat, state.center.lng, candidateLat, candidateLng);
    }

    return Number.POSITIVE_INFINITY;
}

function isManualRetryFallbackCandidate(candidate, sourceCctv) {
    if (!candidate || !candidate.id || candidate.id === sourceCctv?.id) return false;
    if (isKnownUnavailableCamera(candidate)) return false;
    if (isUnsupportedBrowserStream(candidate)) return false;
    if (!isDirectVideoPlaybackCandidate(candidate) || isFrameOnlyPlaybackCandidate(candidate)) return false;
    return Boolean(candidate.directUrl || candidate.url);
}

function getCctvReservationKeys(cctv) {
    if (!cctv) return [];
    const keys = [];
    const id = cctv.id || '';
    const source = cctv.source || '';
    const originalId = cctv.original_id || '';
    const url = cctv.directUrl || cctv.url || '';
    const sceneKey = getCctvSceneKey(cctv);
    const playbackKey = getCctvPlaybackKey(cctv);

    if (id) keys.push(`id:${id}`);
    if (sceneKey) keys.push(sceneKey);
    if (originalId) keys.push(`origin:${source}:${originalId}`);
    if (url) keys.push(`url:${url}`);
    // URL wrappers can differ while resolving to the same camera. Reserve the
    // normalized stream identity as well, so a failover never fills another
    // grid slot with the same live picture.
    if (playbackKey) keys.push(`playback:${playbackKey}`);

    return keys;
}

function hasReservedCctvKey(cctv, reservedKeys) {
    if (!reservedKeys || reservedKeys.size === 0) return false;
    return getCctvReservationKeys(cctv).some(key => reservedKeys.has(key));
}

function addCctvReservationKeys(reservedKeys, cctv) {
    getCctvReservationKeys(cctv).forEach(key => reservedKeys.add(key));
}

// Fix 4: 페일오버 청구 등록 — getManualRetryReservedKeys와
// getActiveGridCctvIds/getActiveGridReservationKeys는 DOM 스냅샷이라,
// 페일오버 중인 슬롯(영상이 지워지고 새 영상이 아직 안 붙은 슬롯)이
// 안 보인다. 동시에 실패한 슬롯들이 같은 "가장 가까운 정상 카메라"를
// 각자 고르면 한 피드가 여러 슬롯에 뜬다(제주 탑동 해안 3슬롯).
// 슬롯이 카메라를 배정받는 순간 동기적으로 청구해 두면, 다른 슬롯의
// 예약 계산에 바로 보인다. 청구는 패널에 한 개만 남고 다음 청구가
// 오면 교체된다. 패널이 DOM에서 사라지면 예약 계산
// (querySelectorAll('.video-panel'))에서 같이 사라지므로 오래된
// 청구가 남지 않는다. cleanupVideo는 청구를 지우지 않는다 — 페일오버
// 도중에 이전 청구가 풀리면 그 슬롯이 비어 보이게 된다.
function claimPanelCctv(panel, cctv) {
    if (!panel || !cctv) return;
    panel._claimedCctvKeys = new Set(getCctvReservationKeys(cctv));
    panel._claimedCctvId = cctv.id;
}

function getManualRetryReservedKeys(currentPanel) {
    const reservedKeys = new Set();
    const panels = document.querySelectorAll ? document.querySelectorAll('.video-panel') : [];

    panels.forEach(panel => {
        if (panel === currentPanel) return;

        const activeCctv = getPanelCctv(panel);
        addCctvReservationKeys(reservedKeys, activeCctv);

        const prepared = panel._preparedRetryFallback?.cctv
            || findCctvById(panel.dataset?.preparedRetryFallbackId);
        addCctvReservationKeys(reservedKeys, prepared);

        // Fix 5: 검증된 폴백(_verifiedRetryFallback)도 예약에 넣는다.
        // 지금까지는 준비된 폴백(_preparedRetryFallback)과 청구만 봐서,
        // 동시에 페일오버한 두 슬롯이 같은 검증 폴백을 각자 커밋했다
        // (제주 용두암·탑동 중복). GridFailoverController 쪽은 이미
        // 검증 폴백을 예약에 포함하고 있었다. 이 한 줄로
        // prepareVerifiedManualRetryFallback의 커밋 시점 검사와
        // switchToPreparedRetryFallback의 최종 검사도 같이 고쳐진다.
        const verified = panel._verifiedRetryFallback?.cctv;
        addCctvReservationKeys(reservedKeys, verified);

        // Fix 4: 페일오버 중인 슬롯의 청구도 예약에 넣는다. 영상·
        // dataset.cctvId가 지워진 슬롯은 위 두 경로로는 안 보인다.
        if (panel._claimedCctvKeys) {
            panel._claimedCctvKeys.forEach(key => reservedKeys.add(key));
        }
    });

    return reservedKeys;
}

function scoreManualRetryFallback(candidate, sourceCctv) {
    const health = candidate._health || getCameraHealthMeta(candidate);
    const confidence = getCameraPlaybackConfidence(candidate, health);
    const distance = getManualRetryFallbackDistance(sourceCctv, candidate);
    const streamQuality = candidate._streamQuality || getStreamQualityScore(candidate);
    const qualityAdjustment = candidate._qualityAdjustment || getQualitySummaryAdjustment(candidate);
    const distancePenalty = Number.isFinite(distance)
        ? distance + Math.max(0, distance - MANUAL_RETRY_FALLBACK_RADIUS_KM) * 0.75
        : 80;
    const toneAdjustment = {
        ok: -3.5,
        'ok-soft': -1.8,
        unknown: 0.8,
        warn: 4.5,
        danger: 30
    }[confidence.tone] ?? 1.5;
    const playbackBonus = health.status === 'PLAYING' ? -5 : 0;
    const backupBonus = candidate.backup_urls && candidate.backup_urls.length > 0 ? -0.8 : 0;

    return distancePenalty
        + ((health.penalty || 0) * 1.5)
        + ((1 - streamQuality) * 8)
        + qualityAdjustment
        + toneAdjustment
        + playbackBonus
        + backupBonus;
}

function getStandbyProbeCache(candidate) {
    if (!candidate?.id) return null;
    const cached = state.standbyProbeCache.get(candidate.id);
    if (!cached) return null;
    if (Date.now() - cached.checkedAt > PLAYBACK_HEALTH_OK_TTL_MS) {
        state.standbyProbeCache.delete(candidate.id);
        return null;
    }
    return cached;
}

function setStandbyProbeCache(candidate, ok, detail = '') {
    if (!candidate?.id) return;
    state.standbyProbeCache.set(candidate.id, {
        ok: Boolean(ok),
        detail,
        checkedAt: Date.now()
    });
}

function isKnownPlayableStandby(candidate) {
    const playbackHealth = candidate?.id ? state.cameraPlaybackHealth.get(candidate.id) : null;
    if (playbackHealth && isStoredPlaybackHealthFresh(playbackHealth) && playbackHealth.status === 'PLAYING') {
        return true;
    }
    const cached = getStandbyProbeCache(candidate);
    return cached?.ok === true;
}

function getStandbyProbeUrl(candidate) {
    if (!candidate) return '';
    const url = candidate.directUrl || candidate.url || '';
    const source = candidate.source || '';
    const kind = getUrlParam(url, 'kind');
    const originalId = getGitsCameraId(candidate, url) || getUrlParam(url, 'cctvip');

    if (source === 'GITS' && originalId) {
        return `${GITS_PROXY_BASE}/gits?cctvip=${encodeURIComponent(originalId)}&_t=${Date.now()}`;
    }
    if (source === 'UTIC' && ['EE', 'EEE', 'KB'].includes(kind) && getUrlParam(url, 'cctvip')) {
        return `${KB_PROXY_BASE}?cctvip=${encodeURIComponent(getUrlParam(url, 'cctvip'))}&_t=${Date.now()}`;
    }
    if (url.includes('.m3u8') || url.includes('.mp4') || url.includes('/kb?cctvip=') || url.includes('/jeju?id=')
        || url.includes('workers.dev') || url.includes('sslip.io') || url.includes('cctv-proxy-hoon-001.fly.dev')) {
        return url;
    }
    return '';
}

async function probeStandbyCandidate(candidate) {
    if (!candidate || !isManualRetryFallbackCandidate(candidate, null)) return false;
    if (isKnownPlayableStandby(candidate)) return true;

    const probeUrl = getStandbyProbeUrl(candidate);
    if (!probeUrl) return false;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STANDBY_FALLBACK_PROBE_TIMEOUT_MS);
    try {
        const response = await fetch(probeUrl, {
            cache: 'no-store',
            redirect: 'follow',
            signal: controller.signal,
            headers: probeUrl.includes('.mp4') ? { Range: 'bytes=0-2048' } : undefined
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const contentType = response.headers.get('content-type') || '';
        const finalUrl = response.url || probeUrl;
        let ok = response.ok;
        if (probeUrl.includes('.m3u8') || finalUrl.includes('.m3u8') || contentType.includes('mpegurl')) {
            const text = await response.text();
            ok = text.includes('#EXTM3U') || text.includes('#EXTINF');
        }
        if (ok) {
            setStandbyProbeCache(candidate, true, 'probe-ok');
            setPlaybackHealth(candidate, {
                status: 'PLAYING',
                shortLabel: '대체 재생 확인',
                longLabel: '백그라운드 연결 테스트에서 대체 영상 응답을 확인했습니다',
                tone: 'ok',
                penalty: 0
            });
            return true;
        }
    } catch (error) {
        setStandbyProbeCache(candidate, false, error?.name || 'probe-failed');
    } finally {
        clearTimeout(timer);
    }
    return false;
}

// P1-1: pre-verify a primary (slot) camera the same way the standby probe
// verifies fallback candidates — fetch its probeable URL (direct .m3u8,
// GITS/KB proxy, ...) and confirm a manifest arrives. One retry separates a
// transient upstream delay from a dead feed. Unlike probeStandbyCandidate this
// deliberately does NOT record PLAYING health: a probe is not playback
// (see P1-3). Returns true when the camera is worth drawing, false when the
// slot should start from a verified fallback instead. Resolver-only cameras
// (no probeable URL) return true: the player + watchdog still cover them.
async function probePrimaryCamera(cctv) {
    if (!cctv || !cctvHasUrl(cctv)) return false;
    const cached = getStandbyProbeCache(cctv);
    if (cached) return cached.ok === true;
    const probeUrl = getStandbyProbeUrl(cctv);
    if (!probeUrl) return true;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 400));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), STANDBY_FALLBACK_PROBE_TIMEOUT_MS);
        try {
            const response = await fetch(probeUrl, {
                cache: 'no-store',
                redirect: 'follow',
                signal: controller.signal,
                headers: probeUrl.includes('.mp4') ? { Range: 'bytes=0-2048' } : undefined
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const contentType = response.headers.get('content-type') || '';
            const finalUrl = response.url || probeUrl;
            let ok = response.ok;
            if (probeUrl.includes('.m3u8') || finalUrl.includes('.m3u8') || contentType.includes('mpegurl')) {
                const text = await response.text();
                ok = text.includes('#EXTM3U') || text.includes('#EXTINF');
            }
            if (ok) {
                setStandbyProbeCache(cctv, true, 'primary-probe-ok');
                return true;
            }
        } catch (error) {
            if (attempt === 1) setStandbyProbeCache(cctv, false, error?.name || 'primary-probe-failed');
        } finally {
            clearTimeout(timer);
        }
    }
    return false;
}

function buildManualRetryFallbackCandidates(sourceCctv, reservedKeys = new Set()) {
    if (!sourceCctv) return [];

    const lat = Number.isFinite(Number(sourceCctv.lat)) ? Number(sourceCctv.lat) : Number(state.center?.lat);
    const lng = Number.isFinite(Number(sourceCctv.lng)) ? Number(sourceCctv.lng) : Number(state.center?.lng);
    const nearby = Number.isFinite(lat) && Number.isFinite(lng)
        ? getNearbyCandidates(lat, lng, GEO_CANDIDATE_TARGET)
        : state.cctvData;
    const merged = [];
    const seen = new Set();

    [...state.nearestCctvs, ...nearby].forEach(candidate => {
        if (!candidate || !candidate.id || seen.has(candidate.id)) return;
        seen.add(candidate.id);
        merged.push(candidate);
    });

    return merged
        .filter(candidate => {
            if (!state.failedSessionCams) state.failedSessionCams = new Set();
            return !state.failedSessionCams.has(candidate.id);
        })
        .filter(candidate => isManualRetryFallbackCandidate(candidate, sourceCctv))
        .filter(candidate => !hasReservedCctvKey(candidate, reservedKeys))
        .filter(candidate => getCctvSceneKey(candidate) !== getCctvSceneKey(sourceCctv))
        // Fix 5: 검증 폴백은 슬롯 카메라 근처에서만 고른다. 반경 제한이
        // 없으면 URL·재생기록이 있는 먼 카메라(시흥 그리드의 마석,
        // 37~50km)가 근처 미검증 카메라를 제치고 들어간다. 반경은
        // MANUAL_RETRY_FALLBACK_RADIUS_KM(18km)을 그대로 쓴다.
        .filter(candidate => {
            const d = getManualRetryFallbackDistance(sourceCctv, candidate);
            return Number.isFinite(d) && d <= MANUAL_RETRY_FALLBACK_RADIUS_KM;
        })
        .map(candidate => ({
            candidate,
            distance: getManualRetryFallbackDistance(sourceCctv, candidate),
            score: scoreManualRetryFallback(candidate, sourceCctv)
        }))
        .sort((a, b) => a.score - b.score || a.distance - b.distance);
}

function findManualRetryFallback(sourceCctv, reservedKeys = new Set()) {
    if (!sourceCctv) return null;

    const scored = buildManualRetryFallbackCandidates(sourceCctv, reservedKeys);

    const verified = scored.find(item => isKnownPlayableStandby(item.candidate));
    if (verified) return verified.candidate;
    const local = scored.find(item => Number.isFinite(item.distance) && item.distance <= MANUAL_RETRY_FALLBACK_RADIUS_KM);
    return (local || scored[0])?.candidate || null;
}

async function prepareVerifiedManualRetryFallback(panel, sourceCctv) {
    if (!panel || !sourceCctv) return null;
    const reservedKeys = getManualRetryReservedKeys(panel);
    if (panel._verifiedRetryFallback?.sourceId === sourceCctv.id
        && isManualRetryFallbackCandidate(panel._verifiedRetryFallback.cctv, sourceCctv)
        && !hasReservedCctvKey(panel._verifiedRetryFallback.cctv, reservedKeys)) {
        return panel._verifiedRetryFallback.cctv;
    }
    if (panel._verifiedRetryFallbackPromise?.sourceId === sourceCctv.id) {
        return panel._verifiedRetryFallbackPromise.promise;
    }

    const probeLimit = state.sortMode === 'stability' ? 20 : 14;
    const candidates = buildManualRetryFallbackCandidates(sourceCctv, reservedKeys).slice(0, probeLimit);
    const promise = (async () => {
        // Probe a small batch in parallel. Sequential probes made a cold
        // fallback search very slow when several public feeds were down.
        for (let offset = 0; offset < candidates.length; offset += FALLBACK_PROBE_CONCURRENCY) {
            const batch = candidates.slice(offset, offset + FALLBACK_PROBE_CONCURRENCY);
            const results = await Promise.all(batch.map(async item => ({
                item,
                ok: await probeStandbyCandidate(item.candidate)
            })));
            const verified = results.find(result => result.ok);
            if (!verified) continue;

            const fallback = verified.item.candidate;
            // Another panel may have claimed this standby while probes were in
            // flight. Do not cache it unless it is still unique at commit time.
            if (hasReservedCctvKey(fallback, getManualRetryReservedKeys(panel))) continue;
            panel._verifiedRetryFallback = { sourceId: sourceCctv.id, cctv: fallback };
            panel._preparedRetryFallback = { sourceId: sourceCctv.id, cctv: fallback };
            panel.dataset.preparedRetryFallbackId = fallback.id;
            panel.dataset.retrySourceId = sourceCctv.id;
            return fallback;
        }
        return null;
    })();

    panel._verifiedRetryFallbackPromise = { sourceId: sourceCctv.id, promise };
    try {
        return await promise;
    } finally {
        if (panel._verifiedRetryFallbackPromise?.promise === promise) {
            panel._verifiedRetryFallbackPromise = null;
        }
    }
}

/**
 * Run the standby-fallback probe after the panel's own stream has produced a
 * frame (or after 4s). The probe walks up to 14 candidate playlists; running it
 * during stream open used to compete with the first frame on mobile networks.
 */
function scheduleStandbyProbe(panel, sourceCctv) {
    const run = () => prepareVerifiedManualRetryFallback(panel, sourceCctv).catch(error => {
        console.warn('[standby] verified fallback probe failed:', error);
    });
    const video = panel.querySelector('video');
    if (video && video.readyState >= 2 && video.videoWidth > 0) {
        run();
        return;
    }
    let started = false;
    let timer = null;
    function cleanup() {
        if (timer) clearTimeout(timer);
        timer = null;
        if (video) {
            video.removeEventListener('loadeddata', startOnce);
            video.removeEventListener('playing', startOnce);
        }
    }
    function startOnce() {
        if (started) return;
        started = true;
        cleanup();
        if (panel.isConnected) run();
    }
    if (video) {
        video.addEventListener('loadeddata', startOnce);
        video.addEventListener('playing', startOnce);
    }
    timer = setTimeout(startOnce, 4000);
}

function prepareManualRetryFallback(panel, sourceCctv) {
    if (!panel || !sourceCctv) return null;
    const reservedKeys = getManualRetryReservedKeys(panel);
    const cached = panel._preparedRetryFallback;
    if (cached?.sourceId === sourceCctv.id
        && isManualRetryFallbackCandidate(cached.cctv, sourceCctv)
        && !hasReservedCctvKey(cached.cctv, reservedKeys)) {
        return cached.cctv;
    }

    const fallback = findManualRetryFallback(sourceCctv, reservedKeys);
    panel._preparedRetryFallback = fallback
        ? { sourceId: sourceCctv.id, cctv: fallback }
        : null;
    if (fallback) {
        panel.dataset.preparedRetryFallbackId = fallback.id;
        panel.dataset.retrySourceId = sourceCctv.id;
        // The boot index has no stream URLs yet; the standby probe needs one.
        if (!cctvHasUrl(fallback) && panel._standbyUrlRequest !== fallback.id) {
            panel._standbyUrlRequest = fallback.id;
            ensureUrlsFor([fallback]).then(() => {
                if (panel.isConnected && panel.dataset.retrySourceId === sourceCctv.id) {
                    scheduleStandbyProbe(panel, sourceCctv);
                }
            }).catch(() => {});
            return fallback;
        }
        scheduleStandbyProbe(panel, sourceCctv);
    } else {
        delete panel.dataset.preparedRetryFallbackId;
        delete panel.dataset.retrySourceId;
    }
    return fallback;
}

async function switchToPreparedRetryFallback(panel, sourceCctv, options = {}) {
    if (!panel || !sourceCctv) return false;
    const requireVerified = options.requireVerified !== false;
    const reservedKeys = getManualRetryReservedKeys(panel);
    let fallback = panel._verifiedRetryFallback?.sourceId === sourceCctv.id
        ? panel._verifiedRetryFallback.cctv
        : null;
    // A standby can become occupied while the primary is loading. Revalidate
    // it at the switch boundary instead of duplicating another grid panel.
    if (fallback && hasReservedCctvKey(fallback, reservedKeys)) {
        panel._verifiedRetryFallback = null;
        fallback = null;
    }
    if (!fallback) {
        const pending = prepareVerifiedManualRetryFallback(panel, sourceCctv);
        const waitMs = Number(options.waitMs || 0);
        fallback = waitMs > 0
            ? await Promise.race([
                pending,
                new Promise(resolve => setTimeout(() => resolve(null), waitMs))
            ])
            : await pending;
    }
    if (!fallback && !requireVerified) fallback = prepareManualRetryFallback(panel, sourceCctv);
    // The asynchronous probe can resolve after another slot begins rendering
    // this feed. Guard the final hand-off as well as cache creation.
    if (fallback && hasReservedCctvKey(fallback, getManualRetryReservedKeys(panel))) {
        panel._verifiedRetryFallback = null;
        fallback = null;
    }
    if (!fallback) return false;

    let fallbackIndex = state.nearestCctvs.findIndex(item => item.id === fallback.id);
    if (fallbackIndex === -1) {
        const distance = Number.isFinite(Number(fallback.distance))
            ? Number(fallback.distance)
            : getManualRetryFallbackDistance({ lat: state.center.lat, lng: state.center.lng }, fallback);
        state.nearestCctvs = [
            { ...fallback, distance, _health: getCameraHealthMeta(fallback) },
            ...state.nearestCctvs.filter(item => item.id !== fallback.id)
        ].slice(0, NEAREST_RESULT_LIMIT);
        fallbackIndex = 0;
        fallback = state.nearestCctvs[0];
    }

    recordQualityEvent(sourceCctv, 'fallback', {
        sourceIndex: MANUAL_RETRY_PRIMARY_ATTEMPTS + 1,
        usedFallback: true,
        reason: isKnownPlayableStandby(fallback) ? 'verified-manual-retry-fallback' : 'manual-retry-fallback'
    });
    attachStreamToPanel(panel, fallback, fallbackIndex);
    return true;
}

function populateSelectOptions(panel, currentIndex) {
    const optionsContainer = panel.querySelector('.cctv-select-options');
    if (!optionsContainer) return;

    // Clear existing options
    optionsContainer.innerHTML = '';

    // Add up to 20 recommended CCTVs as options
    const cctvList = state.nearestCctvs.slice(0, PANEL_OPTION_LIMIT);
    cctvList.forEach((cctv, i) => {
        const option = document.createElement('div');
        const health = getCameraHealthMeta(cctv);
        const confidence = getCameraPlaybackConfidence(cctv, health);
        option.className = `cctv-option confidence-${confidence.tone}` + (i === currentIndex ? ' selected' : '');
        const name = document.createElement('span');
        name.className = 'cctv-option-name';
        const parsedName = parseCctvLabel(cctv.name || `CCTV ${i + 1}`);
        appendCctvBadgeNodes(name, parsedName);
        name.append(document.createTextNode(parsedName.main));
        const statusLabel = getCctvStatusLabel(cctv);
        const optionNameLabel = `${parsedName.badges.length ? `${parsedName.badges.join(' ')} ` : ''}${parsedName.main}`;

        const statusDot = document.createElement('span');
        statusDot.className = `cctv-status-dot tone-${confidence.tone}`;
        statusDot.title = confidence.title;
        statusDot.setAttribute('aria-hidden', 'true');

        option.append(name, statusDot);
        option.dataset.cctvIndex = i;
        // Fix 3: 드롭다운 선택을 id로 찾게 한다. 인덱스만 있으면 재순위
        // 뒤에 엉뚱한 카메라가 잡히거나 범위를 벗어난다.
        option.dataset.cctvId = cctv.id;
        option.dataset.confidence = confidence.tone;
        option.title = `${optionNameLabel}${statusLabel ? ` · ${statusLabel}` : ''} · ${confidence.label} · ${confidence.title} · ${health.longLabel} · ${formatRelativeTime(health.lastUpdated)}`;
        option.setAttribute('aria-label', `${optionNameLabel}${statusLabel ? `, ${statusLabel}` : ''}, ${confidence.label}`);
        optionsContainer.appendChild(option);
    });
}

function clampCctvSelectOptions(options) {
    if (!options) return;
    options.style.transform = '';
    const r = options.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;
    const vw = window.innerWidth, vh = window.innerHeight, pad = 8;
    let dx = 0, dy = 0;
    if (r.left < pad) dx = pad - r.left;
    else if (r.right > vw - pad) dx = (vw - pad) - r.right;
    if (r.top < pad) dy = pad - r.top;
    else if (r.bottom > vh - pad) dy = (vh - pad) - r.bottom;
    if (dx || dy) options.style.transform = `translate(${Math.round(dx)}px, ${Math.round(dy)}px)`;
}

function initPanelControls() {
    // Event delegation for panel controls
    const grid = $('#video-grid');

    // Remove existing listeners by cloning (simple approach)
    // Actually, we'll use a flag to prevent duplicate listeners
    if (grid.dataset.initialized === 'true') return;
    grid.dataset.initialized = 'true';
    window.addEventListener('resize', () => {
        document.querySelectorAll('.cctv-select-options.active').forEach(clampCctvSelectOptions);
    });

    ['loadeddata', 'playing', 'canplay', 'error'].forEach(eventName => {
        grid.addEventListener(eventName, handlePanelVideoHealthEvent, true);
    });

    // Dropdown trigger click
    grid.addEventListener('click', (e) => {
        const trigger = e.target.closest('.cctv-select-trigger');
        if (trigger) {
            e.stopPropagation();
            const container = trigger.parentElement;
            const options = container.querySelector('.cctv-select-options');

            // Close other dropdowns first
            document.querySelectorAll('.cctv-select-options.active').forEach(opt => {
                if (opt !== options) {
                    opt.classList.remove('active');
                    opt.style.transform = '';
                    // Remove z-active from parent panel
                    opt.closest('.video-panel').classList.remove('z-active');
                }
            });

            const isActive = options.classList.toggle('active');
            const panel = trigger.closest('.video-panel');
            if (isActive) {
                panel.classList.add('z-active');
                clampCctvSelectOptions(options);
            } else {
                panel.classList.remove('z-active');
                options.style.transform = '';
            }
            return;
        }

        // Option click
        const option = e.target.closest('.cctv-option');
        if (option) {
            e.stopPropagation();
            const panel = option.closest('.video-panel');
            const slotIndex = parseInt(panel.dataset.slotIndex);
            const cctvIndex = parseInt(option.dataset.cctvIndex);
            // Fix 3: 옵션은 렌더 시점의 nearestCctvs 인덱스를 달고 있는데,
            // 재순위 뒤에는 그 인덱스가 다른 카메라를 가리키거나 범위를
            // 벗어나 선택이 먹히지 않았다. id로 먼저 찾고, 없으면 인덱스로
            // 되돌아간다.
            const cctv = (option.dataset.cctvId && findCctvById(option.dataset.cctvId))
                || state.nearestCctvs[cctvIndex];

            if (cctv) {
                // Switch this panel to selected CCTV
                const currentIndex = state.nearestCctvs.findIndex(item => item && item.id === cctv.id);
                attachStreamToPanel(panel, cctv, currentIndex !== -1 ? currentIndex : cctvIndex, { newIntent: true });
            }

            // Close dropdown
            const opts = option.closest('.cctv-select-options');
            opts.classList.remove('active');
            opts.style.transform = '';
            panel.classList.remove('z-active');
            return;
        }

        // Refresh button click
        const refreshBtn = e.target.closest('.panel-refresh-btn');
        if (refreshBtn) {
            // This button is removed from HTML but let's keep the handler for backward compatibility 
            // or if we use it in other layers.
            e.stopPropagation();
            const panel = refreshBtn.closest('.video-panel');
            const cctvIndex = parseInt(panel.dataset.cctvIndex);
            // Fix 3: 인덱스만으로는 재순위 뒤에 엉뚱한 카메라가 잡힌다.
            // 패널이 지금 보여주는 카메라를 먼저 쓴다.
            const cctv = getPanelCctv(panel) || state.nearestCctvs[cctvIndex];
            if (cctv) {
                attachStreamToPanel(panel, cctv, cctvIndex, { newIntent: true });
            }
            return;
        }

        // Pin button click (lock/pin camera for this place and slot)
        const pinBtn = e.target.closest('.panel-pin-btn');
        if (pinBtn) {
            e.stopPropagation();
            const panel = pinBtn.closest('.video-panel');
            const slotIndex = Number(panel?.dataset.slotIndex ?? -1);
            const activeCctv = panel?._activeCctv
                || (panel?.dataset.cctvId ? findCctvById(panel.dataset.cctvId) : null)
                || state.nearestCctvs[slotIndex];
            if (activeCctv && slotIndex >= 0) {
                const isNowPinned = togglePinSlotCamera(slotIndex, activeCctv);
                updatePanelPinUi(panel, slotIndex, activeCctv);
                showShareFeedback(isNowPinned ? `📌 '${activeCctv.name}' 카메라가 이 장소에 고정되었습니다` : `📌 카메라 고정이 해제되었습니다`);
            }
            return;
        }

        // Floating close button click (collapse expanded panel)
        const floatingClose = e.target.closest('.panel-floating-close');
        if (floatingClose) {
            e.stopPropagation();
            const panel = floatingClose.closest('.video-panel');
            if (panel && panel.classList.contains('expanded')) {
                togglePanelExpand(panel);
            }
            return;
        }

        // A short tap focuses this panel. Dragging is handled by setupVideoPan.
        const panel = e.target.closest('.video-panel');
        if (!panel || e.target.closest('.panel-controls, button, a, input, select, textarea')) return;
        if (panel.dataset.didPan === 'true') {
            delete panel.dataset.didPan;
            return;
        }
        togglePanelExpand(panel);
    });

    // Close dropdowns when clicking outside
    document.addEventListener('click', () => {
        document.querySelectorAll('.cctv-select-options.active').forEach(opt => {
            opt.classList.remove('active');
            opt.closest('.video-panel').classList.remove('z-active');
        });
    });
}

/* Fix 7: attachStreamToPanel은 수동 선택·이전/다음·페일오버 전환이 모두 거치는 마지막 배정 경계인데 중복 검사가 없었다. 마석윗3은 카탈로그 1행(L180076→media/L180009)뿐이라 두 타일은 같은 행의 이중 배정이고, 차량 위치 차이는 두 HLS 플레이어의 라이브 엣지 시간차다. 창현A앞4(1)(L180195→L180007)/(2)(L180196→L180065)는 다른 스트림의 방향 쌍이라 막지 않는다. */ function getOtherPanelCctvs(panel) {     const others = [];     document.querySelectorAll('.video-panel').forEach(other => {         if (other === panel) return;         const video = other.querySelector('video');         const active = video?._activeCctv || getPanelCctv(other) || (other._claimedCctvId ? findCctvById(other._claimedCctvId) : null);         if (active) others.push(active);     });     return others; } function isDuplicateOfOtherPanel(panel, cctv) {     if (!panel || !cctv || !panel.classList?.contains('video-panel')) return false;     const keys = new Set(getCctvReservationKeys(cctv));     let claimedDuplicate = false;     document.querySelectorAll('.video-panel').forEach(other => {         if (other !== panel && other._claimedCctvKeys) other._claimedCctvKeys.forEach(key => { if (keys.has(key)) claimedDuplicate = true; });     });     if (claimedDuplicate) return true;     return getOtherPanelCctvs(panel).some(other => {         if (other.id && cctv.id && other.id === cctv.id) return true;         if (cctvSharesStreamWith(cctv, other)) return true;         const name = normalizeCctvSceneName(cctv.name);         if (name.length >= 2 && name === normalizeCctvSceneName(other.name)) {             const distance = getDistance(Number(cctv.lat), Number(cctv.lng), Number(other.lat), Number(other.lng));             if (Number.isFinite(distance) && distance <= SAME_SCENE_PROXIMITY_KM) return true;         }         return false;     }); } function attachStreamToPanel(panel, cctv, cctvIndex, attachOpts = {}) {     if (isDuplicateOfOtherPanel(panel, cctv)) {         const spareIndex = (state.nearestCctvs || []).findIndex(item => item && item.id !== cctv.id && !isDuplicateOfOtherPanel(panel, item));         console.log(`[Grid] Skip duplicate attach ${cctv.name || cctv.id}; spare index ${spareIndex}`);         if (spareIndex === -1) return;         attachStreamToPanel(panel, state.nearestCctvs[spareIndex], spareIndex, attachOpts);         return;     }
    resetPanelRetryState(panel);

    // P0-2: from here on this panel belongs to cctv. (Re-asserted after
    // cleanupVideo below, which drops stale panel identity.)
    if (cctv) panel.dataset.expectedCctvId = cctv.id;
    // Fix 4: 이 슬롯이 보여줄 카메라를 URL 대기가 끝나기 전에 청구한다.
    // 동시에 실패한 다른 슬롯이 같은 피드를 폴백으로 고르지 못하게 한다.
    if (cctv) claimPanelCctv(panel, cctv);

    // Swapping to a camera from another tile: make sure its URL is present.
    if (cctv && !cctvHasUrl(cctv) && retryWithCameraUrl(cctv, () => attachStreamToPanel(panel, cctv, cctvIndex, attachOpts), 2, () => {
        // P0-1 guard (same pattern as prepareManualRetryFallback): the panel
        // may have been re-rendered for another camera while the URL shard
        // was loading. Attach only if this panel still expects this camera.
        return Boolean(panel) && panel.isConnected && panel.dataset.expectedCctvId === cctv.id;
    })) {
        return;
    }

    // Use Wrapper
    let wrapper = panel.querySelector('.video-content-wrapper');
    if (!wrapper) {
        wrapper = document.createElement('div');
        wrapper.className = 'video-content-wrapper';
        panel.appendChild(wrapper);
    }

    // Fix 4: 새 카메라 시도마다 페일오버 세션을 새로 잰다.
    startFailoverSession(wrapper, cctv, { force: true });
    // Fix 5: 손으로 슬롯을 바꾼 경우만 새 의도로 시한을 다시 잰다.
    // 페일오버 전환은 같은 의도의 연장이라 앵커를 유지한다.
    if (attachOpts.newIntent) armFailoverIntentDeadline(wrapper, cctv);

    addRecentlyViewedCctv(cctv);
    if (!state.autoRetryCounts) state.autoRetryCounts = {};
    state.autoRetryCounts[cctv.id] = 0;
    cleanupVideo(wrapper);

    // Create new video element
    const video = createVideoElement(cctv);
    wrapper.appendChild(video);
    if (video.tagName === 'VIDEO') {
        video.dataset.activeCctvId = cctv.id;
        video.dataset.sourceIndex = '0';
        video._activeCctv = cctv;
    }
    const loadingCopy = getStreamLoadingCopy(cctv);
    const loadingIndicator = showStreamLoadingIndicator(wrapper, loadingCopy.title, loadingCopy.detail);
    bindStreamLoadingIndicator(wrapper, video, loadingIndicator);

    // Update panel data
    panel.dataset.cctvId = cctv.id;
    panel.dataset.expectedCctvId = cctv.id;
    panel.dataset.renderToken = String(state.videoGridRenderToken || 0);
    panel.dataset.cctvIndex = cctvIndex;
    scheduleVideoHealthProbe(panel, cctv, video);
    prepareManualRetryFallback(panel, cctv);

    // Update trigger with compact status dot instead of status text.
    renderSelectTrigger(panel, cctv, `CCTV ${cctvIndex + 1}`);

    // Update selected option
    const options = panel.querySelectorAll('.cctv-option');
    options.forEach((opt, i) => {
        opt.classList.toggle('selected', i === cctvIndex);
    });

    renderPanelHealthBadge(panel, cctv);
    updatePanelPinUi(panel, Number(panel.dataset.slotIndex || cctvIndex || 0), cctv);
    // Fix 3: 슬롯을 바꾸면 복원 기록도 그 슬롯에 맞게 고친다 (수동 선택·
    // 페일오버 전환 포함). 안 그러면 다음 재순위 때 바꾼 슬롯에 이전
    // 복원 카메라가 되살아난다.
    updateRestoredGridCctvForSlot(panel, cctv);
}

function togglePanelExpand(panel) {
    panel.classList.toggle('expanded');

    // Update layout for UTIC scaling
    setTimeout(updateUticLayout, 350); // Small delay for transition
}

function createVideoElement(cctv, sourceIndex = 0) {
    if (sourceIndex === 0 && cctv && !cctvHasUrl(cctv) && cctv._noUrl) {
        return createErrorPlaceholder({
            message: '이 카메라에는 실시간 영상 주소가 없습니다',
            detail: '다른 카메라를 선택해 주세요.',
            cctv
        });
    }
    if (sourceIndex === 0 && cctv && !cctvHasUrl(cctv) && cctv._urlAttempts === undefined && retryWithCameraUrl(cctv, () => refreshCameraPlayer(cctv))) {
        const ph = createErrorPlaceholder({
            message: '영상 주소를 준비하고 있습니다',
            detail: '잠시 후 자동으로 다시 연결합니다.',
            cctv
        });
        // Fix 2: "준비하고 있습니다" 표시는 재시도 버튼도, 타이머도 없어
        // 주소가 안 오면 무기한 멈췄다(스크린샷 1·2·3·5의 4패널 전부).
        // 정직한 상한을 둔다: 시간이 지나도 주소가 없으면 실패 상태로
        // 바꿔 재시도 버튼을 달고, 기존 자동 재시도·"다른 카메라 시도"
        // 단계로 이어지게 한다. 그 사이 주소가 도착했으면 실패 대신
        // 다시 그린다.
        const prepareTimer = setTimeout(() => {
            if (!ph.isConnected) return;
            const wrapper = ph.parentElement;
            if (!wrapper) return;
            if (cctvHasUrl(cctv)) {
                refreshCameraPlayer(cctv);
                return;
            }
            const failed = createErrorPlaceholder({
                message: '영상 주소를 받아오지 못했습니다',
                detail: '네트워크가 느리거나 영상 주소 제공이 지연되고 있습니다. 다시 시도하거나 다른 카메라를 골라 보세요.',
                cctv,
                retryFn: () => {
                    cctv._urlAttempts = undefined;
                    refreshCameraPlayer(cctv);
                }
            });
            wrapper.replaceChild(failed, ph);
        }, URL_PREPARE_TIMEOUT_MS);
        const prevCleanup = ph._cleanupTimers;
        ph._cleanupTimers = () => {
            clearTimeout(prepareTimer);
            if (typeof prevCleanup === 'function') prevCleanup();
        };
        return ph;
    }
    if (sourceIndex === 0 && isUnsupportedBrowserStream(cctv)) {
        // 예전에는 다른 카메라를 찾아 자동으로 바꿔 넣었다. 사용자가 고른 카메라를
        // 몰래 다른 카메라로 바꾸지 않도록 이 카메라의 사유를 그대로 보여 준다.
        // 다른 카메라 시도는 안내의 버튼(findAnotherNearbyCctv)을 누를 때만 돈다.
        return createErrorPlaceholder({
            message: '이 카메라는 원본 제공처가 구형 전용 플레이어만 지원합니다',
            detail: '현재 웹 앱에서는 바로 재생할 수 없습니다. 다른 카메라를 골라 보세요.',
            cctv
        });
    }

    // Determine URL based on sourceIndex
    // Index 0 = Main URL, Index 1+ = Backup URLs
    let url, type, selectedSource, selectedOriginalId;

    if (sourceIndex === 0) {
        url = cctv.directUrl || cctv.url;
        type = 'main';
        selectedSource = cctv.source || '';
        selectedOriginalId = cctv.original_id || '';

    } else {
        const backup = normalizeBackupEntry(cctv.backup_urls && cctv.backup_urls[sourceIndex - 1], cctv);
        if (backup) {
            url = backup.url;
            type = `backup-${sourceIndex}`;
            selectedSource = backup.source || cctv.source || '';
            selectedOriginalId = backup.original_id || backup.id || '';
        } else {
            console.warn(`No backup source found at index ${sourceIndex}`);
            return createErrorPlaceholder({
                message: '대체 소스를 찾지 못했습니다',
                detail: '대체 스트림 정보를 불러오지 못했습니다.',
                cctv
            });
        }
    }

    const originalPlaybackUrl = url;
    const shouldProxy = url && !url.includes(WORKER_PROXY_HOST) && !url.includes(`${PUBLIC_PROXY_HOST}/proxy`);
    const sourceFallbackId = selectedOriginalId || cctv.original_id || ((cctv.id || '').includes('_') ? cctv.id.split('_').pop() : cctv.id);
    const selectedCctvIp = getUrlParam(url, 'cctvip') || sourceFallbackId;
    const selectedCctvId = getUrlParam(url, 'cctvid') || cctv.id || sourceFallbackId;
    const selectedKind = getUrlParam(url, 'kind');
    const selectedJejuUticStreamId = selectedSource === 'UTIC' && selectedKind === 'K' && inferRegionKey(cctv) === 'JEJU'
        ? getUrlParam(url, 'id')
        : null;
    const genericProxyBase = isRawIpStreamUrl(url)
        ? `${PUBLIC_PROXY_BASE}/proxy`
        : `${WORKER_PROXY_BASE}/proxy`;

    if (selectedJejuUticStreamId) {
        url = `${JEJU_PROXY_BASE}?id=${encodeURIComponent(selectedJejuUticStreamId)}&_t=${Date.now()}`;
        selectedSource = 'JEJU';
        selectedOriginalId = selectedJejuUticStreamId;
    } else if (selectedSource === 'KBS' && selectedCctvIp) {
        url = `${KB_PROXY_BASE}?cctvip=${encodeURIComponent(selectedCctvIp)}&_t=${Date.now()}`;
    } else if ((selectedSource === 'NTIC' || selectedKind === 'Z3') && selectedCctvIp) {
        url = `${ORACLE_BASE}/utic?kind=Z3&cctvid=${encodeURIComponent(selectedCctvId)}&cctvip=${encodeURIComponent(selectedCctvIp)}&_t=${Date.now()}`;
    } else if (shouldProxy) {
        if (selectedSource === 'TRENDWORLD' || selectedSource === 'NOWJEJU' || selectedSource === 'HRFCO') {
            url = `${genericProxyBase}?url=${encodeURIComponent(url)}&_t=${Date.now()}`;
        } else if (selectedSource === 'JEJU') {
            const jejuStreamId = getUrlParam(url, 'id') || selectedOriginalId || sourceFallbackId;
            url = `${JEJU_PROXY_BASE}?id=${encodeURIComponent(jejuStreamId)}&_t=${Date.now()}`;
        } else if (selectedSource === 'UTIC' && selectedCctvIp && ['EE', 'EEE', 'KB'].includes(selectedKind)) {
            url = `${KB_PROXY_BASE}?cctvip=${encodeURIComponent(selectedCctvIp)}&_t=${Date.now()}`;
        }
    }

    const is43 = cctv.aspectRatio === '4:3';

    // Helper to trigger failover
    const triggerFailover = (wrapper) => {
        console.log(`[Failover] Stream failed for ${cctv.name} (Index ${sourceIndex}). Trying next...`);
        handleStreamFailover(wrapper, cctv, sourceIndex + 1);
    };

    // Handle Daejeon traffic-center MP4 snapshots directly instead of embedding the UTIC legacy frame.
    if (isDaejeonDirectMp4Candidate(cctv, url, selectedSource, selectedKind, selectedCctvIp, selectedOriginalId)) {
        const video = document.createElement('video');
        video.style.cssText = 'width:100%;height:100%;object-fit:cover;object-position:center center;';
        if (is43) video.dataset.aspectRatio = '4:3';

        const streamId = getDaejeonStreamId(cctv, url, selectedOriginalId);
        const mediaPath = getDaejeonMediaPath(url, selectedCctvIp, streamId);
        const getDaejeonUrl = (offsetMins) => {
            const now = new Date();
            const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
            const kst = new Date(utc + (9 * 60 * 60 * 1000));
            kst.setMinutes(kst.getMinutes() - offsetMins);
            const yyyy = kst.getFullYear();
            const mm = String(kst.getMonth() + 1).padStart(2, '0');
            const dd = String(kst.getDate()).padStart(2, '0');
            const hh = String(kst.getHours()).padStart(2, '0');
            const min = String(kst.getMinutes()).padStart(2, '0');
            const sec = '00';
            const timestamp = `${yyyy}${mm}${dd}.${hh}${min}${sec}`;
            return `https://tportal.daejeon.go.kr:37084/${mediaPath}/media/${streamId}/${streamId}_${timestamp}.000.mp4`;
        };

        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');

        // 파일은 정각 분에 불규칙하게 생기고 서버는 최근 2~3개만 남긴다. 가장 최근 것이
        // 25분 전인 카메라도 있어(2026-12-23 국내망 확인) 45분 전까지 찾는다. 없는 파일은 바로 404 다.
        const offsets = [...Array.from({ length: DAEJEON_MP4_SEARCH_MINUTES - 1 }, (_, i) => i + 2), 1];
        let attemptIndex = 0;
        let refreshCycle = 0;
        let candidateTimer = null;
        let refreshTimer = null;

        const clearCandidateTimer = () => {
            if (candidateTimer) {
                clearTimeout(candidateTimer);
                candidateTimer = null;
            }
        };

        const clearDaejeonTimers = () => {
            clearCandidateTimer();
            if (refreshTimer) {
                clearTimeout(refreshTimer);
                refreshTimer = null;
            }
        };

        const armCandidateTimer = () => {
            clearCandidateTimer();
            candidateTimer = setTimeout(() => {
                if (video.readyState >= 2) return;
                tryNextDaejeonUrl();
            }, 2800);
        };

        const tryNextDaejeonUrl = () => {
            clearDaejeonTimers();
            if (attemptIndex >= offsets.length) {
                if (!video.parentElement) return;
                if (refreshCycle < 1) {
                    refreshCycle += 1;
                    attemptIndex = 0;
                    refreshTimer = setTimeout(tryNextDaejeonUrl, 1200);
                    return;
                }
                triggerFailover(video.parentElement);
                return;
            }
            const offset = offsets[attemptIndex];
            attemptIndex += 1;
            video.dataset.allowTransientErrors = 'true';
            video.src = getDaejeonUrl(offset);
            video.load();
            armCandidateTimer();
            video.play().catch(() => {});
        };

        const markDaejeonPlayable = () => {
            delete video.dataset.allowTransientErrors;
            clearCandidateTimer();
        };

        video.addEventListener('loadeddata', markDaejeonPlayable);
        video.addEventListener('playing', markDaejeonPlayable);
        video.addEventListener('canplay', markDaejeonPlayable);
        video._daejeonCleanup = clearDaejeonTimers;
        video.onerror = tryNextDaejeonUrl;
        video.onended = () => {
            clearDaejeonTimers();
            attemptIndex = 0;
            refreshCycle = 0;
            refreshTimer = setTimeout(tryNextDaejeonUrl, 700);
        };
        tryNextDaejeonUrl();
        armVideoPlaybackWatchdog(video, cctv, () => triggerFailover(video.parentElement), {
            ignoreTransientErrors: true,
            startupTimeoutMs: STABLE_HLS_STARTUP_TIMEOUT_MS,
            stallTimeoutMs: DAEJEON_MP4_STALL_RECOVERY_MS,
            onStallRecovery: () => {
                clearDaejeonTimers();
                attemptIndex = 0;
                refreshCycle = 0;
                tryNextDaejeonUrl();
            }
        });
        return video;
    }

    // Handle Jeju streams explicitly
    if (cctv.source === 'JEJU' && sourceIndex === 0) {
        const video = document.createElement('video');
        video.style.cssText = 'width:100%;height:100%;object-fit:cover;object-position:center center;';
        if (is43) video.dataset.aspectRatio = '4:3';
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');

        // URL is already prepared at the beginning of the function
        const jejuUrl = url;

        ensureHls().then((Hls) => {
        if (Hls.isSupported()) {
            const hls = new Hls({
                enableWorker: true,
                lowLatencyMode: true,
                capLevelToPlayerSize: true,
                maxBufferLength: 30,
                maxMaxBufferLength: 60,
                fragLoadingTimeOut: 12000,
                manifestLoadingTimeOut: JEJU_PLAYBACK_STARTUP_TIMEOUT_MS,
                manifestLoadingMaxRetry: 2,
                manifestLoadingRetryDelay: 700,
                manifestLoadingMaxRetryTimeout: 5000,
                levelLoadingMaxRetry: 2,
                levelLoadingRetryDelay: 700,
                levelLoadingMaxRetryTimeout: 5000,
                fragLoadingMaxRetry: 2,
                fragLoadingRetryDelay: 700,
                fragLoadingMaxRetryTimeout: 4000,
                abrEwmaDefaultEstimate: _lastKnownBandwidth || 1500000,
            });
            hls.on(Hls.Events.FRAG_LOADED, function () {
                if (hls.bandwidthEstimate > 0) {
                    _lastKnownBandwidth = hls.bandwidthEstimate;
                }
            });
            hls.on(Hls.Events.MANIFEST_PARSED, function () {
                video.play().catch(() => {});
            });

            let recoveryAttempts = 0;
            hls.on(Hls.Events.ERROR, function (event, data) {
                if (!data.fatal) return;

                const statusCode = Number(data && data.response && (data.response.code || data.response.status));
                if (statusCode >= 400) {
                    triggerFailover(video.parentElement);
                    return;
                }

                const isNetworkError = data.type === Hls.ErrorTypes.NETWORK_ERROR;
                const isMediaError = data.type === Hls.ErrorTypes.MEDIA_ERROR;
                if ((isNetworkError || isMediaError) && recoveryAttempts < 2) {
                    recoveryAttempts += 1;
                    setTimeout(() => {
                        if (!video.parentElement) return;
                        if (isMediaError && typeof hls.recoverMediaError === 'function') {
                            hls.recoverMediaError();
                        }
                        hls.startLoad(-1);
                    }, Math.min(1000 * recoveryAttempts, 6000));
                    return;
                }
                triggerFailover(video.parentElement);
            });

            hls.attachMedia(video);
            bindHlsLiveCheck(hls, video);
            resolveJejuPlaybackUrl(jejuUrl)
                .then((resolvedUrl) => {
                    hls.loadSource(resolvedUrl);
                })
                .catch((error) => {
                    console.warn('[JEJU] Manifest resolve failed:', error);
                    triggerFailover(video.parentElement);
                });

            video.hls = hls;
        } else {
            video.src = jejuUrl;
            video.onerror = () => triggerFailover(video.parentElement);
        }
        }).catch(() => {
            video.src = jejuUrl;
            video.onerror = () => triggerFailover(video.parentElement);
        });
        armVideoPlaybackWatchdog(video, cctv, () => triggerFailover(video.parentElement), {
            startupTimeoutMs: JEJU_PLAYBACK_STARTUP_TIMEOUT_MS,
            stallTimeoutMs: PLAYBACK_STALL_TIMEOUT_MS
        });
        return video;
    }

    // EE kind cameras OR /kb proxy URLs: play full-size MP4 video via Korean server
    // directUrl in cctv_data.json is pre-set to /kb?cctvip=X for EE cameras
    if (url.includes('/kb?cctvip=') || (url.includes('kind=EE') && url.includes('cctvip='))) {
        let kbUrl = url;
        const cctvipMatch = url.match(/[?&]cctvip=(\d+)/);
        if (cctvipMatch) {
            kbUrl = `${KB_PROXY_BASE}?cctvip=${cctvipMatch[1]}`;
        }
        if (!kbUrl.includes('_t=')) kbUrl += `&_t=${Date.now()}`;
        const video = document.createElement('video');
        video.style.cssText = 'width:100%;height:100%;object-fit:cover;object-position:center center;';
        if (is43) video.dataset.aspectRatio = '4:3';
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        const shouldUseKbsHls = selectedSource === 'KBS' || selectedKind === 'KB' || cctv.source === 'KBS';
        const startKbNative = () => {
            video.src = kbUrl;
            video.onerror = () => triggerFailover(video.parentElement);
        };
        if (shouldUseKbsHls) {
            ensureHls().then((Hls) => {
            if (!Hls.isSupported()) { startKbNative(); return; }
            const hls = new Hls({
                enableWorker: true,
                lowLatencyMode: false,
                manifestLoadingMaxRetry: 2,
                levelLoadingMaxRetry: 2,
                fragLoadingMaxRetry: 2,
                abrEwmaDefaultEstimate: _lastKnownBandwidth || 1500000,
            });
            hls.on(Hls.Events.FRAG_LOADED, function () {
                if (hls.bandwidthEstimate > 0) {
                    _lastKnownBandwidth = hls.bandwidthEstimate;
                }
            });
            hls.on(Hls.Events.MANIFEST_PARSED, function () {
                video.play().catch(() => {});
            });
            hls.on(Hls.Events.ERROR, function (event, data) {
                if (data && data.fatal) {
                    triggerFailover(video.parentElement);
                }
            });
            hls.attachMedia(video);
            bindHlsLiveCheck(hls, video);
            hls.loadSource(kbUrl);
            video.hls = hls;
            }).catch(startKbNative);
        } else {
            startKbNative();
        }
        armVideoPlaybackWatchdog(video, cctv, () => triggerFailover(video.parentElement));
        return video;
    }

    const isHls = url.includes('.m3u8');
    const isMp4 = url.includes('.mp4');
    const isUtic = url.includes('utic.go.kr')
        || url.includes('openDataCctvStream')
        || (selectedKind === 'Z3' && url.includes('/utic?'));
    const isItsEmbed = url.includes('its.gn.go.kr/popup') || url.includes('gangneung_player.html') || url.includes('hrfco.go.kr');
    const isSecureStream = url.includes('cctvsec.ktict.co.kr');
    const isProxy = url.includes('cctv-proxy-hoon-001.fly.dev')
        || url.includes(WORKER_PROXY_HOST)
        || url.includes(`${PUBLIC_PROXY_HOST}/proxy`);
    const isKnownHlsSource = ['NOWJEJU', 'TRENDWORLD', 'JEJU', 'HRFCO'].includes(selectedSource);
    const isYouTube = url.includes('youtube.com') || url.includes('youtu.be');
    const isGits = selectedSource === 'GITS';

    // YouTube Handling
    if (isYouTube) {
        let videoId = null;
        if (url.includes('v=')) {
            videoId = url.split('v=')[1].split('&')[0];
        } else if (url.includes('youtu.be/')) {
            videoId = url.split('youtu.be/')[1].split('?')[0];
        }

        if (videoId) {
            const iframe = document.createElement('iframe');
            const embedParams = new URLSearchParams({
                autoplay: '1', mute: '1', playsinline: '1', controls: '0',
                rel: '0', modestbranding: '1', enablejsapi: '1',
                origin: window.location.origin
            });
            iframe.src = `https://www.youtube.com/embed/${videoId}?${embedParams}`;
            iframe.className = 'youtube-iframe';
            iframe.dataset.youtubeVideoId = videoId;
            iframe.style.cssText = 'width:100%;height:100%;object-fit:cover;object-position:center center;border:none;display:block;';
            iframe.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture';
            iframe.referrerPolicy = 'strict-origin-when-cross-origin';
            iframe.allowFullscreen = true;
            attachYouTubePlaybackError(iframe, cctv, triggerFailover);
            return iframe;
        }
    }

    // GITS: resolve through the same Oracle endpoint used by health checks.
    if (isGits && getGitsCameraId(cctv, originalPlaybackUrl)) {
        const video = document.createElement('video');
        video.style.cssText = 'width:100%;height:100%;object-fit:cover;object-position:center center;';
        if (is43) video.dataset.aspectRatio = '4:3';
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');

        const gitsId = getGitsCameraId(cctv, originalPlaybackUrl);
        // Use the same origin and resolver that the canary validates. The
        // legacy Fly relay could deliver an initial playlist then fail during
        // segment loading, causing visible camera hopping in the 4-up grid.
        const gitsUrl = `${PUBLIC_PROXY_BASE}/gits?id=${encodeURIComponent(gitsId)}&_t=${Date.now()}`;
        let gitsWorkerTried = false;
        let gitsStandbyTried = false;
        // Some GITS cameras (koroad 등) publish a 30s MP4 clip instead of HLS.
        // hls.js cannot play it, so hand it to <video> as soon as the response
        // headers identify it. The clip is not live: loop it and re-resolve
        // periodically so a newer one replaces it.
        const playGitsClip = (hls, resolverUrl) => {
            if (video.hls !== hls) return;
            video.hls = null;
            hls.destroy();
            clearInterval(video._gitsClipTimer);
            video.loop = true;
            video.src = resolverUrl;
            video.play().catch(() => {});
            video._gitsClipTimer = setInterval(() => {
                if (!video.isConnected || !video.loop) {
                    clearInterval(video._gitsClipTimer);
                    return;
                }
                if (document.hidden) return;
                video.src = resolverUrl.replace(/([?&]_t=)\d+/, `$1${Date.now()}`);
                video.play().catch(() => {});
            }, GITS_CLIP_REFRESH_MS);
        };
        const startGitsHls = (streamUrl) => {
            clearInterval(video._gitsClipTimer);
            video.loop = false;
            if (video.hls) {
                video.hls.destroy();
                video.hls = null;
            }
            const startGitsNative = () => {
                if (!video.parentElement) return;
                video.src = streamUrl;
                video.onerror = failGits;
            };
            ensureHls().then((Hls) => {
            if (!video.parentElement || !Hls.isSupported()) { startGitsNative(); return; }
            const hls = new Hls({
                enableWorker: true,
                lowLatencyMode: true,
                capLevelToPlayerSize: true,
                manifestLoadingTimeOut: 12000,
                manifestLoadingMaxRetry: 2,
                levelLoadingMaxRetry: 2,
                fragLoadingMaxRetry: 2,
                abrEwmaDefaultEstimate: _lastKnownBandwidth || 1500000,
                xhrSetup: (xhr) => {
                    xhr.addEventListener('readystatechange', () => {
                        if (xhr.readyState !== 2 || xhr.status !== 200) return;
                        if (/^video\/mp4/i.test(xhr.getResponseHeader('Content-Type') || '')) {
                            playGitsClip(hls, streamUrl);
                        }
                    });
                },
            });
            hls.on(Hls.Events.FRAG_LOADED, function () {
                if (hls.bandwidthEstimate > 0) {
                    _lastKnownBandwidth = hls.bandwidthEstimate;
                }
            });
            hls.on(Hls.Events.MANIFEST_PARSED, function () {
                video.play().catch(() => {});
            });
            hls.on(Hls.Events.ERROR, function (event, data) {
                if (data && (data.fatal || data.type === Hls.ErrorTypes.MEDIA_ERROR) && video.hls === hls) {
                    video.hls = null;
                    hls.destroy();
                    failGits();
                }
            });
            video.hls = hls;
            hls.attachMedia(video);
            bindHlsLiveCheck(hls, video);
            hls.loadSource(streamUrl);
            }).catch(startGitsNative);
        };
        const failGits = async (reason) => {
            if (!gitsStandbyTried && video.parentElement) {
                gitsStandbyTried = true;
                try {
                    const standby = await fetchWithDeadline(`${GITS_PROXY_BASE}/gits?id=${encodeURIComponent(gitsId)}&_t=${Date.now()}`, Z3_RESOLVER_TIMEOUT_MS);
                    if (!standby.ok) throw new Error(`standby GITS resolver HTTP ${standby.status}`);
                    if (!video.parentElement) return;
                    startGitsHls(standby.url);
                    // A watchdog-triggered failure has already disarmed the watchdog.
                    if (typeof reason === 'string') armVideoPlaybackWatchdog(video, cctv, failGits);
                    return;
                } catch (error) {
                    console.warn('[GITS] Fly standby failed:', error);
                }
            }
            if (!gitsWorkerTried && video.parentElement) {
                gitsWorkerTried = true;
                try {
                    const workerResp = await fetch(`${WORKER_PROXY_BASE}/gits?id=${encodeURIComponent(gitsId)}&_t=${Date.now()}`, { cache: 'no-store' });
                    if (!workerResp.ok) throw new Error(`worker GITS resolver HTTP ${workerResp.status}`);
                    const fallbackUrl = (await workerResp.text()).trim();
                    if (!/^https?:\/\//i.test(fallbackUrl)) throw new Error('worker GITS resolver returned no stream URL');
                    if (video.parentElement) {
                        startGitsHls(fallbackUrl);
                        return;
                    }
                } catch (error) {
                    console.warn('[GITS] Worker fallback failed:', error);
                }
            }
            if (video.parentElement) triggerFailover(video.parentElement);
        };

        video.onended = failGits;
        startGitsHls(gitsUrl);
        armVideoPlaybackWatchdog(video, cctv, failGits);

        return video;
    }

    // MP4 / Native (non-GITS)
    if (isMp4) {
        const video = document.createElement('video');
        video.style.cssText = 'width:100%;height:100%;object-fit:cover;object-position:center center;';
        if (is43) video.dataset.aspectRatio = '4:3';
        video.src = url;
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');

        video.onerror = () => triggerFailover(video.parentElement);
        armVideoPlaybackWatchdog(video, cctv, () => triggerFailover(video.parentElement));
        return video;
    }

    // UTIC Portal - play natively via worker/oracle resolver.
    // Z3 kind: resolve from the Oracle-served fresh cache first, then fall back to
    // direct token and Oracle resolver paths. Other kinds use the UTIC resolver.
    if (isUtic) {
        const video = document.createElement('video');
        video.style.cssText = 'width:100%;height:100%;object-fit:cover;object-position:center center;';
        if (is43) video.dataset.aspectRatio = '4:3';
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');

        // Fix 3: 이 분기만 워치독이 없었다. 리졸버 fetch가 끝나야 src가
        // 생기는데, kind=O 등 비-Z3 경로는 fetch에 타임아웃도 없어
        // 리졸버가 멈추면 "대체 영상 연결 중" 표시가 무기한 남았다
        // (역곡고가사거리 L030031). 다른 분기와 같은 시작 타임아웃으로
        // 프레임이 없으면 페일오버로 넘긴다.
        armVideoPlaybackWatchdog(video, cctv, () => triggerFailover(video.parentElement));

        const uticSourceUrl = originalPlaybackUrl || url;
        const isZ3 = selectedKind === 'Z3' || uticSourceUrl.includes('kind=Z3') || url.includes('kind=Z3');
        const cctvipMatch = uticSourceUrl.match(/[?&]cctvip=(\d+)/) || url.match(/[?&]cctvip=(\d+)/);
        const z3CctvIp = isZ3 && cctvipMatch ? cctvipMatch[1] : null;

        (async () => {
            let streamUrl = null;

            try {
                if (isZ3 && z3CctvIp) {
                    // Z3 strategy 1: ask the resolver for a new HLS session for
                    // this camera. The signed HLS URL lasts only a few minutes,
                    // so a catalog snapshot must never be the primary path.
                    try {
                        let uticSearch = '';
                        try { uticSearch = new URL(uticSourceUrl).search.substring(1); } catch (_) {
                            try { uticSearch = new URL(url).search.substring(1); } catch (_) {}
                        }
                        if (!uticSearch) throw new Error('missing Z3 camera parameters');

                        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
                        const timeoutId = controller
                            ? window.setTimeout(() => controller.abort(), Z3_RESOLVER_TIMEOUT_MS)
                            : null;
                        const resolverUrl = `${PUBLIC_PROXY_BASE}/utic?${uticSearch}&_t=${Date.now()}`;
                        try {
                            const response = await fetch(resolverUrl, {
                                cache: 'no-store',
                                redirect: 'follow',
                                signal: controller?.signal
                            });
                            if (!response.ok || !response.url || !response.url.startsWith('http')) {
                                throw new Error(`resolver HTTP ${response.status}`);
                            }
                            streamUrl = response.url;
                            console.log(`[Z3] Resolved ${z3CctvIp} with a fresh server session`);
                        } finally {
                            if (timeoutId !== null) window.clearTimeout(timeoutId);
                        }
                    } catch(e2) { console.warn('[Z3] 전략1 실패:', e2); }

                    // Z3 strategy 1b: the Fly standby resolves independently, so an
                    // Oracle outage or stall must not take every Z3 camera down.
                    if (!streamUrl) {
                        try {
                            const standbyUrl = `${GITS_PROXY_BASE}/utic?kind=Z3&cctvid=${encodeURIComponent(selectedCctvId)}&cctvip=${encodeURIComponent(z3CctvIp)}&_t=${Date.now()}`;
                            const response = await fetchWithDeadline(standbyUrl, Z3_RESOLVER_TIMEOUT_MS);
                            if (!response.ok) throw new Error(`standby resolver HTTP ${response.status}`);
                            streamUrl = response.url;
                        } catch (error) { console.warn('[Z3] Fly 예비 경로 실패:', error); }
                    }

                    // Z3 strategy 2: use the refreshed appUrl catalog through the
                    // worker when the resolver is temporarily unavailable.
                    if (!streamUrl) {
                        try {
                            const cacheWorkerUrl = await getZ3StreamUrl(z3CctvIp);
                            if (cacheWorkerUrl) {
                                const z3Resp = await fetch(
                                    cacheWorkerUrl,
                                    { cache: 'no-store' }
                                );
                                if (z3Resp.ok) {
                                    const text = (await z3Resp.text()).trim();
                                    if (text && text.startsWith('http')) {
                                        streamUrl = text;
                                        console.log(`[Z3] Resolved ${z3CctvIp} through ${z3CacheSource} fallback`);
                                    }
                                }
                            }
                        } catch(e2) { console.warn('[Z3] 전략2 실패:', e2); }
                    }

                    // Z3 strategy 3: retain the redirect endpoint as a last-resort
                    // media URL for older browsers that reject the probe request.
                    if (!streamUrl) {
                        try {
                            let uticSearch = '';
                            try { uticSearch = new URL(uticSourceUrl).search.substring(1); } catch(e3) {
                                try { uticSearch = new URL(url).search.substring(1); } catch(e4) {}
                            }
                            if (uticSearch) streamUrl = `${ORACLE_BASE}/utic?${uticSearch}&_t=${Date.now()}`;
                        } catch(e2) { console.warn('[Z3] 전략3 실패:', e2); }
                    }

                    if (!streamUrl) throw new Error('z3 all strategies failed');
                    streamUrl = normalizeResolvedZ3StreamUrl(streamUrl);
                } else {
                    // Non-Z3 UTIC: fetch from JSP via CF Worker /utic
                    // Fix 3: 이 fetch에는 타임아웃이 없어 Worker/UTIC JSP가
                    // 멈추면 스트림 해석 자체가 영원히 안 끝났다. Z3 전략 1과
                    // 같은 6.5초 상한을 둬 실패로 떨어뜨리고 페일오버로
                    // 이어지게 한다. 본문 읽기까지 같은 상한 안에 둔다.
                    let uticSearch = '';
                    try { uticSearch = new URL(url).search.substring(1); } catch(e) {}
                    const workerUrl = `${WORKER_PROXY_BASE}/utic?${uticSearch}&_t=${Date.now()}`;
                    const uticController = typeof AbortController !== 'undefined' ? new AbortController() : null;
                    const uticTimeoutId = uticController
                        ? window.setTimeout(() => uticController.abort(), Z3_RESOLVER_TIMEOUT_MS)
                        : null;
                    try {
                        let resp;
                        try {
                            resp = await fetch(workerUrl, { redirect: 'follow', signal: uticController?.signal });
                            if (!resp.ok) throw new Error('utic ' + resp.status);
                        } catch (workerError) {
                            resp = await fetch(`${PUBLIC_PROXY_BASE}/utic?${uticSearch}&_t=${Date.now()}`, { redirect: 'follow' });
                            if (!resp.ok) throw workerError;
                        }
                        const body = (await resp.text()).trim();
                        streamUrl = body.startsWith('http') ? body : resp.url;
                        if (!streamUrl || !streamUrl.startsWith('http')) throw new Error('bad url');
                    } finally {
                        if (uticTimeoutId !== null) window.clearTimeout(uticTimeoutId);
                    }
                }

                if (!video.parentElement) return;

                let Hls = null;
                try { Hls = await ensureHls(); } catch (hlsLoadError) { console.warn('[UTIC] hls.js load failed:', hlsLoadError); }
                if (Hls && Hls.isSupported()) {
                    const hls = new Hls({
                        enableWorker: true,
                        lowLatencyMode: true,
                        capLevelToPlayerSize: true,
                        maxBufferLength: 30,
                        maxMaxBufferLength: 60,
                        // Z3 매니페스트는 Oracle 프록시 경유로 RTT 변동이 큼 — 1회 재시도는 첫 패스 일시
                        // 실패에 너무 가혹. 9s→15s, retry 1→2 로 완화해 부팅 직후 cold-start 흡수.
                        fragLoadingTimeOut: isZ3 ? 18000 : 30000,
                        manifestLoadingTimeOut: isZ3 ? 15000 : 15000,
                        manifestLoadingMaxRetry: isZ3 ? 2 : 2,
                        levelLoadingMaxRetry: isZ3 ? 2 : 2,
                        fragLoadingMaxRetry: isZ3 ? 3 : 4,
                        abrEwmaDefaultEstimate: _lastKnownBandwidth || 1500000,
                    });
                    hls.on(Hls.Events.FRAG_LOADED, function () {
                        if (hls.bandwidthEstimate > 0) {
                            _lastKnownBandwidth = hls.bandwidthEstimate;
                        }
                    });
                    hls.loadSource(streamUrl);
                    hls.attachMedia(video);
                    bindHlsLiveCheck(hls, video);
                    let z3RetryCount = 0;
                    const refreshZ3Session = async () => {
                        if (!z3CctvIp || !video.parentElement) return false;
                        try {
                            // A Z3 appUrl can resolve while the first live segment is still
                            // rotating. Re-resolve it here to get a new Nimble session instead
                            // of repeatedly requesting a segment from the failed session.
                            const resolverUrl = await getZ3StreamUrl(z3CctvIp);
                            if (!resolverUrl) return false;
                            const response = await fetch(resolverUrl, { cache: 'no-store' });
                            const refreshedUrl = response.ok ? (await response.text()).trim() : '';
                            if (!refreshedUrl.startsWith('http')) return false;
                            streamUrl = normalizeResolvedZ3StreamUrl(refreshedUrl);
                            hls.stopLoad();
                            hls.loadSource(streamUrl);
                            hls.startLoad(-1);
                            console.log(`[UTIC Z3] Refreshed HLS session for ${z3CctvIp}.`);
                            return true;
                        } catch (error) {
                            console.warn('[UTIC Z3] HLS session refresh failed:', error);
                            return false;
                        }
                    };
                    hls.on(Hls.Events.ERROR, function(ev, data) {
                        if (data.fatal) {
                            if ((data.type === Hls.ErrorTypes.NETWORK_ERROR || data.type === Hls.ErrorTypes.MEDIA_ERROR) && z3RetryCount < 3) {
                                z3RetryCount++;
                                console.log(`[UTIC Z3] Self-healing retry for fatal error (${z3RetryCount}/3)...`);
                                setTimeout(async () => {
                                    if (!video.parentElement) return;
                                    if (data.type === Hls.ErrorTypes.NETWORK_ERROR && await refreshZ3Session()) return;
                                    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && typeof hls.recoverMediaError === 'function') {
                                        hls.recoverMediaError();
                                    }
                                    hls.startLoad(-1);
                                }, 900 * z3RetryCount);
                                return;
                            }
                            hls.destroy();
                            if (video.parentElement) fallbackToDirectAlternative(video.parentElement);
                        }
                    });
                    video.hls = hls;
                } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
                    video.src = streamUrl;
                    video.onerror = () => { if (video.parentElement) fallbackToDirectAlternative(video.parentElement); };
                } else {
                    if (video.parentElement) fallbackToDirectAlternative(video.parentElement);
                }
            } catch(e) {
                console.error('[UTIC] Stream resolve failed:', e);
                if (video.parentElement) fallbackToDirectAlternative(video.parentElement);
            }

            function fallbackToDirectAlternative(wrapper) {
                triggerFailover(wrapper);
            }
        })();

        return video;
    }

    // ITS Popup embeds (gangneung, hrfco etc.) - keep as iframe
    if (isItsEmbed) {
        const iframe = document.createElement('iframe');
        iframe.src = url;
        iframe.className = 'utic-iframe';
        iframe.style.cssText = 'width:100%;height:100%;border:none;display:block;';
        iframe.allow = 'autoplay; fullscreen';
        iframe.scrolling = 'no';
        iframe.setAttribute('allowfullscreen', '');
        if (is43) iframe.dataset.aspectRatio = '4:3';
        return iframe;
    }

    // HLS streams (Hls.js) — hls.js 는 이 재생이 실제로 시작될 때만 불러온다(ensureHls).
    if (isHls || isSecureStream || isProxy || isKnownHlsSource) {
        const video = document.createElement('video');
        video.style.cssText = 'width:100%;height:100%;object-fit:cover;object-position:center center;';
        if (is43) video.dataset.aspectRatio = '4:3';
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');

        const startNativeHls = () => {
            video.src = url;
            video.onerror = () => triggerFailover(video.parentElement);
            armVideoPlaybackWatchdog(video, cctv, () => triggerFailover(video.parentElement));
        };

        ensureHls().then((Hls) => {
        if (!video.parentElement || !Hls.isSupported()) { startNativeHls(); return; }
        const isJejuHlsSource = selectedSource === 'JEJU';
        const failFastHlsSource = ['JEJU', 'NOWJEJU'].includes(selectedSource);
        const hlsStartupTimeoutMs = getPlaybackStartupTimeoutMs(cctv, selectedSource, url);
        const hlsStallTimeoutMs = failFastHlsSource ? PLAYBACK_STALL_TIMEOUT_MS : STABLE_HLS_STALL_TIMEOUT_MS;
        const hls = new Hls({
            enableWorker: true,
            lowLatencyMode: true,
            capLevelToPlayerSize: true,
            maxBufferLength: 30,
            maxMaxBufferLength: 60,
            fragLoadingTimeOut: isJejuHlsSource ? JEJU_PLAYBACK_STARTUP_TIMEOUT_MS : (failFastHlsSource ? 12000 : 30000),
            manifestLoadingTimeOut: isJejuHlsSource ? JEJU_PLAYBACK_STARTUP_TIMEOUT_MS : (failFastHlsSource ? 10000 : 15000),
            manifestLoadingMaxRetry: isJejuHlsSource ? 2 : (failFastHlsSource ? 1 : 8),
            manifestLoadingRetryDelay: 700,
            manifestLoadingMaxRetryTimeout: isJejuHlsSource ? 5000 : (failFastHlsSource ? 3000 : 8000),
            levelLoadingMaxRetry: isJejuHlsSource ? 2 : (failFastHlsSource ? 1 : 8),
            levelLoadingRetryDelay: 700,
            levelLoadingMaxRetryTimeout: isJejuHlsSource ? 5000 : (failFastHlsSource ? 3000 : 8000),
            fragLoadingMaxRetry: failFastHlsSource ? 2 : 8,
            fragLoadingRetryDelay: 700,
            fragLoadingMaxRetryTimeout: failFastHlsSource ? 4000 : 8000,
            maxBufferSize: 30 * 1000 * 1000,
            abrEwmaDefaultEstimate: _lastKnownBandwidth || 1500000,
        });

        hls.on(Hls.Events.FRAG_LOADED, function () {
            if (hls.bandwidthEstimate > 0) {
                _lastKnownBandwidth = hls.bandwidthEstimate;
            }
        });

        hls.on(Hls.Events.MANIFEST_PARSED, function () {
            video.play().catch(() => {});
        });

        let hlsFailoverTriggered = false;
        let hlsStartupTimer = null;
        let recoveryAttempts = 0;
        const failoverFromHls = () => {
            if (hlsFailoverTriggered) return;
            hlsFailoverTriggered = true;
            const wrapper = video.parentElement;
            if (hlsStartupTimer) {
                clearTimeout(hlsStartupTimer);
                hlsStartupTimer = null;
            }
            hls.destroy();
            triggerFailover(wrapper);
        };

        if (selectedSource === 'NOWJEJU') {
            hlsStartupTimer = setTimeout(() => {
                if (video.readyState < 2) {
                    failoverFromHls();
                }
            }, 7000);
            video.addEventListener('loadeddata', () => {
                if (hlsStartupTimer) {
                    clearTimeout(hlsStartupTimer);
                    hlsStartupTimer = null;
                }
            }, { once: true });
        }

        hls.on(Hls.Events.ERROR, function (event, data) {
            const statusCode = Number(data && data.response && (data.response.code || data.response.status));
            const shouldFailFast = ['JEJU', 'NOWJEJU'].includes(selectedSource) && statusCode >= 400;
            const isJejuHls = selectedSource === 'JEJU';
            const isRecoverable = data.type === Hls.ErrorTypes.NETWORK_ERROR || data.type === Hls.ErrorTypes.MEDIA_ERROR;

            if (shouldFailFast) {
                failoverFromHls();
                return;
            }

            if (data.fatal && isRecoverable && recoveryAttempts < (isJejuHls ? 2 : 3)) {
                recoveryAttempts += 1;
                setTimeout(() => {
                    if (!video.parentElement) return;
                    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && typeof hls.recoverMediaError === 'function') {
                        hls.recoverMediaError();
                    }
                    hls.startLoad(-1);
                }, Math.min(1000 * recoveryAttempts, 6000));
                return;
            }

            if (data.fatal || shouldFailFast) {
                failoverFromHls();
            }
        });

        hls.attachMedia(video);
        const loadHlsSource = (sourceUrl) => {
            if (hlsFailoverTriggered) return;
            hls.loadSource(sourceUrl);
        };
        if (isJejuHlsSource) {
            resolveJejuPlaybackUrl(url)
                .then(loadHlsSource)
                .catch((error) => {
                    console.warn('[JEJU] Manifest resolve failed:', error);
                    failoverFromHls();
                });
        } else {
            loadHlsSource(url);
        }

        video.hls = hls;
        armVideoPlaybackWatchdog(video, cctv, () => triggerFailover(video.parentElement), {
            startupTimeoutMs: hlsStartupTimeoutMs,
            stallTimeoutMs: hlsStallTimeoutMs
        });
        }).catch(startNativeHls);
        return video;
    }

    // Native HLS (Safari)
    const video = document.createElement('video');
    video.style.cssText = 'width:100%;height:100%;object-fit:cover;object-position:center center;';
    if (is43) video.dataset.aspectRatio = '4:3';
    video.src = url;
    video.muted = true;
    video.autoplay = true;
    video.playsInline = true;

    video.onerror = () => triggerFailover(video.parentElement);
    armVideoPlaybackWatchdog(video, cctv, () => triggerFailover(video.parentElement));

    return video;
}

function toBackupEntry(cctv, item) {
    return {
        id: item.id,
        source: item.source,
        url: item.directUrl || item.url,
        name: item.name,
        original_id: item.original_id,
        lat: item.lat,
        lng: item.lng,
        distance: getDistance(cctv.lat, cctv.lng, item.lat, item.lng)
    };
}

// Other providers' feeds of the very same intersection: same normalized name
// within ~80m. Most GITS/UTIC cameras ship with no backup_urls at all, so
// without this a playback failure jumped straight to a different place even
// when another provider streams the same view (4.6k such cameras nationwide).
function findSameSceneBackups(cctv, knownUrls) {
    const sceneName = normalizeCctvSceneName(cctv.name);
    const lat = Number(cctv.lat);
    const lng = Number(cctv.lng);
    if (sceneName.length < 2 || !Number.isFinite(lat) || !Number.isFinite(lng) || !Array.isArray(state.cctvData)) {
        return [];
    }
    // Cheap degree box (~111m) before the name and haversine checks.
    const latSpan = 0.001;
    const lngSpan = 0.001 / Math.max(0.2, Math.cos(lat * Math.PI / 180));
    return state.cctvData
        .filter(item => item && item.id !== cctv.id
            && Math.abs(Number(item.lat) - lat) <= latSpan
            && Math.abs(Number(item.lng) - lng) <= lngSpan)
        .filter(item => normalizeCctvSceneName(item.name) === sceneName && !isUnsupportedBrowserStream(item))
        .map(item => ({ item, distance: getDistance(lat, lng, item.lat, item.lng) }))
        .filter(({ item, distance }) => Number.isFinite(distance) && distance <= SAME_SCENE_BACKUP_RADIUS_KM
            && (item.directUrl || item.url) && !knownUrls.has(item.directUrl || item.url))
        .sort((a, b) => a.distance - b.distance)
        .map(({ item }) => toBackupEntry(cctv, item));
}

function ensureDynamicBackups(cctv) {
    if (!cctv || cctv._dynamicFallbacksAdded) return;

    const backupUrls = Array.isArray(cctv.backup_urls)
        ? cctv.backup_urls.map(item => normalizeBackupEntry(item, cctv)).filter(Boolean)
        : [];
    const knownUrls = new Set([cctv.directUrl, cctv.url, ...backupUrls.map(item => item && item.url)].filter(Boolean));

    // Same view first, for every source; only then a different nearby camera.
    const sameSceneBackups = findSameSceneBackups(cctv, knownUrls);
    sameSceneBackups.forEach(item => knownUrls.add(item.url));

    const backupSource = isJejuUticProxyable(cctv) ? 'JEJU' : cctv.source;
    let nearbyBackups = [];
    if (['JEJU', 'NOWJEJU', 'TRENDWORLD'].includes(backupSource) && Number.isFinite(Number(cctv.lat)) && Number.isFinite(Number(cctv.lng))) {
        const jejuStatus = state.regionHealth.JEJU?.status || '';
        const jejuIsUnstable = ['DEGRADED', 'DOWN'].includes(jejuStatus);
        const preferredSources = backupSource === 'JEJU' && jejuIsUnstable
            ? ['NOWJEJU', 'TRENDWORLD', 'JEJU', 'GITS']
            : ['JEJU', 'NOWJEJU', 'TRENDWORLD', 'GITS'];

        const nearbyBackupCandidates = state.cctvData
            .filter(item => item && item.id !== cctv.id && preferredSources.includes(item.source))
            .filter(item => !isUnsupportedBrowserStream(item))
            .map(item => ({
                item,
                distance: getDistance(cctv.lat, cctv.lng, item.lat, item.lng)
            }))
            .filter(({ item, distance }) => Number.isFinite(distance) && distance <= DYNAMIC_BACKUP_RADIUS_KM && (item.directUrl || item.url) && !knownUrls.has(item.directUrl || item.url))
            .sort((a, b) => {
                const sourceDelta = preferredSources.indexOf(a.item.source) - preferredSources.indexOf(b.item.source);
                const sameSpotDelta = Number(a.distance > 0.25) - Number(b.distance > 0.25);
                return sameSpotDelta || sourceDelta || a.distance - b.distance;
            });
        const rotation = backupSource === 'JEJU' && nearbyBackupCandidates.length > 1
            ? getStableModulo(cctv.id || cctv.name, Math.min(nearbyBackupCandidates.length, 5))
            : 0;
        const rotatedBackupCandidates = nearbyBackupCandidates
            .slice(rotation)
            .concat(nearbyBackupCandidates.slice(0, rotation));
        nearbyBackups = rotatedBackupCandidates
            .slice(0, 5)
            .map(({ item }) => toBackupEntry(cctv, item));
    }

    cctv.backup_urls = backupUrls.concat(sameSceneBackups, nearbyBackups);
    cctv._dynamicFallbacksAdded = true;
}

function normalizeBackupEntry(backup, cctv) {
    if (!backup) return null;
    if (typeof backup === 'string') {
        return {
            source: cctv?.source || '',
            url: backup,
            name: cctv?.name || '대체 영상'
        };
    }
    if (!backup.url) return null;
    return backup;
}

function getActiveStreamCctv(cctv, sourceIndex) {
    if (!cctv || sourceIndex === 0) return cctv;

    const backup = normalizeBackupEntry(cctv.backup_urls && cctv.backup_urls[sourceIndex - 1], cctv);
    if (!backup) return cctv;

    const matched = backup.id ? findCctvById(backup.id) : null;
    const display = {
        ...(matched || cctv),
        source: backup.source || matched?.source || cctv.source,
        name: backup.name || matched?.name || cctv.name,
        id: backup.id || matched?.id || cctv.id,
        original_id: backup.original_id || matched?.original_id || cctv.original_id
    };

    if (Number.isFinite(Number(display.lat)) && Number.isFinite(Number(display.lng))) {
        display.distance = getDistance(state.center.lat, state.center.lng, display.lat, display.lng);
    } else if (Number.isFinite(Number(backup.distance))) {
        display.distance = Number(backup.distance);
    } else {
        display.distance = cctv.distance;
    }

    display._health = matched ? getCameraHealthMeta(matched) : getCameraHealthMeta(display);
    return display;
}

// Fix 4: 페일오버 세션 상한 — 시도마다 12초씩 더해지면 한 카메라에서
// 60초 넘게 "대체 영상 연결 중"만 보인다. 첫 시도 시작부터 잰 세션
// 시한(18초, 제주 24초)을 넘기면 더는 백업·재시도·다른 카메라로
// 자동 이동하지 않고 정직한 실패 상태를 보여준다. 세션 타이머가
// 상한을 강제하므로, 워치독이 무력화되는 경로(프레임이 잠깐 잡혀
// hasStarted가 된 뒤 멈춤, Hls 자체 재시도 루프)에서도 시한 안에
// 실패 상태가 뜬다. 정상 재생이 시작되면 markHealthy가 세션을 지워,
// 나중에 같은 카메라가 멈추면 새 세션으로 다시 잰다.
function getFailoverSessionDeadlineMs(cctv) {
    return (cctv?.source === 'JEJU' || inferRegionKey(cctv) === 'JEJU')
        ? FAILOVER_SESSION_DEADLINE_JEJU_MS
        : FAILOVER_SESSION_DEADLINE_MS;
}

function getFailoverSession(wrapper) {
    return wrapper ? wrapper._failoverSession || null : null;
}

function clearFailoverSession(wrapper) {
    if (!wrapper || !wrapper._failoverSession) return;
    if (wrapper._failoverSession.timer) clearTimeout(wrapper._failoverSession.timer);
    wrapper._failoverSession = null;
}

function isFailoverSessionExpired(wrapper, cctv) {
    const session = getFailoverSession(wrapper);
    if (session) {
        if (!session.cctvId || !cctv?.id || session.cctvId === cctv.id) {
            if (Date.now() - session.startedAt > getFailoverSessionDeadlineMs(cctv)) return true;
        }
    }
    // Fix 5: 의도 앵커도 본다. 시도마다 세션이 새로 재도 의도 시작
    // 18초가 지나면 만료다 (프레임이 잠깐 잡혀 세션이 지워져도).
    return isFailoverIntentExpired(wrapper, cctv);
}

// Fix 5: "프레임이 잡혔다"와 "재생 중이다"는 다르다. 얼어붙은 첫
// 프레임도 readyState>=2·videoWidth>0을 만족한다. 실제 재생은
// currentTime이 흐르는 것으로만 본다 (markProgress가
// video._lastProgressAt을 갱신한다).
function isVideoProgressing(video) {
    if (!video || video.tagName !== 'VIDEO') return false;
    if (video.paused || video.ended) return false;
    if (video.readyState < 2 || video.videoWidth === 0) return false;
    if (!(Number(video.currentTime) > 0)) return false;
    const last = Number(video._lastProgressAt || 0);
    return last > 0 && Date.now() - last < 5000;
}

// Fix 5: 세션 앵커 — 사용자 의도 단위 시한. 시도마다 세션을 새로
// 재면(markHealthy가 첫 프레임에 세션을 지우고, 페일오버 단계마다
// 새 세션이 시작되면) 18초 상한이 절대 안 온다. 앵커는 의도가
// 시작될 때 한 번만 잡고, 실제 재생(시간 흐름)이 확인될 때만 풀린다.
// cleanupVideo·페일오버 단계 전환은 앵커를 건드리지 않는다.
function armFailoverIntentDeadline(wrapper, cctv) {
    if (!wrapper || !cctv) return;
    clearFailoverIntent(wrapper);
    wrapper._failoverIntentCctvId = cctv.id;
    wrapper._failoverIntentStartedAt = Date.now();
    const deadlineMs = getFailoverSessionDeadlineMs(cctv);
    wrapper._failoverIntentTimer = setTimeout(() => {
        if (wrapper._failoverIntentCctvId !== cctv.id) return;
        if (!wrapper.isConnected) return;
        const current = wrapper.querySelector ? wrapper.querySelector('video') : null;
        if (!current) return;
        if (isVideoProgressing(current)) return;
        showFailoverSessionExpired(wrapper, cctv);
    }, deadlineMs);
}

function clearFailoverIntent(wrapper) {
    if (!wrapper) return;
    if (wrapper._failoverIntentTimer) {
        clearTimeout(wrapper._failoverIntentTimer);
        wrapper._failoverIntentTimer = null;
    }
    wrapper._failoverIntentCctvId = null;
    wrapper._failoverIntentStartedAt = null;
}

function isFailoverIntentExpired(wrapper, cctv) {
    if (!wrapper || !cctv) return false;
    const startedAt = wrapper._failoverIntentStartedAt;
    if (!startedAt) return false;
    return Date.now() - startedAt > getFailoverSessionDeadlineMs(cctv);
}

function startFailoverSession(wrapper, cctv, options = {}) {
    if (!wrapper || !cctv) return null;
    const existing = wrapper._failoverSession;
    if (existing && existing.cctvId === cctv.id && !options.force) return existing;
    clearFailoverSession(wrapper);
    wrapper._failoverExpiredCctvId = null;
    const session = { cctvId: cctv.id, startedAt: Date.now(), timer: null };
    wrapper._failoverSession = session;
    const deadlineMs = getFailoverSessionDeadlineMs(cctv);
    session.timer = setTimeout(() => {
        if (wrapper._failoverSession !== session || !wrapper.isConnected) return;
        const current = wrapper.querySelector ? wrapper.querySelector('video') : null;
        // Fix 5: 얼어붙은 첫 프레임은 재생이 아니다. readyState만
        // 보고 넘기면 시한이 와도 실패 상태가 안 뜬다.
        if (isVideoProgressing(current)) return;
        showFailoverSessionExpired(wrapper, cctv);
    }, deadlineMs);
    return session;
}

function showFailoverSessionExpired(wrapper, cctv) {
    if (!wrapper || !cctv) return;
    if (wrapper._failoverExpiredCctvId === cctv.id) return;
    wrapper._failoverExpiredCctvId = cctv.id;
    clearFailoverSession(wrapper);
    // Fix 5: 만료되면 의도 앵커도 푼다. 안 풀면 재시도 때 남은
    // 앵커가 새 시도를 즉시 만료시킨다.
    clearFailoverIntent(wrapper);
    cleanupVideo(wrapper);
    const panel = wrapper.closest ? wrapper.closest('.video-panel') : null;
    const retryFn = () => {
        wrapper._failoverExpiredCctvId = null;
        if (panel && panel.isConnected) {
            attachStreamToPanel(panel, cctv, Number(panel.dataset.cctvIndex || 0), { newIntent: true });
        } else if (typeof openVideoLayer === 'function') {
            openVideoLayer(cctv);
        }
    };
    // "다른 카메라 시도" 버튼은 createErrorPlaceholder가 onTryAnother가
    // 없어도 findAnotherNearbyCctv(cctv)로 그려주고, 눌리면 그쪽 폴백
    // 경로가 타므로 여기서는 따로 넘기지 않는다.
    const deadlineSec = Math.round(getFailoverSessionDeadlineMs(cctv) / 1000);
    const errPh = createErrorPlaceholder({
        message: '영상 연결이 지연되고 있습니다',
        detail: `${cctv.name || 'CCTV'} 연결이 ${deadlineSec}초 안에 되지 않았습니다. 다시 시도하거나 다른 카메라를 골라 보세요.`,
        retryFn,
        cctv
    });
    wrapper.appendChild(errPh);
}

function handleStreamFailover(wrapper, cctv, nextIndex) {
    if (!wrapper) return;
    // Fix 4: 세션 시한을 넘겼으면 더는 백업·재시도·다른 카메라로
    // 이어가지 않는다. 정직한 실패 상태가 이미 떠 있거나 지금 띄운다.
    startFailoverSession(wrapper, cctv);
    if (isFailoverSessionExpired(wrapper, cctv)) {
        showFailoverSessionExpired(wrapper, cctv);
        return;
    }
    ensureDynamicBackups(cctv);
    const backupCount = Array.isArray(cctv.backup_urls) ? cctv.backup_urls.length : 0;
    const isRetryingPrimary = nextIndex === 0;

    // Retry primary stream up to 2 times before abandoning camera to a different location
    const maxPrimaryRetries = 2;
    const autoRetries = Number(wrapper.dataset.autoRetryPrimaryCount || 0);
    if (!isRetryingPrimary && nextIndex > backupCount && autoRetries < maxPrimaryRetries) {
        wrapper.dataset.autoRetryPrimaryCount = String(autoRetries + 1);
        cleanupVideo(wrapper);
        showStreamLoadingIndicator(
            wrapper,
            '영상 재연결 시도 중',
            `${cctv.name || 'CCTV'} 일시적 버퍼링으로 재연결합니다 (${autoRetries + 1}/${maxPrimaryRetries})...`
        );
        setTimeout(() => {
            // Fix 4: 대기 중에 세션 시한이 지났으면 재시도하지 않는다.
            if (wrapper._failoverExpiredCctvId === cctv.id) return;
            handleStreamFailover(wrapper, cctv, 0);
        }, 500);
        return;
    }

    // Cleanup existing content
    cleanupVideo(wrapper);

    if (isRetryingPrimary || nextIndex <= backupCount) {
        setTimeout(() => {
            // Fix 4: 대기 중에 세션 시한이 지났으면 새 시도를 만들지 않는다.
            if (wrapper._failoverExpiredCctvId === cctv.id) return;
            const activeIndex = isRetryingPrimary ? 0 : nextIndex;
            const activeCctv = getActiveStreamCctv(cctv, activeIndex);
            const failoverPanel = wrapper.closest ? wrapper.closest('.video-panel') : null;
            // Fix 6: 백업 목록은 카메라마다 미리 만들어 두는 정적 목록이라,
            // 같은 권역에서 여러 슬롯이 동시에 실패하면 서로 같은 백업 카메라에
            // 도착했다(제주 서귀포 4분할 — NOWJEJU_4·NOWJEJU_5가 두 슬롯씩).
            // 다른 슬롯이 이미 보여주거나 예약한 카메라면 이 백업을 건너뛰고
            // 다음 백업으로 넘어간다. 백업을 모두 건너뛰면 아래 자동 전환
            // 경로가 중복 없는 주변 카메라를 찾거나 정직한 실패를 보여준다.
            if (!isRetryingPrimary && failoverPanel && activeCctv
                && hasReservedCctvKey(activeCctv, getManualRetryReservedKeys(failoverPanel))) {
                console.log(`[Failover] Skip duplicate backup ${activeCctv.name || activeCctv.id} (Index ${activeIndex})`);
                handleStreamFailover(wrapper, cctv, nextIndex + 1);
                return;
            }
            const newVideo = createVideoElement(cctv, activeIndex);
            wrapper.appendChild(newVideo);
            if (newVideo.tagName === 'VIDEO' && activeCctv?.id) {
                newVideo.dataset.activeCctvId = activeCctv.id;
                newVideo.dataset.sourceIndex = String(activeIndex);
                newVideo._activeCctv = activeCctv;
            }
            if (!isRetryingPrimary && activeCctv) {
                recordQualityEvent(activeCctv, 'fallback', {
                    sourceIndex: activeIndex,
                    usedFallback: true
                });
            }
            const loadingCopy = getStreamLoadingCopy(activeCctv, !isRetryingPrimary, nextIndex, backupCount);
            const loadingIndicator = showStreamLoadingIndicator(wrapper, loadingCopy.title, loadingCopy.detail);
            bindStreamLoadingIndicator(wrapper, newVideo, loadingIndicator);

            const panel = failoverPanel;
            if (panel && activeCctv) {
                // Fix 6: 백업으로 붙은 카메라도 이 슬롯의 실제 신원이다.
                // cleanupVideo가 지운 dataset.cctvId를 되돌려 두지 않으면
                // 재생 중인 슬롯이 '카메라 없음'으로 남아 검증·복원이
                // 이 슬롯을 읽지 못한다(제주 페일오버 후 4슬롯 모두 빈 id).
                // 1차 스트림을 다시 붙이는 경우도 마찬가지다 — 고속도로
                // UTIC 슬롯은 토큰 도착 뒤 1차 재시도로 재생에 성공하는데,
                // 그 경로에서 신원을 되돌리지 않아 4슬롯 중 3슬롯이 빈 id로
                // 남았다(경부선 4분할, 브라우저 검증 mapping_errors).
                // 청구도 남겨야 다른 슬롯이 같은 카메라를 폴백으로 고르지 않는다.
                panel.dataset.cctvId = activeCctv.id;
                if (panel.dataset.expectedCctvId !== activeCctv.id) {
                    panel.dataset.expectedCctvId = activeCctv.id;
                }
                claimPanelCctv(panel, activeCctv);
                renderSelectTrigger(panel, activeCctv, `CCTV ${nextIndex + 1}`);
                renderPanelHealthBadge(panel, activeCctv);
            }
            scheduleVideoHealthProbe(panel, activeCctv || cctv, newVideo);
        }, isRetryingPrimary ? 160 : 180);
    } else {
        const panel = wrapper.closest('.video-panel');
        if (!state.autoRetryCounts) state.autoRetryCounts = {};
        const currentCount = state.autoRetryCounts[cctv.id] || 0;

        // If this camera is pinned in this slot by user, do not auto-failover to an arbitrary camera
        const slotIndex = Number(panel?.dataset.slotIndex ?? -1);
        const pinnedId = slotIndex >= 0 ? getPinnedSlotCamera(slotIndex) : null;
        const permalinkPinned = !panel
            && !!state.permalinkCctvId
            && state.permalinkCctvId === cctv.id
            && !!(wrapper.closest && (wrapper.closest('#video-layer') || wrapper.id === 'video-frame'));
        if ((pinnedId && pinnedId === cctv.id) || permalinkPinned) {
            console.log(`[Auto-Failover] Camera ${cctv.name} is pinned in slot ${slotIndex}; preserving user pin.`);
            const errPh = createErrorPlaceholder({
                message: '고정된 카메라 연결 불안정',
                detail: '사용자가 고정한 카메라입니다. 잠시 후 다시 시도해 주세요.',
                retryLabel: `다시 시도 (${Math.min(MANUAL_RETRY_PRIMARY_ATTEMPTS, currentCount + 1)}/${MANUAL_RETRY_PRIMARY_ATTEMPTS})`,
                retryFn: currentCount < MANUAL_RETRY_PRIMARY_ATTEMPTS
                    ? async () => {
                        state.autoRetryCounts[cctv.id] = currentCount + 1;
                        wrapper.dataset.autoRetryPrimaryCount = '0';
                        handleStreamFailover(wrapper, cctv, 0);
                    }
                    : null,
                cctv
            });
            wrapper.appendChild(errPh);
            return;
        }
        
        setPlaybackHealth(cctv, {
            status: 'PLAYBACK_ERROR',
            shortLabel: '재생 불안정',
            longLabel: `${cctv.name || 'CCTV'} 연결 실패, 다른 정상 송출 카메라로 전환 시도 중`,
            tone: 'danger',
            penalty: 6
        });
        if (panel) updatePanelHealthUi(panel, cctv);

        // Record failure in failedSessionCams
        if (cctv && cctv.id) {
            if (!state.failedSessionCams) state.failedSessionCams = new Set();
            state.failedSessionCams.add(cctv.id);
        }

        // Do not wait for a manual retry after all known URLs fail. The
        // verified fallback is warmed during initial loading, so this usually
        // switches immediately; the bounded wait covers a cold cache.
        showStreamLoadingIndicator(wrapper, '정상 송출 카메라로 자동 전환 중', `${cctv.name || 'CCTV'} 연결 불안정. 주변의 정상 화면을 찾는 중입니다...`);
        const autoSwitch = async () => {
            const switched = panel
                ? await switchToPreparedRetryFallback(panel, cctv, {
                    requireVerified: true,
                    waitMs: AUTO_FAILOVER_FALLBACK_WAIT_MS
                })
                : false;
            if (switched) return;

            // When a pre-warmed backup is occupied or unavailable, move to a
            // unique nearby camera immediately. Waiting for another failed
            // retry makes the grid look frozen and can reintroduce duplicates.
            const next = findAnotherNearbyCctv(cctv);
            if (next) {
                console.log(`[Auto-Failover] Switching from ${cctv.name} to unique nearby candidate ${next.name}`);
                switchCctvTarget(wrapper, next);
                return;
            }
            const errPh = createErrorPlaceholder({
                message: '지금은 연결이 불안정합니다',
                detail: '주변의 정상 송출 카메라를 찾지 못했습니다. 잠시 후 다시 시도해 주세요.',
                retryLabel: `다시 시도 (${Math.min(MANUAL_RETRY_PRIMARY_ATTEMPTS, currentCount + 1)}/${MANUAL_RETRY_PRIMARY_ATTEMPTS})`,
                retryFn: currentCount < MANUAL_RETRY_PRIMARY_ATTEMPTS
                    ? async () => {
                        state.autoRetryCounts[cctv.id] = currentCount + 1;
                        handleStreamFailover(wrapper, cctv, 0);
                    }
                    : null,
                onTryAnother: async () => {
                    const next = findAnotherNearbyCctv(cctv);
                    if (next) switchCctvTarget(wrapper, next);
                },
                cctv
            });
            wrapper.appendChild(errPh);
        };
        setTimeout(() => {
            // Fix 4: 대기 중에 세션 시한이 지났으면 자동 전환하지 않는다.
            if (wrapper._failoverExpiredCctvId === cctv.id) return;
            autoSwitch().catch(error => console.warn('[Auto-Failover] fallback failed:', error));
        }, 80);
        return;
    }
}

// Strip raw playback IDs / hash-like tokens that some embedded players surface
function sanitizeErrorMessage(text) {
    if (text == null) return '';
    let s = String(text);
    s = s.replace(/재생\s*ID(?:는|은|:)?\s*[A-Za-z0-9_\-]{6,}\s*입?니?다?\.?/g, '');
    s = s.replace(/playback\s*id\s*[:=]?\s*[A-Za-z0-9_\-]{6,}\.?/gi, '');
    s = s.replace(/(error|err)\s*code\s*[:=]?\s*[A-Za-z0-9_\-]{4,}\.?/gi, '');
    s = s.replace(/\b[A-Za-z0-9_\-]{16,}\b/g, '');
    s = s.replace(/\s+/g, ' ').trim();
    return s;
}

// ============================================================================
// === ARCHITECTURE MODULE 2: Centralized Geofenced Grid Failover Controller ===
// ============================================================================
const GridFailoverController = {
    MAX_GEODISTANCE_KM: 4.5,

    getActiveGridCctvIds() {
        const activeIds = new Set();
        const videos = document.querySelectorAll('.video-panel video, #video-frame video');
        videos.forEach(video => {
            const id = video.dataset.activeCctvId || (video._activeCctv && video._activeCctv.id);
            if (id) activeIds.add(id);
        });
        const panels = document.querySelectorAll('.video-panel');
        panels.forEach(panel => {
            if (panel._activeCctv && panel._activeCctv.id) {
                activeIds.add(panel._activeCctv.id);
            }
            // Fix 4: 페일오버 중인 슬롯의 청구·준비된 폴백도 점유로 본다.
            // 영상이 지워진 슬롯은 위 경로로는 안 보인다. panel._activeCctv는
            // 패널에 직접 안 붙으므로(영상에만 붙는다) 따로 읽는다.
            const preparedId = panel._preparedRetryFallback?.cctv?.id
                || panel._verifiedRetryFallback?.cctv?.id
                || panel.dataset?.preparedRetryFallbackId;
            if (preparedId) activeIds.add(preparedId);
            if (panel._claimedCctvId) activeIds.add(panel._claimedCctvId);
        });
        return activeIds;
    },

    getActiveGridReservationKeys() {
        const reservedKeys = new Set();
        const panels = document.querySelectorAll('.video-panel');
        panels.forEach(panel => {
            const activeId = panel.querySelector('video')?.dataset.activeCctvId;
            const activeCctv = panel._activeCctv
                || (activeId ? findCctvById(activeId) : null)
                || getPanelCctv(panel);
            addCctvReservationKeys(reservedKeys, activeCctv);
            // Fix 4: 페일오버 중인 슬롯의 청구·준비된 폴백도 예약에 넣는다.
            // 영상이 지워진 슬롯은 위 경로로는 안 보인다.
            addCctvReservationKeys(reservedKeys, panel._preparedRetryFallback?.cctv);
            addCctvReservationKeys(reservedKeys, panel._verifiedRetryFallback?.cctv);
            if (panel._claimedCctvKeys) {
                panel._claimedCctvKeys.forEach(key => reservedKeys.add(key));
            }
        });
        return reservedKeys;
    },

    findFailoverCandidate(currentCctv) {
        if (!currentCctv) return null;

        if (!state.failedSessionCams) {
            state.failedSessionCams = new Set();
        }

        const list = Array.isArray(state.nearestCctvs) ? state.nearestCctvs : [];
        const idx = list.findIndex(item => item && item.id === currentCctv.id);
        const activeGridIds = this.getActiveGridCctvIds();
        const activeGridReservationKeys = this.getActiveGridReservationKeys();

        // 페일오버 후보의 거리 기준은 지금 보고 있는 카메라다. 지도 중심을 쓰면
        // 지도 가장자리에서 연 카메라가 실패했을 때 엉뚱하게 지도 중심 쪽 카메라로
        // 끌려갈 수 있다.
        const anchorLat = Number(currentCctv.lat) || Number(state.center?.lat) || 37.5665;
        const anchorLng = Number(currentCctv.lng) || Number(state.center?.lng) || 126.9780;

        const isFailed = (id) => state.failedSessionCams.has(id);
        const isNotDuplicate = (item) => item?.id !== currentCctv.id
            && !activeGridIds.has(item?.id)
            && !hasReservedCctvKey(item, activeGridReservationKeys);

        const isGeofencedAndPlayable = (item) => {
            if (!item || !CctvPlayabilityEngine.isPlayableCandidate(item)) return false;
            const itemLat = Number(item.lat);
            const itemLng = Number(item.lng);
            if (!Number.isFinite(itemLat) || !Number.isFinite(itemLng)) return false;

            const distKm = getDistance(anchorLat, anchorLng, itemLat, itemLng);
            return distKm <= this.MAX_GEODISTANCE_KM;
        };

        // 1st stage: search in nearest list for non-duplicate, geofenced, playable candidate
        if (idx !== -1) {
            for (let offset = 1; offset < list.length; offset += 1) {
                const candidate = list[(idx + offset) % list.length];
                if (candidate && !isFailed(candidate.id) && isNotDuplicate(candidate) && isGeofencedAndPlayable(candidate)) {
                    return candidate;
                }
            }
        } else {
            const found = list.find(item => item && !isFailed(item.id) && isNotDuplicate(item) && isGeofencedAndPlayable(item));
            if (found) return found;
        }

        // 2nd stage: search in full cctvData for closest geofenced, playable candidate
        if (Array.isArray(state.cctvData) && state.cctvData.length > 0) {
            const candidates = state.cctvData
                .filter(item => item && !isFailed(item.id) && isNotDuplicate(item) && isGeofencedAndPlayable(item))
                .map(item => ({ item, distKm: getDistance(anchorLat, anchorLng, Number(item.lat), Number(item.lng)) }))
                .sort((a, b) => a.distKm - b.distKm);

            if (candidates.length > 0) {
                return candidates[0].item;
            }
        }

        // Never relax stream de-duplication. A blank error state is preferable
        // to silently showing a duplicate camera in another grid slot.
        if (idx !== -1) {
            for (let offset = 1; offset < list.length; offset += 1) {
                const candidate = list[(idx + offset) % list.length];
                if (candidate && !isFailed(candidate.id) && isNotDuplicate(candidate) && isGeofencedAndPlayable(candidate)) {
                    return candidate;
                }
            }
        } else {
            const found = list.find(item => item && !isFailed(item.id) && isNotDuplicate(item) && isGeofencedAndPlayable(item));
            if (found) return found;
        }

        // 4th stage: permit a previous failed candidate only after the session
        // cache is cleared, while preserving the no-duplicate invariant.
        state.failedSessionCams.clear();
        if (idx !== -1) {
            for (let offset = 1; offset < list.length; offset += 1) {
                const candidate = list[(idx + offset) % list.length];
                if (candidate && isNotDuplicate(candidate) && isGeofencedAndPlayable(candidate)) return candidate;
            }
        }
        return list.find(item => item && isNotDuplicate(item) && isGeofencedAndPlayable(item)) || null;
    }
};

function showFailoverNoticeToast(panel, nextCctv, prevCctv) {
    if (!panel || !nextCctv) return;
    const existing = panel.querySelector('.failover-notice-toast');
    if (existing) existing.remove();

    let distStr = '';
    if (prevCctv && prevCctv.lat && prevCctv.lng && nextCctv.lat && nextCctv.lng) {
        const distM = Math.round(getDistance(prevCctv.lat, prevCctv.lng, nextCctv.lat, nextCctv.lng) * 1000);
        if (distM > 0) distStr = `${distM}m `;
    }

    const toast = document.createElement('div');
    toast.className = 'failover-notice-toast';
    toast.style.cssText = 'position:absolute; bottom:12px; left:50%; transform:translateX(-50%); z-index:40; background:rgba(15,23,42,0.88); backdrop-filter:blur(8px); border:1px solid rgba(59,130,246,0.4); color:#93c5fd; padding:6px 14px; border-radius:20px; font-size:12px; font-weight:600; box-shadow:0 4px 12px rgba(0,0,0,0.3); pointer-events:none; transition:opacity 0.4s ease; opacity:0; text-align:center; max-width:calc(100% - 24px); white-space:normal;';
    toast.innerHTML = `<span style="color:#60a5fa; margin-right:4px;">↺</span>인근 ${distStr}<strong>[${escapeHtml(nextCctv.name)}]</strong> 영상으로 우회 연결되었습니다`;

    panel.appendChild(toast);
    requestAnimationFrame(() => { toast.style.opacity = '1'; });
    setTimeout(() => {
        toast.style.opacity = '0';
        setTimeout(() => toast.remove(), 400);
    }, 3800);
}

function switchCctvTarget(container, nextCctv) {
    if (!nextCctv) return false;

    const prevCctv = container?._activeCctv || container?.closest?.('.video-panel')?._activeCctv;

    const isModal = container && (
        container.closest('#video-layer') ||
        container.closest('#video-frame') ||
        container.id === 'video-frame' ||
        container.id === 'video-layer'
    );

    if (isModal || (typeof openVideoLayer === 'function' && (!container || !container.closest('.video-panel')))) {
        // Fix 5: 페일오버로 단독이 다른 카메라로 넘어가는 것은 같은
        // 사용자 의도의 연장이다. 시한 앵커를 다시 재면 18초 상한이
        // 단계마다 초기화돼 실패 상태가 절대 안 뜬다.
        openVideoLayer(nextCctv, { keepIntent: true });
        return true;
    }

    const panel = container ? container.closest('.video-panel') : null;
    if (panel && typeof attachStreamToPanel === 'function') {
        const nextIndex = Array.isArray(state.nearestCctvs)
            ? state.nearestCctvs.findIndex(item => item && item.id === nextCctv.id)
            : -1;
        attachStreamToPanel(panel, nextCctv, nextIndex !== -1 ? nextIndex : 0);
        showFailoverNoticeToast(panel, nextCctv, prevCctv);
        return true;
    }

    if (typeof openVideoLayer === 'function') {
        openVideoLayer(nextCctv, { keepIntent: true });
        return true;
    }
    return false;
}

function getActiveGridCctvIds() {
    return GridFailoverController.getActiveGridCctvIds();
}

function findAnotherNearbyCctv(currentCctv) {
    return GridFailoverController.findFailoverCandidate(currentCctv);
}

function createErrorPlaceholder(options, legacyRetryFn) {
    const config = typeof options === 'string'
        ? { message: options, retryFn: legacyRetryFn }
        : (options || {});
    const {
        message = '영상을 불러올 수 없습니다',
        detail = '',
        retryFn = null,
        retryLabel = '재시도',
        cctv = null,
        onTryAnother = null,
        showTryAnother = true
    } = config;

    // Sanitize first so raw playback IDs never reach the DOM.
    const cleanMessage = sanitizeErrorMessage(message) || '영상을 불러올 수 없습니다';
    const cleanDetail = sanitizeErrorMessage(detail);
    const friendlyDetail = cleanDetail || '잠시 후 다시 시도하거나 다른 카메라를 골라 보세요.';

    // Get current retry attempt count for this specific CCTV
    let currentAttempt = 0;
    if (cctv && cctv.id) {
        if (!state.autoRetryCounts) {
            state.autoRetryCounts = {};
        }
        currentAttempt = state.autoRetryCounts[cctv.id] || 0;
    }

    // Determine retry label text (e.g. 다시 시도 (1/2))
    let activeRetryLabel = retryLabel;
    if (retryFn && cctv) {
        if (currentAttempt === 0) {
            activeRetryLabel = '다시 시도 (1/2)';
        } else if (currentAttempt === 1) {
            activeRetryLabel = '다시 시도 (2/2)';
        } else {
            activeRetryLabel = '재시도';
        }
    }

    const ph = document.createElement('div');
    ph.className = 'video-placeholder error';
    let html = `
        <div class="error-message-block">
            <span class="error-message-icon" aria-hidden="true">📡</span>
            <span class="error-message-title">영상 연결을 다시 시도해 주세요</span>
            <span class="error-message-body">${escapeHtml(cleanMessage)}</span>
            <span class="error-message-meta">${escapeHtml(friendlyDetail)}</span>
        </div>
    `;

    const actions = [];
    if (retryFn) {
        // Only render retry button if we haven't failed 2 times yet
        if (currentAttempt < 2) {
            actions.push(`<button class="retry-btn" type="button">${activeRetryLabel}</button>`);
        }
    }
    const allowTryAnother = showTryAnother && cctv && (typeof onTryAnother === 'function' || findAnotherNearbyCctv(cctv));
    if (allowTryAnother) {
        actions.push(`<button class="try-another-btn" type="button"><svg class="try-another-icon" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path stroke="none" d="M0 0h24v24H0z" fill="none"/><path d="M19.95 11a8 8 0 1 0 -.5 4m.5 5v-5h-5"/></svg><span>다른 카메라 시도</span></button>`);
    }
    if (cctv) {
        actions.push('<button class="report-btn" type="button">문제 제보</button>');
    }
    if (actions.length > 0) {
        html += `<div class="error-actions">${actions.join('')}</div>`;
    }
    ph.innerHTML = html;

    let autoTimer = null;
    let countdownInterval = null;

    // Function to clear any active timers
    const clearTimers = () => {
        if (autoTimer) {
            clearTimeout(autoTimer);
            autoTimer = null;
        }
        if (countdownInterval) {
            clearInterval(countdownInterval);
            countdownInterval = null;
        }
    };

    if (retryFn && currentAttempt < 2) {
        const btn = ph.querySelector('.retry-btn');
        if (btn) {
            let secondsLeft = 5;
            btn.innerHTML = `${activeRetryLabel} (${secondsLeft}초)`;

            countdownInterval = setInterval(() => {
                secondsLeft--;
                if (secondsLeft > 0) {
                    btn.innerHTML = `${activeRetryLabel} (${secondsLeft}초)`;
                } else {
                    clearInterval(countdownInterval);
                }
            }, 1000);

            autoTimer = setTimeout(() => {
                clearTimers();
                if (cctv && state.autoRetryCounts) {
                    state.autoRetryCounts[cctv.id] = currentAttempt + 1;
                }
                btn.click();
            }, 5000);

            btn.onclick = (e) => {
                e.stopPropagation();
                clearTimers();
                btn.classList.add('pressed');
                setTimeout(() => {
                    btn.classList.remove('pressed');
                    if (cctv && state.autoRetryCounts) {
                        state.autoRetryCounts[cctv.id] = currentAttempt + 1;
                    }
                    Promise.resolve(retryFn()).catch(err => {
                        console.warn('[error-placeholder] retry failed:', err);
                    });
                }, 100);
            };
        }
    }

    if (allowTryAnother) {
        const tryBtn = ph.querySelector('.try-another-btn');
        if (tryBtn) {
            tryBtn.onclick = (e) => {
                if (e) e.stopPropagation();
                clearTimers();
                if (cctv && cctv.id) {
                    if (!state.failedSessionCams) state.failedSessionCams = new Set();
                    state.failedSessionCams.add(cctv.id);
                }
                tryBtn.classList.add('pressed');
                setTimeout(() => tryBtn.classList.remove('pressed'), 120);
                try {
                    if (typeof onTryAnother === 'function') {
                        Promise.resolve(onTryAnother()).catch(err => {
                            console.warn('[error-placeholder] tryAnother async failed:', err);
                            const next = findAnotherNearbyCctv(cctv);
                            if (next) switchCctvTarget(ph, next);
                        });
                    } else {
                        const next = findAnotherNearbyCctv(cctv);
                        if (next) {
                            switchCctvTarget(ph, next);
                        }
                    }
                } catch (err) {
                    console.warn('[error-placeholder] tryAnother failed:', err);
                    const next = findAnotherNearbyCctv(cctv);
                    if (next) switchCctvTarget(ph, next);
                }
            };

            if (currentAttempt >= 2) {
                if (cctv && cctv.id) {
                    if (!state.failedSessionCams) state.failedSessionCams = new Set();
                    state.failedSessionCams.add(cctv.id);
                }
                autoTimer = setTimeout(() => {
                    clearTimers();
                    tryBtn.click();
                }, 1500);
            }
        }
    }

    if (cctv) {
        const reportBtn = ph.querySelector('.report-btn');
        if (reportBtn) {
            reportBtn.onclick = (e) => {
                e.stopPropagation();
                clearTimers();
                openIssueReporter(cctv);
            };
        }
    }

    // Attach unload safety to clear any timers if this element is removed from DOM
    ph._cleanupTimers = clearTimers;

    return ph;
}

function cleanupVideo(container) {
    if (!container) return;

    const existingPlaceholder = container.querySelector('.video-placeholder.error');
    if (existingPlaceholder && typeof existingPlaceholder._cleanupTimers === 'function') {
        existingPlaceholder._cleanupTimers();
    }

    const panel = container.parentElement;
    if (panel && panel._loadingTimer) {
        clearTimeout(panel._loadingTimer);
        panel._loadingTimer = null;
    }

    // P0-2: drop the stale camera identity together with the player. A late
    // URL callback for the old camera must not match this panel again — the
    // slot's new identity is written at render start (renderVideoGrid /
    // attachStreamToPanel), and refreshCameraPlayer requires the match.
    if (panel && panel.dataset) {
        delete panel.dataset.cctvId;
        delete panel.dataset.expectedCctvId;
        delete panel.dataset.renderToken;
    }

    const video = container.querySelector('video');
    if (video) {
        if (typeof video._watchdogCleanup === 'function') {
            video._watchdogCleanup();
            video._watchdogCleanup = null;
        }
        if (typeof video._daejeonCleanup === 'function') {
            video._daejeonCleanup();
            video._daejeonCleanup = null;
        }
        if (video.hls) {
            video.hls.destroy();
            video.hls = null;
        }
        video.pause();
        video.removeAttribute('src');
        video.load();
    }

    container.innerHTML = '';
}

function isWorldTourModeActiveOrPending() {
    const params = new URLSearchParams(window.location.search);
    return state.mode === 'world'
        || !!state.initialWorldTourId
        || params.get('mode') === 'world';
}

function cleanupDomesticVideoGrid() {
    const grid = $('#video-grid');
    if (!grid) return;
    grid.querySelectorAll('.video-content-wrapper').forEach(wrapper => cleanupVideo(wrapper));
    grid.querySelectorAll('.video-panel').forEach(panel => {
        panel.classList.remove('panel-suspended');
        resetPanelRetryState(panel);
        removePanelHealthBadge(panel);
        panel.querySelector('.panel-traffic-badge')?.remove();
        delete panel.dataset.cctvId;
        delete panel.dataset.slotIndex;
        delete panel.dataset.cctvIndex;
    });
}

// === Map ===
/** Resolve once the async-loaded Kakao Maps SDK is usable.
 *  로더(__cctvKakaoReady)가 실패를 확정하면 그때 멈추고, 성공하면 폴링이 120ms 안에 집는다.
 *  카카오가 느린 GitHub 러너에서도 로더 자체의 20초 상한까지는 기다린다(2026-12-18 LDS smoke). */
function waitForKakaoSdk(timeoutMs = 25000) {
    const usable = () => Boolean(window.kakao?.maps?.Map);
    if (usable()) return Promise.resolve(true);
    if (window.__cctvKakaoWait) return window.__cctvKakaoWait;
    window.__cctvKakaoWait = new Promise(resolve => {
        const started = Date.now();
        const poll = () => {
            if (usable()) return resolve(true);
            if (Date.now() - started > timeoutMs) return resolve(false);
            setTimeout(poll, 120);
        };
        poll();
        const loader = window.__cctvKakaoReady;
        if (loader && typeof loader.then === 'function') {
            loader.then(ok => { if (!ok) { window.__cctvKakaoWait = null; resolve(false); } }).catch(() => {});
        }
    });
    return window.__cctvKakaoWait;
}

function initMap() {
    if (state.mapInitialized) return;

    // Restore last map position and zoom level from sessionStorage if not overridden by URL parameters
    const params = new URLSearchParams(window.location.search);
    const hasUrlCoords = Number.isFinite(parseFloat(params.get('lat'))) && Number.isFinite(parseFloat(params.get('lng')));
    let startLevel = 5;

    if (!hasUrlCoords) {
        try {
            const savedLat = sessionStorage.getItem('cctv_map_lat');
            const savedLng = sessionStorage.getItem('cctv_map_lng');
            const savedLevel = sessionStorage.getItem('cctv_map_level');
            if (savedLat && savedLng) {
                state.center = { lat: parseFloat(savedLat), lng: parseFloat(savedLng) };
            }
            if (savedLevel) {
                startLevel = parseInt(savedLevel, 10);
            }
        } catch (_) {}
    }

    const container = $('#kakao-map');
    const options = {
        center: new kakao.maps.LatLng(state.center.lat, state.center.lng),
        level: startLevel
    };

    map = new kakao.maps.Map(container, options);
    if (typeof map.setMaxLevel === 'function') {
        map.setMaxLevel(MAP_MAX_OUT_LEVEL);
    }
    state.mapInitialized = true;

    // Map Move Event handler (Debounced to prevent mobile lag)
    let mapMoveTimer = null;
    const handleMapMove = () => {
        if (mapMoveTimer) {
            clearTimeout(mapMoveTimer);
        }
        mapMoveTimer = setTimeout(() => {
            mapMoveTimer = null;
            if (map.getLevel() > MAP_MAX_OUT_LEVEL) {
                // 노선 보기 중에는 긴 노선이 한 화면에 들어오도록 더 멀리 볼 수 있다.
                const maxOutLevel = state.highwayRouteActive ? 14 : MAP_MAX_OUT_LEVEL;
                if (map.getLevel() > maxOutLevel) {
                    map.setLevel(maxOutLevel);
                    return;
                }
            }
            const center = map.getCenter();
            state.center = { lat: center.getLat(), lng: center.getLng() };
            try {
                sessionStorage.setItem('cctv_map_lat', state.center.lat.toString());
                sessionStorage.setItem('cctv_map_lng', state.center.lng.toString());
                sessionStorage.setItem('cctv_map_level', map.getLevel().toString());
            } catch (_) {}
            // Fix 3: 지도를 움직여 새 장소를 보면 ?cams= 복원은 끝난다.
            // 지우지 않으면 복원 카메라가 새 지역 그리드 위에 계속 붙는다.
            clearRestoredGridCctvs();
            updateNearestCctvs();
            renderServiceStatusBanner();
            renderMapMarkers();
            // Only update video grid if not in full map mode to prevent UI lag during panning/zooming
            if (state.mode !== 'map') {
                renderVideoGrid();
            }
            syncUrlState();
        }, 300);
    };

    // Toggle 'map-moving' class so CSS can suppress expensive effects (blur etc.) during interaction
    const onMoveStart = () => document.body.classList.add('map-moving');
    const onMoveEnd   = () => { document.body.classList.remove('map-moving'); handleMapMove(); };

    kakao.maps.event.addListener(map, 'dragstart',    onMoveStart);
    kakao.maps.event.addListener(map, 'dragend',      onMoveEnd);
    kakao.maps.event.addListener(map, 'zoom_start',   onMoveStart);
    kakao.maps.event.addListener(map, 'zoom_changed', onMoveEnd);
    // 이동·확대가 끝나면 묶음을 바로 다시 그린다(주변 영상 재계산은 위에서 따로 늦춰 처리).
    kakao.maps.event.addListener(map, 'idle', renderMapMarkers);

    // Add Markers for nearest CCTVs
    renderMapMarkers();

    // Add Search Marker if exists
    if (state.searchMarker) {
        state.searchMarker.setMap(map);
    } else {
        // Create initial marker based on current center if it matches keyword
        updateSearchMarker(state.center.lat, state.center.lng);
    }

    // The precipitation overlay was removed from the map UI. Keep the
    // cleanup path here so cached sessions cannot leave stale controls behind.
    initKmaPrecipOverlay();
    initWindyLayersPanel();
    initMapControls();
}

// === Windy Weather Map Overlay Interaction ===
function initWindyLayersPanel() {
    const menuToggle = document.getElementById('windy-menu-toggle');
    const layersList = document.getElementById('windy-layers-list');
    const overlay = document.getElementById('windy-map-overlay');
    const closeBtn = document.getElementById('windy-overlay-close');
    const container = document.querySelector('.windy-iframe-container');
    const initialIframe = document.getElementById('windy-radar-iframe');
    const layerItems = document.querySelectorAll('.layer-item');

    if (!menuToggle || !layersList || !overlay || !closeBtn || !container) return;

    let lastWindyState = null;
    const windyIframesMap = new Map();

    function extractWindyData(obj) {
        if (!obj || typeof obj !== 'object') return null;
        let lat = obj.lat ?? obj.latitude ?? obj.detailLat ?? (Array.isArray(obj.center) ? obj.center[0] : null);
        let lon = obj.lon ?? obj.lng ?? obj.longitude ?? obj.detailLon ?? (Array.isArray(obj.center) ? obj.center[1] : null);
        let zoom = obj.zoom ?? obj.level;

        if (lat !== undefined && lon !== undefined && zoom !== undefined && lat !== null && lon !== null && zoom !== null) {
            lat = Number(lat);
            lon = Number(lon);
            zoom = Number(zoom);
            if (Number.isFinite(lat) && Number.isFinite(lon) && Number.isFinite(zoom)) {
                return {
                    lat: lat.toFixed(4),
                    lon: lon.toFixed(4),
                    zoom: Math.max(2, Math.min(18, Math.round(zoom)))
                };
            }
        }

        for (const key of Object.keys(obj)) {
            if (typeof obj[key] === 'object' && obj[key] !== null) {
                const res = extractWindyData(obj[key]);
                if (res) return res;
            }
        }
        return null;
    }

    // Listen to postMessage from Windy iframe to track user pan/zoom
    window.addEventListener('message', event => {
        if (!event.data) return;
        try {
            const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
            const extracted = extractWindyData(data);
            if (extracted) {
                lastWindyState = extracted;
            }
        } catch (_) {}
    });

    const menuIconContainer = menuToggle.querySelector('.menu-icon');
    const menuLabel = menuToggle.querySelector('.windy-label');

    // 예전 ≡ 아이콘은 앱 전체 메뉴로 오해돼 레이어 아이콘으로 바꿨다(이름은 호환을 위해 유지).
    const hamburgerIcon = `
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m12 3 9 5-9 5-9-5 9-5Z"></path><path d="m3 13 9 5 9-5"></path>
        </svg>
    `;

    const backIcon = `
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="15 18 9 12 15 6"></polyline>
        </svg>
    `;

    // Find the 3rd layer (Wind)
    // 토글은 '날씨 레이어'다. 누르면 첫 항목인 날씨 레이더를 열고, 목록에서 위성·바람·태풍으로 바꾼다.
    const windLayerItem = Array.from(layerItems).find(item => item.getAttribute('data-overlay') === 'radar')
        || Array.from(layerItems).find(item => item.getAttribute('data-overlay') === 'wind' && !item.getAttribute('data-extra'));
    const syncLayerExpanded = () => {
        menuToggle.setAttribute('aria-expanded', String(!layersList.classList.contains('collapsed')));
        layerItems.forEach(item => item.setAttribute('aria-pressed', String(item.classList.contains('active'))));
    };
    new MutationObserver(syncLayerExpanded).observe(layersList, { attributes: true, attributeFilter: ['class'] });
    layerItems.forEach(item => new MutationObserver(syncLayerExpanded).observe(item, { attributes: true, attributeFilter: ['class'] }));
    document.getElementById('windy-layers-panel')?.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const target = event.target.closest('.windy-panel-item');
        if (!target) return;
        event.preventDefault();
        target.click();
    });

    // Toggle menu dropdown / Back to Kakao Map
    menuToggle.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        
        if (menuToggle.classList.contains('windy-active')) {
            closeOverlay();
        } else {
            if (windLayerItem) {
                updateIframeLayer(windLayerItem);
            }
        }
    });

    // Close menu when clicking outside of the panel
    document.addEventListener('click', event => {
        if (!event.target.closest('#windy-layers-panel')) {
            // If Windy is active, keep it expanded, don't collapse on outside click
            if (!menuToggle.classList.contains('windy-active')) {
                layersList.classList.add('collapsed');
                menuToggle.classList.remove('active');
            }
        }
    });

    let syncWindyTimer = null;
    syncWindyMap = () => {
        if (syncWindyTimer) {
            clearTimeout(syncWindyTimer);
        }
        syncWindyTimer = setTimeout(() => {
            syncWindyTimer = null;
            if (overlay && !overlay.classList.contains('hidden')) {
                const activeLayerItem = document.querySelector('.layer-item.active');
                if (activeLayerItem) {
                    updateIframeLayer(activeLayerItem);
                }
            }
        }, 600); // 600ms debounce to prevent constant iframe reloading
    };

    const updateIframeLayer = (layerItem) => {
        if (!map) return;

        let lat, lon, leafletZoom;

        // 1. If lastWindyState exists (user zoomed/panned or already initialized), lock it strictly!
        if (lastWindyState && lastWindyState.lat && lastWindyState.lon && lastWindyState.zoom) {
            lat = lastWindyState.lat;
            lon = lastWindyState.lon;
            leafletZoom = lastWindyState.zoom;
        } else {
            // 2. Initialize from Kakao Map center & level on first open only
            const center = map.getCenter();
            lat = center.getLat().toFixed(4);
            lon = center.getLng().toFixed(4);
            const zoom = map.getLevel();
            leafletZoom = Math.max(3, Math.min(18, 19 - zoom));
            lastWindyState = { lat, lon, zoom: leafletZoom };
        }

        const selectedOverlay = layerItem.getAttribute('data-overlay');
        const extraParam = layerItem.getAttribute('data-extra') || '';
        const layerKey = extraParam ? `${selectedOverlay}_${extraParam}` : selectedOverlay;
        
        let embedUrl = `https://embed.windy.com/embed2.html?lat=${lat}&lon=${lon}&zoom=${leafletZoom}&level=surface&overlay=${selectedOverlay}&menu=&message=&marker=&calendar=&pressure=&type=map&location=coordinates&detail=&detailLat=${lat}&detailLon=${lon}&radarRange=-1`;
        if (extraParam) {
            embedUrl += `&${extraParam}`;
        }

        // Hide all existing cached iframes
        const allIframes = container.querySelectorAll('.windy-layer-iframe, #windy-radar-iframe');
        allIframes.forEach(el => {
            el.style.display = 'none';
        });

        // Get or create Persistent IFrame for this layer
        let targetIframe = windyIframesMap.get(layerKey);
        if (!targetIframe) {
            if (initialIframe && initialIframe.parentNode === container) {
                initialIframe.style.display = 'none';
            }
            targetIframe = document.createElement('iframe');
            targetIframe.className = 'windy-layer-iframe';
            targetIframe.style.cssText = 'width:100%;height:100%;border:none;display:block;';
            targetIframe.src = embedUrl;
            container.appendChild(targetIframe);
            windyIframesMap.set(layerKey, targetIframe);
        } else {
            // Show existing cached iframe without reloading! Zoom & position remain 100% untouched!
            targetIframe.style.display = 'block';
        }
        
        // Show overlay
        overlay.classList.remove('hidden');
        
        // Update active class
        layerItems.forEach(item => item.classList.remove('active'));
        layerItem.classList.add('active');

        // Turn menuToggle button into "<" back shape and change label to "뒤로"
        menuToggle.classList.add('windy-active');
        if (menuIconContainer) {
            menuIconContainer.innerHTML = backIcon;
        }
        if (menuLabel) {
            menuLabel.textContent = '지도로';
        }
        
        // Keep list expanded
        layersList.classList.remove('collapsed');
        menuToggle.classList.add('active');

        // Disable Kakao Map navigation controls when Windy is active
        const ctrlZoomIn = document.getElementById('map-control-zoom-in');
        const ctrlZoomOut = document.getElementById('map-control-zoom-out');
        const ctrlLocation = document.getElementById('map-control-location');
        if (ctrlZoomIn) ctrlZoomIn.disabled = true;
        if (ctrlZoomOut) ctrlZoomOut.disabled = true;
        if (ctrlLocation) ctrlLocation.disabled = true;
    };

    const closeOverlay = () => {
        windyIframesMap.forEach(iframeEl => {
            if (iframeEl && iframeEl.parentNode) {
                iframeEl.parentNode.removeChild(iframeEl);
            }
        });
        windyIframesMap.clear();
        if (initialIframe) initialIframe.src = '';
        lastWindyState = null;
        overlay.classList.add('hidden');
        layerItems.forEach(item => item.classList.remove('active'));

        // Restore menuToggle button to hamburger menu shape and change label back to "레이더"
        menuToggle.classList.remove('windy-active');
        if (menuIconContainer) {
            menuIconContainer.innerHTML = hamburgerIcon;
        }
        if (menuLabel) {
            menuLabel.textContent = '날씨 레이어';
        }

        // Collapse menu
        layersList.classList.add('collapsed');
        menuToggle.classList.remove('active');

        // Re-enable Kakao Map navigation controls
        const ctrlZoomIn = document.getElementById('map-control-zoom-in');
        const ctrlZoomOut = document.getElementById('map-control-zoom-out');
        const ctrlLocation = document.getElementById('map-control-location');
        if (ctrlZoomIn) ctrlZoomIn.disabled = false;
        if (ctrlZoomOut) ctrlZoomOut.disabled = false;
        if (ctrlLocation) ctrlLocation.disabled = false;
    };

    // Layer item click handler
    layerItems.forEach(layerItem => {
        layerItem.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            
            const isActive = layerItem.classList.contains('active');
            if (!isActive) {
                updateIframeLayer(layerItem);
            }
        });
    });

    // Close overlay button handler
    closeBtn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        closeOverlay();
    });
}

// === Map Controls (Right Side Panel) ===
function initMapControls() {
    // 모드 전환은 하단 탭이 맡는다. 지도에는 지도에만 필요한 조작(줌·날씨)만 둔다.
    const zoomInBtn = document.getElementById('map-control-zoom-in');
    const zoomOutBtn = document.getElementById('map-control-zoom-out');
    const weatherBtn = document.getElementById('map-control-weather');

    if (zoomInBtn) {
        zoomInBtn.addEventListener('click', () => {
            if (!map) return;
            const currentLevel = map.getLevel();
            if (currentLevel > 1) {
                map.setLevel(currentLevel - 1, { animate: true });
                if (syncWindyMap) {
                    syncWindyMap();
                }
            }
        });
    }

    if (zoomOutBtn) {
        zoomOutBtn.addEventListener('click', () => {
            if (!map) return;
            const currentLevel = map.getLevel();
            if (currentLevel < MAP_MAX_OUT_LEVEL) {
                map.setLevel(currentLevel + 1, { animate: true });
                if (syncWindyMap) {
                    syncWindyMap();
                }
            }
        });
    }

    if (weatherBtn) {
        weatherBtn.addEventListener('click', () => {
            if (!map) return;
            const center = map.getCenter();
            const lat = center.getLat();
            const lng = center.getLng();
            
            // Show address using Geocoder
            const geocoder = new kakao.maps.services.Geocoder();
            geocoder.coord2Address(lng, lat, (result, status) => {
                if (status === kakao.maps.services.Status.OK) {
                    const addr = result[0].address;
                    const addressName = addr.address_name;
                    openMapWeatherPanel(lat, lng, addressName);
                } else {
                    openMapWeatherPanel(lat, lng, '선택한 지도 중심');
                }
            });
        });
    }
}

// === Map Weather Panel Rendering ===
function openMapWeatherPanel(lat, lng, addressName) {
    const layer = $('#weather-layer');
    const content = layer?.querySelector('.weather-content');
    if (!layer || !content) return;

    layer.classList.remove('world-tour-layer');
    content.classList.remove('world-tour-content');
    document.body.classList.remove('world-tour-active');
    
    // Set the weather coordinates to the map center
    state.center.lat = lat;
    state.center.lng = lng;
    
    const weatherTitle = $('#weather-title');
    if (weatherTitle) {
        weatherTitle.innerHTML = `<span style="color: var(--accent)">${escapeHtml(addressName)}</span> 날씨 정보<div style="font-size:12px;font-weight:normal;color:var(--text-secondary);margin-top:4px;">📍 선택 지도 중심 위치</div>`;
    }
    
    // Open the modal
    layer.classList.add('active');
    $('#weather-btn')?.classList.add('active');
    $('#dim-overlay').classList.add('active');
    document.body.classList.add('panel-overlay-open');
    
    fetchWeather();
}

// === KMA precipitation/snow overlay (domestic Kakao map) ===
// Loads data/kma_precip_current.json (refreshed every 30min by a GHA) and
// renders graduated circles colored by pty (rain/snow) and sized by amount.
// Toggle button sits next to the weather button so users can opt-in.

const KMA_PRECIP_DATA_URL = 'data/kma_precip_current.json';
let kmaPrecipOverlays = [];
let kmaPrecipData = null;
let kmaPrecipFetchPromise = null;
let kmaPrecipVisible = false;

function getKmaPtyStyle(point) {
    const pty = point.pty;
    const rain = point.rainMm6h || 0;
    const snow = point.snowCm6h || 0;
    if (pty === 'snow' || pty === 'snow_flurry') {
        return {
            color: '#c5d9f1',
            stroke: '#3b82f6',
            label: snow > 0 ? `❄ ${snow.toFixed(1)}cm` : '❄ 눈',
            value: snow,
            radiusBase: 16 + Math.min(snow * 6, 40)
        };
    }
    if (pty === 'sleet' || pty === 'drizzle_sleet') {
        return {
            color: '#bae6fd',
            stroke: '#0ea5e9',
            label: `🌨 ${rain.toFixed(1)}mm`,
            value: rain,
            radiusBase: 14 + Math.min(rain * 3, 30)
        };
    }
    if (pty === 'rain' || pty === 'drizzle') {
        return {
            color: '#93c5fd',
            stroke: '#2563eb',
            label: rain > 0 ? `🌧 ${rain.toFixed(1)}mm` : '🌧 비',
            value: rain,
            radiusBase: 14 + Math.min(rain * 3, 30)
        };
    }
    return null; // no precip — skip
}

async function loadKmaPrecipData() {
    if (kmaPrecipData) return kmaPrecipData;
    if (kmaPrecipFetchPromise) return kmaPrecipFetchPromise;
    kmaPrecipFetchPromise = fetch(`${KMA_PRECIP_DATA_URL}?v=${APP_BUILD_VERSION}`, { cache: 'no-cache' })
        .then(r => r.ok ? r.json() : null)
        .then(json => { kmaPrecipData = json; return json; })
        .catch(err => { console.warn('[KMA] failed to load precip grid:', err); return null; });
    return kmaPrecipFetchPromise;
}

function clearKmaPrecipOverlays() {
    kmaPrecipOverlays.forEach(o => {
        try { o.setMap(null); } catch (_) {}
    });
    kmaPrecipOverlays = [];
}

async function renderKmaPrecipOverlays() {
    if (!map || !window.kakao?.maps) return;
    clearKmaPrecipOverlays();
    const data = await loadKmaPrecipData();
    if (!data || !Array.isArray(data.points)) return;

    let hasAny = false;
    const renderedLatLngs = [];
    data.points.forEach(point => {
        const style = getKmaPtyStyle(point);
        if (!style) return;
        hasAny = true;
        const latLng = new kakao.maps.LatLng(point.lat, point.lng);
        renderedLatLngs.push(latLng);

        const circle = new kakao.maps.Circle({
            center: latLng,
            radius: style.radiusBase * 200,
            strokeWeight: 2,
            strokeColor: style.stroke,
            strokeOpacity: 0.7,
            strokeStyle: 'solid',
            fillColor: style.color,
            fillOpacity: 0.32
        });
        circle.setMap(map);
        kmaPrecipOverlays.push(circle);

        const overlay = new kakao.maps.CustomOverlay({
            position: latLng,
            content: `<div class="kma-precip-label" title="${point.name} · ${point.wfKor || ''}">${style.label}<span class="kma-precip-city">${point.name}</span></div>`,
            yAnchor: 0.5,
            zIndex: 5
        });
        overlay.setMap(map);
        kmaPrecipOverlays.push(overlay);
    });

    updateKmaPrecipEmptyHint(!hasAny);
    updateKmaPrecipButtonLabel(renderedLatLngs.length);

    // When the user just turned the toggle on, frame the map around the
    // precipitation points so they can see something change — otherwise
    // the toggle feels broken when the user happens to be staring at a
    // dry region. Only fits once per enable; subsequent renders leave
    // the user's pan/zoom alone.
    if (hasAny && kmaPrecipShouldFitOnNextRender) {
        kmaPrecipShouldFitOnNextRender = false;
        const bounds = new kakao.maps.LatLngBounds();
        renderedLatLngs.forEach(ll => bounds.extend(ll));
        try { map.setBounds(bounds); } catch (_) { /* tolerate */ }
    }
}

// Set true on every enable so the next render frames the rain points.
let kmaPrecipShouldFitOnNextRender = false;

function updateKmaPrecipButtonLabel(activeCount) {
    const btn = document.getElementById('kma-precip-toggle');
    if (!btn) return;
    const label = btn.querySelector('.kma-precip-toggle-label');
    if (!label) return;
    if (kmaPrecipVisible && activeCount > 0) {
        label.textContent = `강수 ${activeCount}곳`;
    } else if (kmaPrecipVisible) {
        label.textContent = '강수 없음';
    } else {
        label.textContent = '강수';
    }
}

function updateKmaPrecipEmptyHint(empty) {
    let hint = document.getElementById('kma-precip-empty-hint');
    if (empty && kmaPrecipVisible) {
        if (!hint) {
            hint = document.createElement('div');
            hint.id = 'kma-precip-empty-hint';
            hint.className = 'kma-precip-empty-hint';
            hint.textContent = '☀ 현재 비/눈 예보 없음';
            const mapView = document.getElementById('map-view');
            if (mapView) mapView.appendChild(hint);
        }
    } else if (hint) {
        hint.remove();
    }
}

function setKmaPrecipVisible(visible) {
    const wasVisible = kmaPrecipVisible;
    kmaPrecipVisible = visible;
    const btn = document.getElementById('kma-precip-toggle');
    if (btn) {
        btn.classList.toggle('active', visible);
        btn.setAttribute('aria-pressed', visible ? 'true' : 'false');
        btn.title = visible ? '강수/적설 오버레이 끄기' : '강수/적설 오버레이 보기';
    }
    if (visible) {
        // Only frame the precip points on a fresh enable, not on
        // subsequent re-renders from data refresh / map move handlers.
        if (!wasVisible) kmaPrecipShouldFitOnNextRender = true;
        renderKmaPrecipOverlays();
    } else {
        clearKmaPrecipOverlays();
        updateKmaPrecipEmptyHint(false);
        updateKmaPrecipButtonLabel(0);
    }
    try { localStorage.setItem('cctv_kma_precip_visible', visible ? '1' : '0'); } catch (_) {}
}

// === Multi-CCTV compare mode ("전국 주요 도시") ===
// Curated city → CCTV id mapping. Picked by nearest-distance + source quality
// at curation time. Falls back gracefully if any id has been removed.
const NATIONAL_COMPARE_CAMERAS = [
    { city: '서울', cctvId: 'TOPIS_190' },
    { city: '부산', cctvId: 'BUSAN_CTV0000016' },
    { city: '대구', cctvId: 'DAEGU_49' },
    { city: '인천', cctvId: 'INCHEON_39' },
    { city: '광주', cctvId: 'GWANGJU_CCTV000061' },
    { city: '대전', cctvId: 'E07048' },
    { city: '울산', cctvId: 'ULSAN_298' },
    { city: '제주', cctvId: 'L380020' }
];

let compareModeActive = false;
let compareLayer = null;

function getCompareCameras() {
    return NATIONAL_COMPARE_CAMERAS
        .map(entry => ({ ...entry, cctv: findCctvById(entry.cctvId) }))
        .filter(entry => entry.cctv);
}

function openCompareMode() {
    if (compareModeActive) return;
    compareModeActive = true;

    if (!compareLayer) {
        compareLayer = document.createElement('div');
        compareLayer.id = 'compare-layer';
        compareLayer.className = 'compare-layer';
        compareLayer.innerHTML = `
            <div class="compare-layer-header">
                <div>
                    <h2>전국 주요 도시 라이브</h2>
                    <p>같은 시각, 8개 광역시·도청 인근 카메라</p>
                </div>
                <button class="compare-layer-close" id="compare-layer-close" title="닫기" aria-label="비교 모드 닫기">×</button>
            </div>
            <div class="compare-grid" id="compare-grid"></div>
        `;
        document.body.appendChild(compareLayer);
        compareLayer.querySelector('#compare-layer-close').addEventListener('click', closeCompareMode);
    }

    const grid = compareLayer.querySelector('#compare-grid');
    grid.innerHTML = '';

    const entries = getCompareCameras();
    if (!entries.length) {
        grid.innerHTML = '<div class="compare-empty">비교할 추천 카메라를 불러오지 못했습니다. 새로고침 후 다시 시도해 주세요.</div>';
    }

    entries.forEach(entry => {
        const tile = document.createElement('div');
        tile.className = 'compare-tile';
        tile.dataset.cctvId = entry.cctv.id;
        const parsed = parseCctvLabel(entry.cctv.name || '');
        const sourceMeta = getSourceMeta(entry.cctv);
        tile.innerHTML = `
            <div class="compare-tile-header">
                <span class="compare-tile-city">${escapeHtml(entry.city)}</span>
                <span class="compare-tile-meta">
                    <span class="source-dot" style="background:${sourceMeta.color}" aria-hidden="true"></span>
                    <span>${renderCctvRouteBadgesHtml(parsed)}${escapeHtml(parsed.main)}${parsed.direction ? ` (${escapeHtml(parsed.direction)})` : ''}</span>
                </span>
                <button class="compare-tile-expand" type="button" title="크게 보기" aria-label="${escapeHtml(entry.city)} 카메라 크게 보기">⤢</button>
            </div>
            <div class="compare-tile-media"></div>
        `;
        const media = tile.querySelector('.compare-tile-media');
        const video = createVideoElement(entry.cctv);
        media.appendChild(video);
        if (video.tagName === 'VIDEO') {
            video.muted = true;
            video.dataset.activeCctvId = entry.cctv.id;
            video.dataset.sourceIndex = '0';
            video._activeCctv = entry.cctv;
            scheduleVideoHealthProbe(media, entry.cctv, video);
        }
        tile.querySelector('.compare-tile-expand').addEventListener('click', () => {
            closeCompareMode();
            openVideoLayer(entry.cctv);
        });
        grid.appendChild(tile);
    });

    compareLayer.classList.add('active');
    document.body.classList.add('compare-mode-active');
}

function closeCompareMode() {
    compareModeActive = false;
    if (!compareLayer) return;
    // Cleanup video elements to release HLS workers, sockets, etc.
    compareLayer.querySelectorAll('.compare-tile-media').forEach(media => cleanupVideo(media));
    compareLayer.classList.remove('active');
    document.body.classList.remove('compare-mode-active');
}

// lucide-cctv icon — used for the "전국 주요 도시 라이브" button on both the
// desktop header and inside the mobile search-results compact panel.
const COMPARE_MODE_ICON_SVG = `
    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-cctv-icon lucide-cctv" aria-hidden="true">
        <path d="M16.75 12h3.632a1 1 0 0 1 .894 1.447l-2.034 4.069a1 1 0 0 1-1.708.134l-2.124-2.97"/>
        <path d="M17.106 9.053a1 1 0 0 1 .447 1.341l-3.106 6.211a1 1 0 0 1-1.342.447L3.61 12.3a2.92 2.92 0 0 1-1.3-3.91L3.69 5.6a2.92 2.92 0 0 1 3.92-1.3z"/>
        <path d="M2 19h3.76a2 2 0 0 0 1.8-1.1L9 15"/>
        <path d="M2 21v-4"/>
        <path d="M7 9h.01"/>
    </svg>
`;

function initCompareModeButton() {
    // 전국 주요 도시 라이브 feature removed per user request — function
    // is now a no-op AND defensively removes any leftover button node
    // a cached older bundle might have injected.
    document.getElementById('compare-mode-btn')?.remove?.();
}

function initKmaPrecipOverlay() {
    document.getElementById('kma-precip-toggle')?.remove();
    document.getElementById('kma-precip-empty-hint')?.remove();
    clearKmaPrecipOverlays();
    kmaPrecipVisible = false;
    try { localStorage.removeItem('cctv_kma_precip_visible'); } catch (_) {}
}

// 지도 마커 — 전국 카메라를 모두 대상으로 하되, 화면 안의 묶음(둥근 네모)과 낱개(원)만 그린다.
// 묶음은 전국 좌표에 고정된 격자로 계산하므로 지도를 옮겨도 다시 짜이지 않는다.
function projectMapPoint(lat, lng) {
    return { x: lng * 89500, y: lat * 110950 }; // 국내 위도에서의 대략적인 m 좌표
}

function getMapMetersPerPixel(level) {
    return Math.pow(2, level - 3); // Kakao 지도: 3레벨 = 1px 당 약 1m
}

/** items: [{x, y, ...}] → [{key, x, y, items}]. 낱개는 items.length === 1. */
function clusterMapPoints(items, level) {
    const metersPerPixel = getMapMetersPerPixel(level);
    if (level <= MAP_SINGLE_LEVEL) {
        return items.map(item => ({ key: `s:${item.id}`, x: item.x, y: item.y, items: [item] }));
    }
    const spacing = getMapClusterSpacing(level);
    const cellSize = spacing.cell * metersPerPixel;
    const cells = new Map();
    items.forEach(item => {
        const cx = Math.floor(item.x / cellSize);
        const cy = Math.floor(item.y / cellSize);
        const key = `${cx}:${cy}`;
        let cell = cells.get(key);
        if (!cell) cells.set(key, cell = { cx, cy, sx: 0, sy: 0, items: [] });
        cell.sx += item.x;
        cell.sy += item.y;
        cell.items.push(item);
    });
    // 격자 경계에 걸려 겹쳐 보이는 이웃 묶음은 큰 쪽으로 합친다.
    const minGap = spacing.gap * metersPerPixel;
    const order = [...cells.values()].sort((a, b) => b.items.length - a.items.length || a.cx - b.cx || a.cy - b.cy);
    order.forEach(cell => {
        if (cell.merged) return;
        for (let dx = -1; dx <= 1; dx += 1) {
            for (let dy = -1; dy <= 1; dy += 1) {
                const other = (dx || dy) && cells.get(`${cell.cx + dx}:${cell.cy + dy}`);
                if (!other || other.merged || other.items.length > cell.items.length) continue;
                const gapX = other.sx / other.items.length - cell.sx / cell.items.length;
                const gapY = other.sy / other.items.length - cell.sy / cell.items.length;
                if (Math.hypot(gapX, gapY) >= minGap) continue;
                other.merged = true;
                cell.sx += other.sx;
                cell.sy += other.sy;
                cell.items = cell.items.concat(other.items);
            }
        }
    });
    return order.filter(cell => !cell.merged).map(cell => ({
        key: cell.items.length === 1 ? `s:${cell.items[0].id}` : `c:${level}:${cell.cx}:${cell.cy}`,
        x: cell.sx / cell.items.length,
        y: cell.sy / cell.items.length,
        items: cell.items
    }));
}

const mapPointCache = { source: null, hideUnavailable: null, points: [], hiddenPoints: [], byLevel: new Map() };

function invalidateMapPointCache() {
    mapPointCache.source = null;
    mapPointCache.byLevel.clear();
}

/**
 * 지도 마커가 빨간 슬래시(확정 실패)로 그려지는 카메라인가.
 * 기본 숨김 대상 판정은 renderMapMarkers 의 isMarkerFailureState 와 같은 기준을
 * 쓰되, 카메라 2만 대를 한 번에 판정하므로 display-health 의 danger 조건을 조회
 * 없이 재현한다(재생 중인 카메라 판정은 getMapPoints 가 한 번만 모아 거른다).
 */
function isUnavailableMapCamera(cctv) {
    if (!cctv) return false;
    if (isKnownUnavailableCamera(cctv)) return true;
    const health = getCameraHealthMeta(cctv);
    // 지역/소스 집계 경고(DOWN 등)는 개별 카메라 고장으로 보지 않는다(display-health 와 같은 규칙).
    if (health?.tone === 'danger' && !isAggregateOnlyHealthWarning(cctv, health)) return true;
    if (['PROBE_FAILING', 'CAMERA_CRITICAL', 'CAMERA_INVESTIGATE', 'UNSUPPORTED', 'QUALITY_DOWN', 'PLAYBACK_ERROR'].includes(health?.status)) return true;
    const playbackHealth = cctv.id ? state.cameraPlaybackHealth.get(cctv.id) : null;
    if (playbackHealth && isStoredPlaybackHealthFresh(playbackHealth)
        && (playbackHealth.status === 'PLAYBACK_ERROR' || playbackHealth.tone === 'danger')) return true;
    const metrics = normalizeQualitySummary(getCameraQualitySummary(cctv));
    if (metrics && isRecentQualityEvidence(metrics) && metrics.samples >= 5
        && (metrics.failureRate >= 0.25 || metrics.successRate < 0.72)) return true;
    return false;
}

/** 지금 실제 프레임이 나오고 있는 <video> 의 카메라 id 집합(한 번의 DOM 조회). */
function getCurrentlyPlayingCameraIds() {
    const ids = new Set();
    if (typeof document === 'undefined') return ids;
    document.querySelectorAll('video[data-active-cctv-id]').forEach(video => {
        if (video.readyState >= 2 && video.videoWidth > 0 && video.dataset.activeCctvId) {
            ids.add(video.dataset.activeCctvId);
        }
    });
    return ids;
}

/** 같은 장면(이름+근접) 중복을 하나만 남기고 지도 좌표 목록으로 만든다. */
function collectMapPoints(cameras) {
    const scenes = new Map();
    const points = [];
    const cellMeters = SAME_SCENE_PROXIMITY_KM * 1000;
    cameras
        // 재생이 확인된 카메라가 대표로 남도록 먼저 본다(1 재생 확인, 0 기록 없음, 2 반복 실패).
        .sort((a, b) => [1, 0, 2][a._probeVerdict || 0] - [1, 0, 2][b._probeVerdict || 0])
        .forEach(cctv => {
            const { x, y } = projectMapPoint(cctv.lat, cctv.lng);
            const name = normalizeCctvSceneName(cctv.name);
            if (name.length >= 2) {
                const cx = Math.floor(x / cellMeters);
                const cy = Math.floor(y / cellMeters);
                for (let dx = -1; dx <= 1; dx += 1) {
                    for (let dy = -1; dy <= 1; dy += 1) {
                        const same = scenes.get(`${name}|${cx + dx}:${cy + dy}`);
                        if (same && same.some(p => Math.hypot(p.x - x, p.y - y) <= cellMeters)) return;
                    }
                }
                const key = `${name}|${cx}:${cy}`;
                if (!scenes.has(key)) scenes.set(key, []);
                scenes.get(key).push({ x, y });
            }
            points.push({ id: cctv.id, x, y, cctv });
        });
    return points;
}

/**
 * 지도에 올릴 전국 카메라. 주소가 아예 없는 카메라와, 여러 기관이 함께 올린 같은 장면은 하나만 남긴다.
 * 비활성·404(확정 실패) 마커는 범례 토글(state.showUnavailableCameras)이 OFF 이면 빼고,
 * 숨긴 카메라는 화면 밖 안내(숨김 대수) 계산을 위해 hiddenPoints 에 따로 담는다.
 */
function getMapPoints() {
    const hideUnavailable = !state.showUnavailableCameras;
    if (mapPointCache.source === state.cctvData && mapPointCache.hideUnavailable === hideUnavailable) return mapPointCache.points;
    const candidates = (state.cctvData || [])
        .filter(cctv => cctv && cctv.id && !cctv._noUrl && CctvVisibilityEngine.isVisibleOnMap(cctv)
            && Number.isFinite(cctv.lat) && Number.isFinite(cctv.lng));
    const playingIds = getCurrentlyPlayingCameraIds();
    const visibleCameras = [];
    const hiddenCameras = [];
    candidates.forEach(cctv => {
        // 지금 이 화면에서 프레임이 나오고 있는 카메라는 실패로 보지 않는다(display-health 와 같음).
        if (hideUnavailable && !playingIds.has(cctv.id) && isUnavailableMapCamera(cctv)) hiddenCameras.push(cctv);
        else visibleCameras.push(cctv);
    });
    mapPointCache.source = state.cctvData;
    mapPointCache.hideUnavailable = hideUnavailable;
    mapPointCache.points = collectMapPoints(visibleCameras);
    mapPointCache.hiddenPoints = hideUnavailable ? collectMapPoints(hiddenCameras) : [];
    mapPointCache.byLevel.clear();
    return mapPointCache.points;
}

/** 범례 토글: 비활성·404 마커를 다시 보이거나 숨긴다(선택을 localStorage 에 저장). */
function applyUnavailableMarkerVisibility(showUnavailable) {
    state.showUnavailableCameras = Boolean(showUnavailable);
    const toggle = $('#map-unavailable-toggle');
    if (toggle) toggle.checked = state.showUnavailableCameras;
    try {
        localStorage.setItem(SHOW_UNAVAILABLE_CAMERAS_STORAGE_KEY, state.showUnavailableCameras ? '1' : '0');
    } catch (_) { /* storage unavailable */ }
    invalidateMapPointCache();
    renderMapMarkers();
}

function hideNearbyMapMarkers() {
    state.mapItems.forEach(item => { try { item.view.setMap(null); } catch (_) {} });
    state.mapItems.clear();
}

function renderMapMarkers() {
    if (!map) return;
    // 노선 보기 중에는 근처 카메라 마커를 덮어쓰지 않는다(노선 마커만 유지).
    if (state.highwayRouteActive) {
        hideNearbyMapMarkers();
        return;
    }
    const container = $('#kakao-map');
    const width = container?.clientWidth || 0;
    const height = container?.clientHeight || 0;
    if (!width || !height) return; // 지도 탭이 숨어 있으면 그리지 않는다. 탭을 열 때 다시 부른다.

    const level = map.getLevel();
    const points = getMapPoints();
    if (!mapPointCache.byLevel.has(level)) mapPointCache.byLevel.set(level, clusterMapPoints(points, level));

    const bounds = map.getBounds();
    const sw = projectMapPoint(bounds.getSouthWest().getLat(), bounds.getSouthWest().getLng());
    const ne = projectMapPoint(bounds.getNorthEast().getLat(), bounds.getNorthEast().getLng());
    const inside = (p, padX = 0, padY = 0) => p.x >= sw.x - padX && p.x <= ne.x + padX && p.y >= sw.y - padY && p.y <= ne.y + padY;
    // 끌어 옮기는 동안 가장자리가 비지 않도록 화면 밖을 조금 더 그려 둔다.
    const visible = mapPointCache.byLevel.get(level).filter(group => inside(group, (ne.x - sw.x) * 0.2, (ne.y - sw.y) * 0.2));

    const nextKeys = new Set(visible.map(group => group.key));
    state.mapItems.forEach((item, key) => {
        if (nextKeys.has(key)) return;
        try { item.view.setMap(null); } catch (_) {}
        state.mapItems.delete(key);
    });

    const metersPerPixel = getMapMetersPerPixel(level);
    const stacked = new Map();
    visible.forEach(group => {
        const previous = state.mapItems.get(group.key);
        if (group.items.length > 1) {
            if (!previous) state.mapItems.set(group.key, { view: createMapClusterOverlay(group) });
            return;
        }
        const cctv = group.items[0].cctv;
        // 같은 자리에 선 카메라는 옆으로 나란히 비껴 놓아 모두 누를 수 있게 한다.
        let { lat, lng } = cctv;
        if (level <= MAP_SINGLE_LEVEL) {
            const spot = `${lat.toFixed(4)}:${lng.toFixed(4)}`;
            const order = stacked.get(spot) || 0;
            stacked.set(spot, order + 1);
            lng += ((order % 4) * 30 * metersPerPixel) / 89500;
            lat -= (Math.floor(order / 4) * 30 * metersPerPixel) / 110950;
        }
        const health = getCameraDisplayHealthMeta(cctv, getCameraHealthMeta(cctv));
        const parsedMarker = parseCctvLabel(cctv.name);
        const markerName = [parsedMarker.badges.join(' '), `${parsedMarker.main}${parsedMarker.direction ? ` (${parsedMarker.direction})` : ''}`].filter(Boolean).join(' · ');
        const title = `${markerName} · ${health.shortLabel}`;
        const isSelected = state.activeCctvId === cctv.id;
        const look = `${health.tone}|${isMarkerFailureState(cctv, health) ? 'failure' : 'active'}|${isSelected ? 'selected' : 'default'}|${title}`;
        const position = new kakao.maps.LatLng(lat, lng);
        if (previous) {
            previous.view.setPosition(position);
            if (previous.look !== look) {
                previous.view.setImage(createCameraMarkerImage(cctv, health, isSelected));
                previous.view.setTitle(title);
                try { previous.view.setZIndex(isSelected ? 10 : 1); } catch (_) {}
                previous.look = look;
            }
            return;
        }
        const marker = new kakao.maps.Marker({
            map,
            position,
            title,
            image: createCameraMarkerImage(cctv, health, isSelected),
            zIndex: isSelected ? 10 : 1
        });
        kakao.maps.event.addListener(marker, 'click', () => openVideoLayer(cctv));
        state.mapItems.set(group.key, { view: marker, look });
    });

    const hiddenInView = mapPointCache.hiddenPoints.filter(point => inside(point)).length;
    updateMapCameraCount(points.filter(point => inside(point)).length, points.length, hiddenInView);
}

function createCameraMarkerImage(cctv, health, isSelected = false) {
    // D안: 출처(YouTube 포함)와 세부 톤에 상관없이 같은 밝은 그린·화이트 팔레트를 쓴다.
    // 빨간색은 '확정 실패'에만 쓴다.
    return createHealthMarkerImage(health, cctv, isSelected);
}

function createMapClusterOverlay(group) {
    const count = group.items.length;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `map-cluster${count >= 1000 ? ' is-xl' : count >= 100 ? ' is-lg' : count < 10 ? ' is-sm' : ''}`;
    button.textContent = count.toLocaleString('ko-KR');
    button.setAttribute('aria-label', `카메라 ${count.toLocaleString('ko-KR')}대 묶음, 눌러서 확대`);
    button.addEventListener('click', event => {
        event.stopPropagation();
        zoomIntoMapCluster(group.items);
    });
    return new kakao.maps.CustomOverlay({
        map,
        position: new kakao.maps.LatLng(group.y / 110950, group.x / 89500),
        content: button,
        xAnchor: 0.5,
        yAnchor: 0.5,
        zIndex: 5,
        clickable: true
    });
}

/** 묶음 안의 카메라가 화면에 꽉 차는 레벨. 항상 지금보다 한 단계 이상 가까워진다. */
function getMapClusterTargetLevel(spanX, spanY, width, height, currentLevel) {
    const metersPerPixel = Math.max(spanX / (width * 0.7), spanY / (height * 0.6), 0.001);
    const fitLevel = Math.ceil(Math.log2(metersPerPixel) + 3);
    return Math.min(currentLevel - 1, Math.max(MAP_SINGLE_LEVEL, fitLevel));
}

function zoomIntoMapCluster(items) {
    const xs = items.map(item => item.x);
    const ys = items.map(item => item.y);
    const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
    const container = $('#kakao-map');
    map.setLevel(getMapClusterTargetLevel(maxX - minX, maxY - minY, container.clientWidth, container.clientHeight, map.getLevel()));
    map.setCenter(new kakao.maps.LatLng((minY + maxY) / 2 / 110950, (minX + maxX) / 2 / 89500));
}

function updateMapCameraCount(inView, total, hiddenInView = 0) {
    const label = $('#map-camera-count');
    if (label) label.textContent = `이 화면 ${inView.toLocaleString('ko-KR')}대`;
    const totalLabel = $('#map-camera-total');
    if (totalLabel) totalLabel.textContent = `전국 카메라 ${total.toLocaleString('ko-KR')}대`;
    const hidden = Math.max(0, Number(hiddenInView) || 0);
    const hiddenInline = $('#map-hidden-unavailable-count');
    if (hiddenInline) {
        hiddenInline.hidden = hidden === 0;
        hiddenInline.textContent = hidden ? `· ${hidden.toLocaleString('ko-KR')}대 숨김` : '';
    }
    const hiddenNote = $('#map-hidden-unavailable-note');
    if (hiddenNote) {
        hiddenNote.hidden = hidden === 0;
        hiddenNote.textContent = hidden ? `현재 화면 비활성·404 ${hidden.toLocaleString('ko-KR')}대 숨김` : '';
    }
}

// D안 지도 마커: 밝은 그린·화이트.
// 개별 활성 카메라 = 화이트 원형 + 그린 테두리 + 그린 닷 렌즈(흰 점·밝은 그린 반짝임).
// 선택 = 솔리드 그린 원 + 화이트 테두리(반전) + 반투명 그린 헤일로·링.
// 확정 실패 = 화이트 원형 + 레드 테두리 + 그레이 렌즈 + 화이트 컷아웃 레드 사선.
// 클러스터(둥근 네모)는 CSS(.map-cluster)에서 그린 스쿼클 + 흰 테두리 + 흰 숫자로 그린다.
// 세부 상태(프레임 확인됨·확인 전·주의 등)는 마커 클릭 후 영상 패널/상세 카드에서 보여 준다.
const MAP_MARKER_PALETTE = {
    body: '#ffffff',
    outline: '#16a34a',
    lens: '#16a34a',
    lensCore: '#ffffff',
    sparkle: '#4ade80',
    selectedBody: '#16a34a',
    selectedOutline: '#ffffff',
    selectedLens: '#ffffff',
    selectedLensCore: '#16a34a',
    selectedBorder: '#16a34a',
    selectedHalo: 'rgba(22, 163, 74, 0.22)',
    failureBody: '#ffffff',
    failure: '#e11d48',
    failureLens: '#94a3b8',
    failureHalo: 'rgba(225, 29, 72, 0.20)',
    shadow: 'rgba(15, 23, 42, 0.32)',
    failureShadow: 'rgba(225, 29, 72, 0.28)'
};
// 마커 SVG 설계 좌표계(중앙 19,19). viewBox가 렌더 크기로 확대하므로
// 추가 scale() 변환을 겹치면 안 된다(#195: 이중 확대로 선택 마커 링이 잘렸음).
const MAP_MARKER_DESIGN_SIZE = 38;
const MAP_MARKER_SIZE = 40;
const MAP_MARKER_SELECTED_SIZE = 60;
// 선택 마커는 그린 헤일로(본체 밖 약 4.7)와 그림자가 SVG 경계에 닿지 않도록
// viewBox를 사방 4만큼 넓혀 그린다(잘림 0px).
const MAP_MARKER_SELECTED_PAD = 4;

function isMarkerFailureState(cctv, health) {
    if (health?.tone === 'danger' || health?.status === 'UNSUPPORTED' || health?.status === 'DISPLAY_DANGER') return true;
    if (cctv && String(cctv.status || '').toLowerCase() === 'disabled') return true;
    if (cctv && typeof isKnownUnavailableCamera === 'function' && isKnownUnavailableCamera(cctv)) return true;
    return false;
}

function buildHealthMarkerSvg(isSelected, failure = false) {
    const P = MAP_MARKER_PALETTE;
    const size = isSelected ? MAP_MARKER_SELECTED_SIZE : MAP_MARKER_SIZE;
    const pad = isSelected ? MAP_MARKER_SELECTED_PAD : 0;
    const box = MAP_MARKER_DESIGN_SIZE + pad * 2;
    const shadowId = `marker-shadow-${failure ? 'failure' : 'active'}-${isSelected ? 'selected' : 'default'}`;
    const shadow = failure ? P.failureShadow : P.shadow;

    // 선택: 반투명 그린 헤일로 + 그린 링. viewBox 사방 여유(4) 안에 들어가 잘리지 않는다.
    const halo = isSelected
        ? `<circle cx="19" cy="19" r="18.4" fill="${failure ? P.failureHalo : P.selectedHalo}" stroke="${failure ? P.failure : P.selectedBorder}" stroke-width="1.5"/>`
        : '';

    let body;
    let lens;
    if (failure) {
        // 확정 실패: 화이트 원형 + 레드 테두리 + 흐린 그레이 렌즈 + 화이트 컷아웃 레드 사선
        body = `<circle cx="19" cy="19" r="13.9" fill="${P.failureBody}" stroke="${P.failure}" stroke-width="2.6" filter="url(#${shadowId})"/>`;
        lens = `
            <circle cx="19" cy="19" r="6.7" fill="none" stroke="${P.failureLens}" stroke-width="1.9"/>
            <circle cx="19" cy="19" r="3.8" fill="${P.failureLens}"/>
            <circle cx="17.9" cy="17.6" r="0.85" fill="${P.failureBody}"/>
            <line x1="11.2" y1="26.8" x2="26.8" y2="11.2" stroke="${P.failureBody}" stroke-width="4.2" stroke-linecap="round"/>
            <line x1="11.2" y1="26.8" x2="26.8" y2="11.2" stroke="${P.failure}" stroke-width="2.3" stroke-linecap="round"/>`;
    } else if (isSelected) {
        // 선택(반전): 솔리드 그린 원 + 화이트 테두리 + 흰색 링(원판) + 그린 중앙 점
        body = `<circle cx="19" cy="19" r="13.4" fill="${P.selectedBody}" stroke="${P.selectedOutline}" stroke-width="2.8" filter="url(#${shadowId})"/>`;
        lens = `
            <circle cx="19" cy="19" r="7.2" fill="${P.selectedLens}"/>
            <circle cx="19" cy="19" r="3.1" fill="${P.selectedLensCore}"/>`;
    } else {
        // 개별 기본: 화이트 원형 + 그린 테두리 + 그린 닷 렌즈(흰 중앙 점 + 우상단 밝은 그린 반짝임)
        body = `<circle cx="19" cy="19" r="13.9" fill="${P.body}" stroke="${P.outline}" stroke-width="2.6" filter="url(#${shadowId})"/>`;
        lens = `
            <circle cx="19" cy="19" r="6.7" fill="${P.lens}"/>
            <circle cx="19" cy="19" r="2.15" fill="${P.lensCore}"/>
            <circle cx="23.4" cy="14.6" r="1.6" fill="${P.sparkle}"/>`;
    }

    return `
        <svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${-pad} ${-pad} ${box} ${box}">
            <defs>
                <filter id="${shadowId}" x="-30%" y="-30%" width="160%" height="160%">
                    <feDropShadow dx="0" dy="1.2" stdDeviation="1.15" flood-color="${shadow}"/>
                </filter>
            </defs>
            ${halo}
            ${body}
            ${lens}
        </svg>
    `.trim();
}

function createHealthMarkerImage(health, cctv = null, isSelected = false) {
    if (!window.kakao || !kakao.maps) return null;

    const failure = isMarkerFailureState(cctv, health);
    const variant = `${failure ? 'failure' : 'active'}:${isSelected ? 'selected' : 'default'}`;
    if (markerImageCache.has(variant)) {
        return markerImageCache.get(variant);
    }

    const size = isSelected ? MAP_MARKER_SELECTED_SIZE : MAP_MARKER_SIZE;
    const svg = buildHealthMarkerSvg(isSelected, failure);
    const image = new kakao.maps.MarkerImage(
        `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
        new kakao.maps.Size(size, size),
        { offset: new kakao.maps.Point(size / 2, size / 2) }
    );
    markerImageCache.set(variant, image);
    return image;
}

function getMarkerHealthColor(health, cctv = null) {
    return isMarkerFailureState(cctv, health) ? MAP_MARKER_PALETTE.failure : MAP_MARKER_PALETTE.outline;
}

function updateSearchMarker(lat, lng) {
    if (state.searchMarker) {
        state.searchMarker.setMap(null); // Remove existing
    }

    if (!map) return; // Will be created in initMap

    const imageSize = new kakao.maps.Size(64, 69); // Default size for this red marker
    const imageOption = { offset: new kakao.maps.Point(27, 69) };
    const markerImage = new kakao.maps.MarkerImage(SEARCH_MARKER_SRC, imageSize, imageOption);

    state.searchMarker = new kakao.maps.Marker({
        position: new kakao.maps.LatLng(lat, lng),
        image: markerImage,
        map: map,
        zIndex: 10, // 카메라 묶음에 가려지지 않게
        clickable: false // 아래 묶음·카메라를 누를 수 있게
    });
}

// === Weather ===
function toggleWeather() {
    const layer = $('#weather-layer');
    const btn = $('#weather-btn');
    if (!layer) return;
    const isOpen = layer.classList.contains('active');

    if (isOpen) {
        closeWeather({ restoreDomesticMap: true });
    } else {
        // Close search first
        $('#search-results')?.classList.remove('active');
        layer.classList.add('active');
        btn?.classList.add('active');
        $('#dim-overlay').classList.add('active');
        openWeatherPanel();
    }
}

function closeWeather(options = {}) {
    const layer = $('#weather-layer');
    const content = layer?.querySelector('.weather-content');
    const wasWorldTour = layer?.classList.contains('world-tour-layer');
    const restoreDomesticMap = options.restoreDomesticMap !== false;

    destroyWorldTourMap();
    layer?.classList.remove('active', 'world-tour-layer');
    content?.classList.remove('world-tour-content');
    document.body.classList.remove('world-tour-active');
    state.worldTourListOpen = false;
    updateWorldTourHeaderSwitch(null);
    $('#weather-btn')?.classList.remove('active');
    $('#dim-overlay')?.classList.remove('active');
    document.body.classList.remove('panel-overlay-open');
    const list = $('#weather-list');
    if (list) {
        cleanupWorldTourVideoPlayers(list);
        list.innerHTML = '';
    }

    if (wasWorldTour && restoreDomesticMap) {
        state.initialWorldTourId = null;
        switchMode(state.modeBeforeWorldTour || 'map');
    }
    if (wasWorldTour) syncModeTabToView();
}

function openWeatherPanel() {
    const layer = $('#weather-layer');
    const content = layer?.querySelector('.weather-content');
    layer?.classList.remove('world-tour-layer');
    content?.classList.remove('world-tour-content');
    document.body.classList.remove('world-tour-active');
    $('#weather-title').innerHTML = `<span style="color: var(--accent)">${escapeHtml(state.keyword)}</span> 주간 날씨`;
    fetchWeather();
}



// Returns Korean World Tour cams whose title/city/country/region matches the
// query — used so the domestic Kakao search box can surface global webcams
// hosted inside Korea (경복궁/광안대교/남산타워/롯데월드타워/해운대 등).
function searchWorldTourCamsByQuery(query, limit = 8) {
    const cams = (state.worldTourCams && state.worldTourCams.items)
        || (Array.isArray(state.worldTourCams) ? state.worldTourCams : []);
    if (!Array.isArray(cams) || !cams.length || !query) return [];
    const q = String(query).trim().toLowerCase();
    if (!q) return [];
    return cams
        .filter(cam => {
            if (cam.country !== 'South Korea') return false;
            const haystack = [cam.title, cam.city, cam.subtitle, cam.country]
                .filter(Boolean).map(s => String(s).toLowerCase()).join(' | ');
            return haystack.includes(q);
        })
        .slice(0, limit);
}

let worldTourCamsLoadPromise = null;

function isDeepVerifiedWorldTourItem(item) {
    // The deep (browser-level) audit writes deepPlaybackClass on every camera.
    // Only entries whose player actually delivered video are exposed; image
    // feeds, frame-blocked embeds and dead players stay out of the directory.
    const cls = String(item?.deepPlaybackClass || '').toLowerCase();
    if (!cls) return true; // not audited yet — keep the legacy behaviour
    return cls === 'video' || cls === 'video_after_tap';
}

async function loadWorldTourCams() {
    if (Array.isArray(state.worldTourCams)) return state.worldTourCams;

    // Multiple panels can request the same catalog during startup. Share one
    // request and let the build-versioned URL provide cache invalidation.
    if (!worldTourCamsLoadPromise) {
        worldTourCamsLoadPromise = (async () => {
            const response = await fetch(WORLD_TOUR_DATA_URL, { cache: 'force-cache' });
            if (!response.ok) throw new Error(`World tour data failed: ${response.status}`);
            const payload = await response.json();
            const rawItems = (payload.items || []);
            const playableItems = rawItems.filter(isDeepVerifiedWorldTourItem);
            const hidden = rawItems.length - playableItems.length;
            if (hidden > 0) {
                state.worldTourAuditNote = `실시간 재생이 확인된 영상만 표시 · 점검/이미지 ${hidden}개 제외`;
            }
            state.worldTourCams = playableItems
                .filter(item => item && (item.videoId || item.embedUrl || item.playUrl || item.sourceUrl))
                .filter(item => !(item.snapshotUrl && !item.videoId && !item.embedUrl && !item.playUrl))
                .filter(item => !isWorldTourRejectedOriginalOnlyCam(item))
                .filter(item => !isDomesticDisasterWorldTourCam(item))
                .sort((a, b) => (
                    // 카드 썸네일이 있는 카메라를 먼저 보여 준다(빈 썸네일 카드가 목록 맨 앞에 오지 않게).
                    (hasWorldTourThumbnail(a) ? 0 : 1) - (hasWorldTourThumbnail(b) ? 0 : 1)
                ) || (
                    Number(b.qualityScore || b.stabilityScore || b.priority || 0)
                    - Number(a.qualityScore || a.stabilityScore || a.priority || 0)
                ) || String(a.title).localeCompare(String(b.title)));
            pruneWorldTourFavorites(state.worldTourCams);
            return state.worldTourCams;
        })();
    }

    try {
        return await worldTourCamsLoadPromise;
    } finally {
        worldTourCamsLoadPromise = null;
    }
}

function getWorldTourEmbedUrl(cam) {
    if (cam.playUrl) return getWorldTourPlayableStreamUrl(cam.playUrl);
    if (cam.embedUrl && !isWorldTourEmbedBlocked(cam, cam.embedUrl)) return getWorldTourPlayableStreamUrl(cam.embedUrl);
    if (!cam.videoId) return null;
    const params = new URLSearchParams({
        autoplay: '1',
        mute: '1',
        playsinline: '1',
        controls: '1',
        rel: '0',
        enablejsapi: '1',
        origin: window.location.origin
    });
    return `https://www.youtube.com/embed/${encodeURIComponent(cam.videoId)}?${params}`;
}

function getWorldTourPlayableStreamUrl(url) {
    const value = String(url || '').trim();
    if (/^http:\/\//i.test(value) && isWorldTourHlsUrl(value)) return proxyWithOracle(value);
    return value;
}

// 국내 재난 CCTV(옹진군청 재난 CCTV)는 '세계 관광 라이브' 목록에서 뺀다.
// 데이터 원천(scripts/build_world_tour_cams.py)에서도 걸러 내지만, 캐시된 옛 데이터에도 대비한다.
function isDomesticDisasterWorldTourCam(cam) {
    const sourceType = String(cam?.sourceType || '').toLowerCase();
    const tags = Array.isArray(cam?.tags) ? cam.tags.map(t => String(t).toLowerCase()) : [];
    return sourceType === 'ongjin'
        || tags.includes('disaster-cctv')
        || String(cam?.id || '').startsWith('ongjin-disaster-cctv-');
}

function hasWorldTourThumbnail(cam) {
    return Boolean(String(cam?.thumbnailUrl || '').trim() || cam?.videoId);
}

function isWorldTourRejectedOriginalOnlyCam(cam) {
    const sourceType = String(cam?.sourceType || '').toLowerCase();
    if (sourceType === 'hdontap' && (cam?.sourceOnly || (!cam?.playUrl && !cam?.videoId))) return true;
    return false;
}

function escapeWorldTourHtml(value) {
    return escapeHtml(value);
}

function getWorldTourRegionLabel(region) {
    return WORLD_TOUR_REGION_LABELS[region] || region || 'World';
}

function getWorldTourSourceLabel(cam) {
    const sourceType = String(cam?.sourceType || (cam?.videoId ? 'youtube' : 'external')).toLowerCase();
    return WORLD_TOUR_SOURCE_LABELS[sourceType] || cam?.channel || 'External';
}

function isWorldTourEmbedBlocked(cam, url) {
    const sourceType = String(cam?.sourceType || '').toLowerCase();
    const embedUrl = String(url || '');

    // Block timeanddate clock widgets from hijacking the player
    if (embedUrl.includes('timeanddate.com/clock')) return true;

    // Live Beaches often wraps third-party live channels. The channel-level
    // YouTube live embed can flip to "owner disabled external playback" while
    // the source page still works, so keep it as source-site-only instead of
    // showing a dead iframe in our player.
    if (sourceType === 'livebeaches' && /youtube\.com\/embed\/live_stream/i.test(embedUrl)) return true;
    // ViewSurf's joada embed endpoint frequently renders a bare 403 Forbidden
    // page when framed directly. Treat it as source-site-only so the app never
    // displays the thin forbidden-page iframe as a working video.
    if (sourceType === 'viewsurf' && /platforms\d*\.joada\.net\/embeded\/embeded\.html/i.test(embedUrl)) return true;
    return false;
}

function formatWorldTourHashTag(value, compact = false) {
    const text = String(value || '').trim();
    if (!text) return '';
    return `#${compact ? text.replace(/\s+/g, '') : text}`;
}

function renderWorldTourHashTags(cam) {
    const tags = [
        formatWorldTourHashTag(cam?.city, true),
        formatWorldTourHashTag(cam?.country),
        formatWorldTourHashTag(getWorldTourSourceLabel(cam), true)
    ].filter(Boolean);

    return tags.length
        ? `<div class="world-tour-tags">${tags.map(tag => `<span>${escapeWorldTourHtml(tag)}</span>`).join('')}</div>`
        : '';
}

function canPlayWorldTourInApp(cam) {
    // Snapshot-only feeds are intentionally excluded from the global CCTV list;
    // in-app playback should mean a real video/embed stream.
    const playbackStatus = String(cam?.playbackStatus || '').toLowerCase();
    const directStatus = String(cam?.directPlaybackStatus || '').toLowerCase();
    const deepClass = String(cam?.deepPlaybackClass || '').toLowerCase();
    // The deep browser audit is the source of truth: a camera whose player
    // never delivered video (image feed, blocked frame, dead URL) is not an
    // in-app playable stream even if an embed URL answered HTTP 200.
    if (deepClass && deepClass !== 'video' && deepClass !== 'video_after_tap') return false;
    if (cam?.videoId && BLOCKED_YOUTUBE_VIDEO_IDS.has(String(cam.videoId))) return false;
    if (cam?.sourceOnly) return false;
    if (directStatus === 'source_site_only' && !cam?.embedUrl && !cam?.videoId) return false;
    if (['unavailable', 'embed_disabled', 'source-only'].includes(playbackStatus)) return false;
    if (cam?.embedUrl && isWorldTourEmbedBlocked(cam, cam.embedUrl)) return false;
    // A YouTube video ID is already an embeddable playback candidate. The
    // server-side page check can be rate-limited (HTTP 429), so `unchecked`
    // must not hide a valid video. Actual player errors are handled by the
    // YouTube IFrame API after the user-facing iframe is loaded.
    if (cam?.videoId && !cam?.embedUrl && !cam?.playUrl) return true;
    return Boolean(cam?.videoId || cam?.embedUrl || cam?.playUrl);
}

function getWorldTourMarkerStyle(cam, isSelected) {
    const isPlayable = canPlayWorldTourInApp(cam);
    const playbackStatus = String(cam?.playbackStatus || '').toLowerCase();
    
    const isTemporaryOutage = !isPlayable && !cam?.sourceOnly && 
        (['unavailable', 'source-only'].includes(playbackStatus) || cam?.sourceOnlyReason);
        
    if (isTemporaryOutage) {
        return {
            radius: isSelected ? 9 : 6,
            color: isSelected ? WORLD_TOUR_WARNING_MARKER.selectedColor : WORLD_TOUR_WARNING_MARKER.color,
            weight: isSelected ? 3 : 2,
            fillColor: isSelected ? WORLD_TOUR_WARNING_MARKER.selectedFillColor : WORLD_TOUR_WARNING_MARKER.fillColor,
            fillOpacity: isSelected ? 0.98 : 0.85
        };
    }

    if (!isPlayable) {
        return {
            radius: isSelected ? 9 : 6,
            color: isSelected ? WORLD_TOUR_SOURCE_ONLY_MARKER.selectedColor : WORLD_TOUR_SOURCE_ONLY_MARKER.color,
            weight: isSelected ? 3 : 2,
            fillColor: isSelected ? WORLD_TOUR_SOURCE_ONLY_MARKER.selectedFillColor : WORLD_TOUR_SOURCE_ONLY_MARKER.fillColor,
            fillOpacity: isSelected ? 0.98 : 0.82
        };
    }

    return {
        radius: isSelected ? 9 : 6,
        color: isSelected ? WORLD_TOUR_IN_APP_MARKER.selectedColor : WORLD_TOUR_IN_APP_MARKER.color,
        weight: isSelected ? 3 : 2,
        fillColor: WORLD_TOUR_IN_APP_MARKER.fillColor,
        fillOpacity: isSelected ? 0.98 : 0.74
    };
}


// Returns a suggested refresh cadence (ms) for snapshot-based cameras.
// Conservative defaults keep CDN load reasonable while feeling "live".
function getWorldTourSnapshotRefreshMs(cam) {
    const sourceType = (cam?.sourceType || '').toLowerCase();
    if (sourceType === 'hktraffic') return 30_000;     // HK CCTV: 30s
    if (sourceType === 'usgsvolcano') return 60_000;   // USGS volc: 1min
    if (sourceType === 'baltic') return 2 * 60_000;    // Baltic thumbs CDN: ~2min
    if (sourceType === 'worldcam') return 3 * 60_000;  // WorldCam live JPG: ~3min
    if (sourceType === 'panomax') return 5 * 60_000;   // Panomax: 5min
    if (sourceType === 'roundshot') return 0;          // Roundshot URL is dated; no refresh
    return 60_000;
}

function isWorldTourHlsUrl(url) {
    const val = String(url || '').trim();
    if (val.includes('/skyline?') || val.includes('/whatsupcam?') || val.includes('/baltic?')) return true;
    return /\.m3u8(?:[?#].*)?$/i.test(val) || val.includes('.m3u8') || (val.includes('%2F') && val.includes('m3u8'));
}

function isWorldTourDirectVideoUrl(url) {
    const val = String(url || '').trim();
    if (val.includes('/feratel?')) return true;
    return /\.(?:mp4|webm|ogv)(?:[?#].*)?$/i.test(val);
}


function normalizeWorldTourText(value) {
    return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function getWorldTourSearchText(cam) {
    return normalizeWorldTourText([
        cam?.title,
        cam?.subtitle,
        cam?.city,
        cam?.country,
        cam?.region,
        cam?.channel,
        getWorldTourRegionLabel(cam?.region),
        getWorldTourSourceLabel(cam),
        ...(Array.isArray(cam?.tags) ? cam.tags : [])
    ].filter(Boolean).join(' '));
}

function getWorldTourListBaseCams(cams) {
    const region = isWorldTourRegionAvailable(state.worldTourListRegion)
        ? state.worldTourListRegion
        : 'All';
    if (region === WORLD_TOUR_FAVORITE_REGION) {
        const favorites = getWorldTourFavoriteIds();
        return cams.filter(cam => favorites.has(String(cam.id)));
    }
    if (region === 'All') return cams;
    return cams.filter(cam => cam.region === region);
}

function getWorldTourListCountries(cams) {
    const baseCams = getWorldTourListBaseCams(cams);
    const visibleCams = state.worldTourListExcludeExternal
        ? baseCams.filter(canPlayWorldTourInApp)
        : baseCams;
    const counts = visibleCams.reduce((acc, cam) => {
        const country = cam.country || 'Unknown';
        acc[country] = (acc[country] || 0) + 1;
        return acc;
    }, {});
    // Sort alphabetically (A → Z, case-insensitive) so the dropdown is
    // easy to scan regardless of which tab the user opened the list on.
    return Object.entries(counts).sort((a, b) =>
        a[0].localeCompare(b[0], undefined, { sensitivity: 'base' })
    );
}

function getWorldTourCountryEntries(cams, region = state.worldTourRegion || 'All') {
    const favorites = getWorldTourFavoriteIds();
    const baseCams = cams.filter(cam => {
        if (state.worldTourListExcludeExternal && !canPlayWorldTourInApp(cam)) return false;
        if (region === WORLD_TOUR_FAVORITE_REGION) return favorites.has(String(cam.id));
        if (region === 'All') return true;
        return cam.region === region;
    });
    const counts = baseCams.reduce((acc, cam) => {
        const country = cam.country || 'Unknown';
        acc[country] = (acc[country] || 0) + 1;
        return acc;
    }, {});
    return Object.entries(counts).sort((a, b) =>
        a[0].localeCompare(b[0], undefined, { sensitivity: 'base' })
    );
}

function getWorldTourListSources(cams) {
    const counts = getWorldTourListBaseCams(cams).reduce((acc, cam) => {
        const sourceType = String(cam.sourceType || (cam.videoId ? 'youtube' : 'external')).toLowerCase();
        const label = getWorldTourSourceLabel(cam);
        const key = `${sourceType}::${label}`;
        acc[key] = acc[key] || { sourceType, label, count: 0 };
        acc[key].count += 1;
        return acc;
    }, {});
    return Object.values(counts).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

function getWorldTourListFilteredCams(cams) {
    const search = normalizeWorldTourText(state.worldTourListSearch);
    // When the user is actively typing, ignore the region tab and search
    // across the entire dataset so a query never silently returns nothing
    // because of a stale tab selection.
    let filtered = search
        ? cams.slice()
        : getWorldTourListBaseCams(cams);

    if (state.worldTourListCountry && state.worldTourListCountry !== 'All') {
        filtered = filtered.filter(cam => cam.country === state.worldTourListCountry);
    }
    if (state.worldTourListExcludeExternal) {
        filtered = filtered.filter(canPlayWorldTourInApp);
    }
    if (search) {
        filtered = filtered.filter(cam => getWorldTourSearchText(cam).includes(search));
    }

    return filtered;
}

function sanitizeWorldTourListFilters(cams) {
    const region = isWorldTourRegionAvailable(state.worldTourListRegion) ? state.worldTourListRegion : 'All';
    state.worldTourListRegion = region;

    const countries = new Set(getWorldTourCountryEntries(cams, 'All').map(([country]) => country));
    if (state.worldTourListCountry !== 'All' && !countries.has(state.worldTourListCountry)) {
        state.worldTourListCountry = 'All';
    }

    // worldTourListSource is no longer surfaced in the UI but the state
    // field is retained for backwards compatibility — reset stale values
    // so they don't unexpectedly filter results.
    state.worldTourListSource = 'All';
    state.worldTourListExcludeExternal = !!state.worldTourListExcludeExternal;
}

function isWorldTourRegionAvailable(region) {
    return region === WORLD_TOUR_FAVORITE_REGION || WORLD_TOUR_REGIONS.includes(region);
}

// === Unified favorites store ===========================================
// One Set holds favorite IDs for both domestic CCTVs and World Tour cams.
// Migrates the two legacy keys on first run. All existing wrappers
// (isCctvFavorite, isWorldTourFavorite, etc.) delegate here so caller
// sites stay unchanged.
const UNIFIED_FAVORITES_STORAGE_KEY = 'cctv_favorites_unified_v1';
function hydrateUnifiedFavorites() {
    try {
        const raw = localStorage.getItem(UNIFIED_FAVORITES_STORAGE_KEY);
        const ids = raw ? JSON.parse(raw) : [];
        state.unifiedFavorites = new Set(Array.isArray(ids) ? ids.map(String).filter(Boolean) : []);
    } catch (error) {
        console.warn('[Favorites] failed to restore:', error);
        state.unifiedFavorites = new Set();
    }
    let migrated = false;
    [WORLD_TOUR_FAVORITES_STORAGE_KEY, CCTV_FAVORITES_STORAGE_KEY].forEach(legacyKey => {
        try {
            const raw = localStorage.getItem(legacyKey);
            if (!raw) return;
            const ids = JSON.parse(raw);
            if (Array.isArray(ids)) {
                ids.map(String).filter(Boolean).forEach(id => state.unifiedFavorites.add(id));
                localStorage.removeItem(legacyKey);
                migrated = true;
            }
        } catch (_) {}
    });
    if (migrated) persistUnifiedFavorites();
    state.worldTourFavorites = state.unifiedFavorites;
    state.cctvFavorites = state.unifiedFavorites;
}
function getUnifiedFavoriteIds() {
    if (!(state.unifiedFavorites instanceof Set)) hydrateUnifiedFavorites();
    return state.unifiedFavorites;
}
function persistUnifiedFavorites() {
    try { localStorage.setItem(UNIFIED_FAVORITES_STORAGE_KEY, JSON.stringify([...getUnifiedFavoriteIds()])); }
    catch (e) { console.warn('[Favorites] save failed:', e); }
}
function isUnifiedFavorite(o) {
    const id = typeof o === 'object' ? o?.id : o;
    return Boolean(id && getUnifiedFavoriteIds().has(String(id)));
}
function toggleUnifiedFavorite(o) {
    const id = typeof o === 'object' ? o?.id : o;
    if (!id) return false;
    const f = getUnifiedFavoriteIds(); const k = String(id);
    const will = !f.has(k);
    if (will) f.add(k); else f.delete(k);
    persistUnifiedFavorites();
    return will;
}
function hydrateWorldTourFavorites() { hydrateUnifiedFavorites(); }
function hydrateCctvFavorites() { hydrateUnifiedFavorites(); }
function getWorldTourFavoriteIds() { return getUnifiedFavoriteIds(); }
function getCctvFavoriteIds() { return getUnifiedFavoriteIds(); }
function persistWorldTourFavorites() { persistUnifiedFavorites(); }
function persistCctvFavorites() { persistUnifiedFavorites(); }
function isWorldTourFavorite(o) { return isUnifiedFavorite(o); }
function isCctvFavorite(o) { return isUnifiedFavorite(o); }
function toggleWorldTourFavorite(id) { return toggleUnifiedFavorite(id); }
function toggleCctvFavorite(o) { return toggleUnifiedFavorite(o); }

function pruneWorldTourFavorites(cams) {
    const f = getUnifiedFavoriteIds();
    if (!f.size) return;
    const camIds = new Set(cams.map(c => String(c.id)));
    // Only prune ids that match world-tour cam id patterns — leave domestic
    // CCTV ids (TOPIS_*, UTIC L*, BUSAN_CTV*, etc.) alone.
    const wtPrefix = /^(?:earthcam|baltic|skyline|hktraffic|usgsvolcano|panomax|roundshot|worldcam|webcamtaxi|youtube|external|africam|alertcalifornia|aurorainfo|bergfex|camscape|cctvworld|climaaovivo|dctraffic|explore|feratel|gigaeyes|hdontap|idokep|japanwebcams|liveworldwebcams|livecamcroatia|livebeaches|nswtraffic|openwebcamdb|panoramask|ptztv|publictraffic|railcam|spacecam|surfline|tabi|twlivecam|viewsurf|weatherbug|webcamhopper|webcamera24|webcamsdemexico|wetter|whatsupcams|windy|worldcamtv|worldcamlive)/i;
    let changed = false;
    f.forEach(id => { if (wtPrefix.test(id) && !camIds.has(id)) { f.delete(id); changed = true; } });
    if (changed) persistUnifiedFavorites();
}

function getFavoriteCctvs() {
    const f = getUnifiedFavoriteIds();
    if (!f.size) return [];
    const r = [];
    f.forEach(id => { const c = findCctvById(id); if (c) r.push(c); });
    return r;
}
function getFavoriteWorldTourCams() {
    const f = getUnifiedFavoriteIds();
    if (!f.size) return [];
    const cams = (state.worldTourCams && state.worldTourCams.items) || (Array.isArray(state.worldTourCams) ? state.worldTourCams : []);
    if (!Array.isArray(cams)) return [];
    return cams.filter(c => f.has(String(c.id)));
}

function renderCctvFavoriteButton(cctv) {
    const active = isCctvFavorite(cctv);
    const title = active ? '즐겨찾기 해제' : '즐겨찾기 추가';
    return `
        <button id="video-layer-favorite" class="layer-action-btn favorite-toggle ${active ? 'active' : ''}" data-lds-heart="true" data-lds-burst-shape="star" title="${title}" aria-pressed="${active}" aria-label="${title}">
            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="${active ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
            </svg>
        </button>`;
}


const WORLD_TOUR_MODULE_CONTEXT = {
    state,
    cleanupDomesticVideoGrid,
    loadWorldTourCams,
    canPlayWorldTourInApp,
    isWorldTourFavorite,
    toggleWorldTourFavorite,
    getWorldTourFavoriteIds,
    isWorldTourRegionAvailable,
    getWorldTourRegionLabel,
    getWorldTourSourceLabel,
    normalizeWorldTourText,
    escapeWorldTourHtml,
    getWorldTourSearchText,
    getWorldTourListBaseCams,
    getWorldTourListCountries,
    getWorldTourCountryEntries,
    getWorldTourListSources,
    getWorldTourListFilteredCams,
    sanitizeWorldTourListFilters,
    syncWorldTourUrlState,
    copyWorldTourShareLink,
    proxyWithOracle,
    getDistance,
    WORLD_TOUR_FAVORITE_REGION,
    WORLD_TOUR_REGIONS,
    WORLD_TOUR_REGION_LABELS,
    WORLD_TOUR_REGION_COLORS,
    WORLD_TOUR_COUNTRY_LABELS,
    WORLD_TOUR_SOURCE_ONLY_MARKER,
    WORLD_TOUR_WARNING_MARKER,
    WORLD_TOUR_IN_APP_MARKER,
    WORLD_TOUR_STAR_SVG,
    WORLD_TOUR_SEARCH_SVG,
    WORLD_TOUR_VIDEO_OFF_SVG,
    WORLD_TOUR_CHEVRON_LEFT_SVG,
    WORLD_TOUR_CHEVRON_RIGHT_SVG,
    WORLD_TOUR_SOURCE_LABELS,
    BLOCKED_YOUTUBE_VIDEO_IDS,
    SEARCH_VIDEO_SHARE_SVG
};

let worldTourModulePromise = null;
async function loadWorldTourModule() {
    if (!worldTourModulePromise) {
        const moduleUrl = new URL(`js/world-tour.js?v=${encodeURIComponent(APP_BUILD_VERSION)}`, window.location.href).href;
        worldTourModulePromise = import(moduleUrl)
            .then(mod => mod.createWorldTourApi(WORLD_TOUR_MODULE_CONTEXT))
            .catch(error => {
                worldTourModulePromise = null;
                throw error;
            });
    }
    return worldTourModulePromise;
}

async function renderWorldTourCams(...args) {
    const api = await loadWorldTourModule();
    return api.renderWorldTourCams(...args);
}

function switchWorldTourViewMode(viewMode) {
    loadWorldTourModule()
        .then(api => api.switchWorldTourViewMode(viewMode))
        .catch(error => console.warn('[WorldTour] lazy-load failed:', error));
}

function focusWorldTourCamOnMap(cam) {
    loadWorldTourModule()
        .then(api => api.focusWorldTourCamOnMap(cam))
        .catch(error => console.warn('[WorldTour] lazy-load failed:', error));
}

function selectWorldTourCam(camId, source = 'card') {
    loadWorldTourModule()
        .then(api => api.selectWorldTourCam(camId, source))
        .catch(error => console.warn('[WorldTour] lazy-load failed:', error));
}

function cleanupWorldTourVideoPlayers(root = document) {
    loadWorldTourModule()
        .then(api => api.cleanupWorldTourVideoPlayers(root))
        .catch(error => console.warn('[WorldTour] cleanup failed:', error));
}

function destroyWorldTourMap() {
    loadWorldTourModule()
        .then(api => api.destroyWorldTourMap())
        .catch(error => console.warn('[WorldTour] map cleanup failed:', error));
}

function updateWorldTourHeaderSwitch(cam) {
    loadWorldTourModule()
        .then(api => api.updateWorldTourHeaderSwitch(cam))
        .catch(error => console.warn('[WorldTour] header update failed:', error));
}

async function fetchWeather() {
    const list = $('#weather-list');
    list.innerHTML = '<div style="padding:20px;color:var(--text-secondary);">로딩 중...</div>';

    try {
        const response = await fetch(
            `https://api.open-meteo.com/v1/forecast?latitude=${state.center.lat}&longitude=${state.center.lng}&current=temperature_2m,precipitation,cloud_cover,visibility&daily=weathercode,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto`
        );
        const data = await response.json();

        const days = ['일', '월', '화', '수', '목', '금', '토'];
        const current = data.current || {};
        const visibilityKm = Number.isFinite(current.visibility) ? (current.visibility / 1000).toFixed(1) : null;
        const visibilityLabel = getVisibilityLabel(current.visibility);
        const cloudLabel = getCloudLabel(current.cloud_cover);

        list.innerHTML = `
            <div class="weather-now">
                <div class="weather-now-head">
                    <div class="weather-now-temp">${Math.round(current.temperature_2m || 0)}°</div>
                    <div class="weather-now-meta">
                        <div class="weather-now-label">${visibilityLabel}</div>
                        <div class="weather-now-sub">${cloudLabel}${visibilityKm ? ` · 시야 ${visibilityKm}km` : ''}</div>
                    </div>
                </div>
                <div class="weather-pill-row">
                    <span class="weather-pill">강수 ${Math.round(current.precipitation || 0)}mm</span>
                    <span class="weather-pill">구름 ${Math.round(current.cloud_cover || 0)}%</span>
                </div>
            </div>
        ` + data.daily.time.slice(0, 7).map((time, i) => {
            const date = new Date(time);
            const dayName = i === 0 ? '오늘' : days[date.getDay()];
            const dateStr = `${String(date.getMonth() + 1).padStart(2, '0')}.${String(date.getDate()).padStart(2, '0')}`;
            const icon = getWeatherIcon(data.daily.weathercode[i]);
            const max = Math.round(data.daily.temperature_2m_max[i]);
            const min = Math.round(data.daily.temperature_2m_min[i]);
            const precip = Math.round(data.daily.precipitation_probability_max[i] || 0);

            return `
                <div class="weather-item">
                    <div class="weather-day">${dayName} <span class="weather-date">${dateStr}</span></div>
                    <div class="weather-icon">${icon}</div>
                    <div class="weather-temp">${Math.round((max + min) / 2)}°</div>
                    <div class="weather-range">${min}° / ${max}° · 강수 ${precip}%</div>
                </div>
            `;
        }).join('');
    } catch (e) {
        list.innerHTML = '<div style="padding:20px;">날씨 정보를 불러올 수 없습니다.</div>';
    }
}

function getWeatherIcon(code) {
    const icons = {
        0: '☀️', 1: '🌤️', 2: '⛅', 3: '☁️',
        45: '🌫️', 48: '🌫️',
        51: '🌧️', 53: '🌧️', 55: '🌧️',
        61: '🌧️', 63: '🌧️', 65: '🌧️',
        71: '🌨️', 73: '🌨️', 75: '🌨️',
        80: '🌦️', 81: '🌦️', 82: '🌦️',
        95: '⛈️', 96: '⛈️', 99: '⛈️'
    };
    return icons[code] || '☁️';
}

function getVisibilityLabel(visibilityMeters) {
    if (!Number.isFinite(visibilityMeters)) return '시야 정보 없음';
    if (visibilityMeters < 1000) return '시야 낮음';
    if (visibilityMeters < 5000) return '시야 보통';
    return '시야 양호';
}

function getCloudLabel(cloudCover) {
    if (!Number.isFinite(cloudCover)) return '구름 정보 없음';
    if (cloudCover < 25) return '맑음';
    if (cloudCover < 60) return '구름 조금';
    if (cloudCover < 85) return '구름 많음';
    return '흐림';
}

// === Video Layer ===
function getCameraNavigationList() {
    if (state.highwayRouteActive && Array.isArray(state.highwayRouteCctvs) && state.highwayRouteCctvs.length) {
        return state.highwayRouteCctvs;
    }
    return state.nearestCctvs;
}

// Shown while openVideoLayer waits for a camera's URL shard: the layer opens
// at once (so the user sees a reaction instead of nothing) and the guarded
// retry callback fills it in when the address arrives — or drops it if the
// user moved on. If the address never arrives, the loading state is replaced
// by an error after 30s instead of spinning forever.
function showVideoLayerUrlLoading(cctv) {
    const layer = $('#video-layer');
    const frame = $('#video-frame');
    if (!layer || !frame) return;
    cleanupVideo(frame);
    layer.classList.remove('is-unavailable-camera');
    state.activeCctvId = cctv.id;
    renderMapMarkers();
    const titleEl = $('#video-layer-title');
    if (titleEl) {
        const parsed = parseCctvLabel(cctv.name || 'CCTV');
        titleEl.innerHTML = `<span class="video-title-main">${renderCctvRouteBadgesHtml(parsed)}${escapeHtml(parsed.main)}${parsed.direction ? `<span class="video-title-direction"> (${escapeHtml(parsed.direction)})</span>` : ''}</span>`;
    }
    showStreamLoadingIndicator(frame, '영상 주소를 받아오는 중', '주소가 도착하면 자동으로 재생합니다.');
    revealVideoLayer(layer, _ldsLastClickTarget);
    syncUrlState();
    setTimeout(() => {
        if (state.activeCctvId !== cctv.id) return;
        if (cctvHasUrl(cctv)) return;
        if (!layer.classList.contains('active')) return;
        cleanupVideo(frame);
        frame.appendChild(createErrorPlaceholder({
            message: '영상 주소를 받아오지 못했습니다',
            detail: '이 카메라는 재생 주소를 아직 받지 못했습니다. 다른 카메라를 골라 보세요.',
            cctv
        }));
    }, 30000);
}

// 사용자가 지도에서 직접 누른 카메라가 '볼 수 없는 카메라'(점검·응답 없음 등)로
// 판정돼 있어도 다른 카메라로 몰래 바꾸지 않는다. 이 카메라의 이름·위치·출처·
// 사유를 그대로 보여 주고, 원할 때만 누르는 버튼으로 가장 가까운 정상 카메라를
// 제안한다. 거리 기준은 반드시 이 카메라의 좌표(cctv.lat/lng)이고, 지도 중심
// 기준 state.nearestCctvs(옛 위치 목록이 섞일 수 있음)는 쓰지 않는다.
function findNearestPlayableCamera(sourceCctv, options = {}) {
    if (!sourceCctv) return null;
    const sourceLat = Number(sourceCctv.lat);
    const sourceLng = Number(sourceCctv.lng);
    if (!Number.isFinite(sourceLat) || !Number.isFinite(sourceLng)) return null;
    const maxKm = Number.isFinite(options.maxKm) ? options.maxKm : 4.5;
    const pool = Array.isArray(state.cctvData) ? state.cctvData : [];
    let best = null;
    let bestDistance = Infinity;
    for (const candidate of pool) {
        if (!candidate || !candidate.id || candidate.id === sourceCctv.id) continue;
        if (shouldExcludeCctv(candidate)) continue;
        if (isUnsupportedBrowserStream(candidate)) continue;
        if (isKnownUnavailableCamera(candidate) || shouldIsolateProblemCamera(candidate)) continue;
        const lat = Number(candidate.lat);
        const lng = Number(candidate.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        const distance = getDistance(sourceLat, sourceLng, lat, lng);
        if (distance > maxKm) continue;
        const betterTie = Math.abs(distance - bestDistance) <= 1e-9 && best
            && (candidate._probeVerdict === 1) > (best._probeVerdict === 1);
        if (distance < bestDistance - 1e-9 || betterTie) {
            best = candidate;
            bestDistance = distance;
        }
    }
    return best ? { cctv: best, distanceKm: bestDistance } : null;
}

function formatCameraLocationLabel(cctv) {
    if (!cctv) return '';
    const address = String(cctv.address || cctv.roadAddress || '').trim();
    if (address) return address;
    const lat = Number(cctv.lat);
    const lng = Number(cctv.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return `위도 ${lat.toFixed(5)}, 경도 ${lng.toFixed(5)}`;
    }
    return '위치 정보 없음';
}

function getCameraUnavailableReason(cctv) {
    if (!cctv) return { label: '점검 중', detail: '카메라 정보를 찾을 수 없습니다.' };
    const status = String(cctv.status || '').toLowerCase();
    const rawReason = String(cctv.health_reason || cctv.disabled_reason || cctv.status_note || '').trim();
    const reason = rawReason.toLowerCase();
    if (isUnsupportedBrowserStream(cctv)) {
        return { label: '웹 재생 미지원', detail: '원본 제공처가 구형 전용 플레이어만 지원해 이 웹 앱에서는 재생할 수 없습니다.' };
    }
    if (cctv._noUrl || (!cctvHasUrl(cctv) && cctv._boot !== true)) {
        // 부트 인덱스 카메라는 URL 샤드를 받기 전이라 url 필드가 없을 뿐이다
        // (_boot === true, hasUrl 행). 그건 '주소 없음'이 아니므로 상태 사유를 본다.
        return { label: '영상 주소 없음', detail: '이 카메라의 영상 주소가 아직 등록되지 않았습니다.' };
    }
    if (status === 'disabled' || /maintenance|점검/.test(reason)) {
        return { label: '점검 중', detail: '제공처가 이 카메라를 운영 점검 중입니다.' };
    }
    if (/(?:http[_ -]?(?:404|410)|not[_ -]?found|no[_ -]?stream|stream[_ -]?missing|invalid[_ -]?(?:url|stream))/.test(reason)) {
        return { label: '응답 없음', detail: '제공처 서버가 이 카메라의 영상을 찾지 못했습니다(HTTP 404).' };
    }
    return { label: '점검 중', detail: '최근 자동 점검에서 이 카메라의 영상이 확인되지 않았습니다.' };
}

function createUnavailableCameraPanel(cctv) {
    const health = cctv._health || getCameraHealthMeta(cctv);
    const reason = getCameraUnavailableReason(cctv);
    const sourceMeta = getSourceMeta(cctv);
    const locationText = formatCameraLocationLabel(cctv);
    const nearest = findNearestPlayableCamera(cctv);
    const nearestDistance = nearest
        ? (nearest.distanceKm < 1 ? `${Math.round(nearest.distanceKm * 1000)}m` : `${nearest.distanceKm.toFixed(1)}km`)
        : '';
    const nearestMeta = nearest ? getSourceMeta(nearest.cctv) : null;

    const ph = document.createElement('div');
    ph.className = 'video-placeholder error unavailable-camera-notice';
    ph.innerHTML = `
        <div class="error-message-block unavailable-camera-details">
            <span class="error-message-icon" aria-hidden="true">📡</span>
            <span class="error-message-title">지금은 볼 수 없는 카메라</span>
            <span class="error-message-body">${renderCctvDisplayNameHtml(cctv.name || 'CCTV')} 영상은 현재 <strong>${escapeHtml(reason.label)}</strong> 상태입니다</span>
            <dl class="unavailable-camera-facts">
                <div><dt>위치</dt><dd>${escapeHtml(locationText)}</dd></div>
                <div><dt>출처</dt><dd>${escapeHtml(sourceMeta.label)}</dd></div>
                <div><dt>사유</dt><dd>${escapeHtml(reason.label)} · ${escapeHtml(reason.detail)}</dd></div>
            </dl>
        </div>
        <div class="error-actions">
            ${nearest ? '<button type="button" class="nearest-healthy-btn">이 카메라 기준 가장 가까운 정상 카메라 보기</button>' : ''}
            <button type="button" class="report-btn">문제 제보</button>
        </div>
        ${nearest ? `<p class="unavailable-camera-nearest">가장 가까운 정상 카메라: ${renderCctvDisplayNameHtml(nearest.cctv.name || 'CCTV')} (${escapeHtml(nearestMeta.label)} · ${nearestDistance})</p>` : ''}
    `;
    const nearestBtn = ph.querySelector('.nearest-healthy-btn');
    if (nearestBtn && nearest) {
        nearestBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            openVideoLayer(nearest.cctv, { from: nearestBtn });
        });
    }
    const reportBtn = ph.querySelector('.report-btn');
    if (reportBtn) {
        reportBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            openIssueReporter(cctv);
        });
    }
    return ph;
}

function openVideoLayer(cctv, options = {}) {
    if (!cctv) return;
    const knownUnavailable = isKnownUnavailableCamera(cctv);
    if (!knownUnavailable && !cctvHasUrl(cctv) && retryWithCameraUrl(cctv, () => openVideoLayer(cctv, options), 2, () => {
        // P0-1 guard: only open if the layer is still waiting for THIS camera.
        // closeVideoLayer clears state.activeCctvId and opening another camera
        // replaces it, so a stale callback drops silently instead of popping
        // an old camera's layer over the current screen.
        return state.activeCctvId === cctv.id
            && document.querySelector('#video-layer')?.classList.contains('active');
    })) {
        showVideoLayerUrlLoading(cctv);
        return;
    }

    const layer = $('#video-layer');
    const frame = $('#video-frame');
    if (layer) layer.classList.toggle('is-unavailable-camera', knownUnavailable);
    const health = cctv._health || getCameraHealthMeta(cctv);
    const distance = Number.isFinite(cctv.distance)
        ? cctv.distance
        : getDistance(state.center.lat, state.center.lng, cctv.lat, cctv.lng);
    const displayCctv = {
        ...cctv,
        distance,
        _health: health
    };

    // Cleanup previous video
    // Cleanup previous video
    addRecentlyViewedCctv(cctv);
    if (!state.autoRetryCounts) state.autoRetryCounts = {};
    state.autoRetryCounts[cctv.id] = 0;
    cleanupVideo(frame);
    state.activeCctvId = cctv.id;
    renderMapMarkers();

    // Update Title & Controls
    const titleEl = $('#video-layer-title');

    // Find index for Navigation — 노선 보기 중이면 그 노선의 지점 순서를 쓴다
    const navList = getCameraNavigationList();
    const currentIndex = navList.findIndex(item => item.id === cctv.id);

    // Navigation Buttons HTML
    let navHtml = '';
    if (currentIndex !== -1) {
        navHtml = `
            <span style="display:inline-flex; align-items:center; margin-right:10px; gap:5px;">
                <button class="nav-btn prev" ${currentIndex === 0 ? 'disabled' : ''} title="이전 CCTV">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"></polyline></svg>
                </button>
                <button class="nav-btn next" ${currentIndex === navList.length - 1 ? 'disabled' : ''} title="다음 CCTV">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
                </button>
            </span>
        `;
    }

    const parsedTitle = parseCctvLabel(cctv.name);
    const sourceMeta = getSourceMeta(cctv);
    const statusLabel = getCctvStatusLabel(cctv);
    const routeBadgesHtml = renderCctvRouteBadgesHtml(parsedTitle);
    const mainTitleHtml = parsedTitle.direction
        ? `<span class="video-title-main">${routeBadgesHtml}${escapeHtml(parsedTitle.main)}<span class="video-title-direction"> (${escapeHtml(parsedTitle.direction)})</span></span>`
        : `<span class="video-title-main">${routeBadgesHtml}${escapeHtml(parsedTitle.main)}</span>`;
    titleEl.title = `${parsedTitle.full}${statusLabel ? ` · ${statusLabel}` : ''}`;

    titleEl.innerHTML = `
        ${navHtml}
        <span class="video-title-block">
            ${mainTitleHtml}
            <span class="video-title-sub">
                <span class="source-dot" style="background:${sourceMeta.color}" aria-hidden="true"></span>
                <span class="video-title-source">${escapeHtml(sourceMeta.label)}</span>
                <span class="panel-health-sep">·</span>
                <span class="tone-${health.tone}">${health.shortLabel}</span>
                <span class="panel-health-sep">·</span>
                <span>${formatRelativeTime(health.lastUpdated)}</span>
            </span>
        </span>
    `;
    renderVideoLayerTrafficBadge(cctv);

    // Attach Nav Listeners
    if (currentIndex !== -1) {
        const prevBtn = titleEl.querySelector('.nav-btn.prev');
        const nextBtn = titleEl.querySelector('.nav-btn.next');

        if (prevBtn && !prevBtn.disabled) {
            prevBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                openVideoLayer(navList[currentIndex - 1]);
            });
        }
        if (nextBtn && !nextBtn.disabled) {
            nextBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                openVideoLayer(navList[currentIndex + 1]);
            });
        }
    }

    // 볼 수 없는 카메라를 클릭했으면 그 카메라의 안내 패널을 그대로 연다.
    // (다른 카메라로 자동 전환하지 않는다 — 원하면 안내의 버튼으로만 이동)
    const video = knownUnavailable
        ? createUnavailableCameraPanel(displayCctv)
        : createVideoElement(cctv);
    if (video.tagName === 'VIDEO') {
        video.controls = true;
        video.dataset.activeCctvId = displayCctv.id;
        video.dataset.sourceIndex = '0';
        video._activeCctv = displayCctv;
    }

    frame.appendChild(video);
    // Fix 4: 단독 플레이어에도 로딩 표시 + 하드 타이머를 묶는다.
    // 지금까지는 openVideoLayer가 bindStreamLoadingIndicator를 부르지
    // 않아 첫 시도에 표시·상한이 아예 없었다. 세션도 여기서 새로 잰다.
    if (video.tagName === 'VIDEO') {
        startFailoverSession(frame, displayCctv, { force: true });
        // Fix 5: 단독 의도의 18초 시한은 여기서 잰다. 페일오버로 다른
        // 카메라가 열리는 경우(switchCctvTarget 경유)는 같은 의도의
        // 연장이라 시한을 다시 재지 않는다 (keepIntent).
        if (!options.keepIntent) armFailoverIntentDeadline(frame, displayCctv);
        const layerLoadingCopy = getStreamLoadingCopy(displayCctv);
        const layerLoadingIndicator = showStreamLoadingIndicator(frame, layerLoadingCopy.title, layerLoadingCopy.detail);
        bindStreamLoadingIndicator(frame, video, layerLoadingIndicator);
    }
    if (video.tagName === 'VIDEO') scheduleVideoHealthProbe(frame, displayCctv, video);

    // Add Expand Toggle Button if not exists
    const header = $('.video-layer-header');
    let actionContainer = header.querySelector('.video-header-actions');

    // Create container if it doesn't exist (and move close button into it)
    if (!actionContainer) {
        actionContainer = document.createElement('div');
        actionContainer.className = 'video-header-actions';

        const closeBtn = $('#video-layer-close');
        // temporarily remove close button to append it to container
        if (closeBtn && closeBtn.parentNode === header) {
            header.removeChild(closeBtn);
        }

        header.appendChild(actionContainer);
        if (closeBtn) actionContainer.appendChild(closeBtn);
    }

    let favoriteBtn = $('#video-layer-favorite');
    if (!favoriteBtn) {
        const tempWrap = document.createElement('span');
        tempWrap.innerHTML = renderCctvFavoriteButton(displayCctv);
        favoriteBtn = tempWrap.firstElementChild;
        actionContainer.insertBefore(favoriteBtn, $('#video-layer-close'));
    } else {
        const active = isCctvFavorite(displayCctv);
        favoriteBtn.classList.toggle('active', active);
        favoriteBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
        const title = active ? '즐겨찾기 해제' : '즐겨찾기 추가';
        favoriteBtn.title = title;
        favoriteBtn.setAttribute('aria-label', title);
        const svg = favoriteBtn.querySelector('svg');
        if (svg) svg.setAttribute('fill', active ? 'currentColor' : 'none');
    }
    favoriteBtn.onclick = (e) => {
        e.stopPropagation();
        const nowActive = toggleCctvFavorite(displayCctv);
        favoriteBtn.classList.toggle('active', nowActive);
        favoriteBtn.setAttribute('aria-pressed', nowActive ? 'true' : 'false');
        const t = nowActive ? '즐겨찾기 해제' : '즐겨찾기 추가';
        favoriteBtn.title = t;
        favoriteBtn.setAttribute('aria-label', t);
        const svg = favoriteBtn.querySelector('svg');
        if (svg) svg.setAttribute('fill', nowActive ? 'currentColor' : 'none');
        /* LDS §32-1 별 터뜨리기(버튼 아이콘과 같은 모양) — 즐겨찾기를 새로 담을 때만 1회 */
        if (nowActive) whenMotion(m => m.heartBurst(favoriteBtn, { size: 96 }));
    };

    let shareBtn = $('#video-layer-share');
    if (!shareBtn) {
        shareBtn = document.createElement('button');
        shareBtn.id = 'video-layer-share';
        shareBtn.className = 'layer-action-btn';
        shareBtn.title = '공유';
        shareBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.59 13.51 15.42 17.49"/><path d="M15.41 6.51 8.59 10.49"/></svg>`;
        actionContainer.insertBefore(shareBtn, $('#video-layer-close'));
    }
    shareBtn.onclick = () => {
        /* LDS §32-8 버튼 안 로딩 → §32-9 체크로 끝내기 */
        whenMotion(m => m.setButtonLoading(shareBtn, true));
        Promise.resolve(shareCurrentView(displayCctv)).then(ok => {
            whenMotion(m => {
                m.setButtonLoading(shareBtn, false);
                if (ok) m.setButtonDone(shareBtn, { resetAfter: 1600 });
                else m.shake(shareBtn);
            });
        }).catch(() => whenMotion(m => { m.setButtonLoading(shareBtn, false); m.shake(shareBtn); }));
    };

    // F13: 보조 버튼(확대·신고)을 '더보기' 메뉴로 묶어 모바일 헤더 공간 확보
    let moreWrap = $('#video-layer-more-wrap');
    if (!moreWrap) {
        moreWrap = document.createElement('div');
        moreWrap.id = 'video-layer-more-wrap';
        moreWrap.className = 'video-layer-more-wrap';
        moreWrap.innerHTML = `
            <button type="button" id="video-layer-more" class="layer-action-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="video-layer-more-menu" title="더보기" aria-label="더보기">
                <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>
            </button>
            <div id="video-layer-more-menu" class="video-layer-more-menu" role="menu" hidden>
                <button type="button" id="video-layer-toggle" class="video-layer-more-item" role="menuitem">전체 화면 확대</button>
                <button type="button" id="video-layer-report" class="video-layer-more-item" role="menuitem">문제 신고</button>
            </div>
        `;
        actionContainer.insertBefore(moreWrap, $('#video-layer-close'));

        const moreBtn = moreWrap.querySelector('#video-layer-more');
        const moreMenu = moreWrap.querySelector('#video-layer-more-menu');
        moreBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            const isOpen = !moreMenu.hidden;
            moreMenu.hidden = isOpen;
            moreBtn.setAttribute('aria-expanded', isOpen ? 'false' : 'true');
        });
        document.addEventListener('click', (e) => {
            if (!moreMenu.hidden && !moreWrap.contains(e.target)) {
                moreMenu.hidden = true;
                moreBtn?.setAttribute('aria-expanded', 'false');
            }
        });
        const toggleBtn = moreWrap.querySelector('#video-layer-toggle');
        toggleBtn?.addEventListener('click', () => {
            const content = $('.video-layer-content');
            const isMaximized = content.classList.toggle('maximized');
            toggleBtn.textContent = isMaximized ? '원래 크기로' : '전체 화면 확대';
            moreMenu.hidden = true;
            moreBtn?.setAttribute('aria-expanded', 'false');
            setTimeout(updateUticLayout, 350);
        });
    }
    const reportBtn = $('#video-layer-report');
    if (reportBtn) {
        reportBtn.onclick = () => {
            const moreMenu = $('#video-layer-more-menu');
            if (moreMenu) moreMenu.hidden = true;
            $('#video-layer-more')?.setAttribute('aria-expanded', 'false');
            openIssueReporter(displayCctv);
        };
    }
    const toggleBtn = $('#video-layer-toggle');
    if (toggleBtn) {
        const isMax = $('.video-layer-content')?.classList.contains('maximized');
        toggleBtn.textContent = isMax ? '원래 크기로' : '전체 화면 확대';
    }

    /* LDS §32-2 그 자리에서 펼치기 — 누른 카드/항목 자리에서 영상 레이어가 펼쳐진다 */
    revealVideoLayer(layer, options.from || _ldsLastClickTarget);
    syncUrlState();
    setTimeout(updateUticLayout, 350); // Initial check
}

function revealVideoLayer(layer, from) {
    if (!layer) return;
    const show = () => layer.classList.add('active');
    if (from && from.isConnected) {
        whenMotion(m => m.expandInPlace(from, show, { target: layer.querySelector('.video-layer-content') || layer }));
    } else {
        show();
    }
}

function closeVideoLayer() {
    const layer = $('#video-layer');
    const frame = $('#video-frame');
    const moreMenu = $('#video-layer-more-menu');
    if (moreMenu) moreMenu.hidden = true;
    $('#video-layer-more')?.setAttribute('aria-expanded', 'false');

    cleanupVideo(frame);
    layer.classList.remove('active');
    layer.classList.remove('is-unavailable-camera');
    state.activeCctvId = null;
    state.permalinkCctvId = null;
    renderMapMarkers();
    syncUrlState();
}

// === Overlays ===
function closeAllOverlays() {
    $('#search-results').classList.remove('active');
    $('#dim-overlay').classList.remove('active');
    closeWeather();
}

// === Utilities ===
function getDistance(lat1, lng1, lat2, lng2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLng = (lng2 - lng1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
        Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function debounce(fn, delay) {
    let timer;
    return function (...args) {
        clearTimeout(timer);
        timer = setTimeout(() => fn.apply(this, args), delay);
    };
}

// === Local Storage (Search History) ===
function getSearchHistory() {
    try {
        return JSON.parse(localStorage.getItem('cctv_search_history') || '[]');
    } catch {
        return [];
    }
}

function saveSearchHistory(item) {
    let history = getSearchHistory();
    history = history.filter(h => h.name !== item.name);
    history.unshift(item);
    history = history.slice(0, 10);
    localStorage.setItem('cctv_search_history', JSON.stringify(history));
}

// === Local Storage (Pinned Cameras for Places) ===
const PINNED_SLOTS_STORAGE_KEY = 'cctv_pinned_slots_v1';

function getPinnedLocationKey(lat = state.center?.lat, lng = state.center?.lng, keyword = state.keyword) {
    if (keyword && typeof keyword === 'string') {
        const norm = keyword.trim().toLowerCase().replace(/\s+/g, '');
        if (norm) return `kw:${norm}`;
    }
    if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))) {
        return `geo:${Number(lat).toFixed(3)},${Number(lng).toFixed(3)}`;
    }
    return 'default';
}

function getAllPinnedSlots() {
    try {
        return JSON.parse(localStorage.getItem(PINNED_SLOTS_STORAGE_KEY) || '{}');
    } catch {
        return {};
    }
}

function getPinnedSlotCamera(slotIndex, locationKey = getPinnedLocationKey()) {
    const all = getAllPinnedSlots();
    return all[locationKey]?.[slotIndex] || null;
}

function togglePinSlotCamera(slotIndex, cctv) {
    if (!cctv || !cctv.id) return false;
    const locationKey = getPinnedLocationKey();
    const all = getAllPinnedSlots();
    if (!all[locationKey]) all[locationKey] = {};

    const currentPinnedId = all[locationKey][slotIndex];
    let isPinnedNow = false;
    if (currentPinnedId === cctv.id) {
        delete all[locationKey][slotIndex];
        if (Object.keys(all[locationKey]).length === 0) delete all[locationKey];
        isPinnedNow = false;
    } else {
        all[locationKey][slotIndex] = cctv.id;
        isPinnedNow = true;
    }
    localStorage.setItem(PINNED_SLOTS_STORAGE_KEY, JSON.stringify(all));
    return isPinnedNow;
}

function ensurePanelPinButton(panel) {
    const controls = panel.querySelector('.panel-controls');
    if (!controls) return null;
    let pinBtn = controls.querySelector('.panel-pin-btn');
    if (!pinBtn) {
        pinBtn = document.createElement('button');
        pinBtn.className = 'panel-pin-btn';
        pinBtn.setAttribute('type', 'button');
        pinBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 2v5l3 3v2h-6v8l-1 1-1-1v-8H5v-2l3-3V2z"/></svg>';
        controls.appendChild(pinBtn);
    }
    return pinBtn;
}

function updatePanelPinUi(panel, slotIndex, cctv) {
    if (!panel) return;
    const pinBtn = ensurePanelPinButton(panel);
    if (!pinBtn) return;
    const isPinned = !!cctv && getPinnedSlotCamera(slotIndex) === cctv.id;
    if (isPinned) {
        pinBtn.classList.add('is-pinned');
        pinBtn.title = `'${cctv.name}' 카메라 고정 해제`;
        pinBtn.setAttribute('aria-pressed', 'true');
    } else {
        pinBtn.classList.remove('is-pinned');
        pinBtn.title = cctv ? `'${cctv.name}' 카메라를 이 위치에 고정` : '카메라 고정';
        pinBtn.setAttribute('aria-pressed', 'false');
    }
}

// === Local Storage (Bookmarks) ===
function getBookmarks() {
    try {
        return JSON.parse(localStorage.getItem('cctv_bookmarks') || '[]');
    } catch {
        return [];
    }
}

function toggleBookmark(item) {
    let bookmarks = getBookmarks();
    const exists = bookmarks.find(b => b.name === item.name);

    if (exists) {
        bookmarks = bookmarks.filter(b => b.name !== item.name);
    } else {
        bookmarks.unshift(item);
    }

    localStorage.setItem('cctv_bookmarks', JSON.stringify(bookmarks));
    showSearchHistory(); // Refresh
}

function deleteHistoryItem(name) {
    let history = getSearchHistory();
    history = history.filter(h => h.name !== name);
    localStorage.setItem('cctv_search_history', JSON.stringify(history));

    // Also remove from bookmarks if exists
    let bookmarks = getBookmarks();
    bookmarks = bookmarks.filter(b => b.name !== name);
    localStorage.setItem('cctv_bookmarks', JSON.stringify(bookmarks));

    showSearchHistory(); // Refresh
}

// === Mobile Keyboard Handling ===
function setupMobileKeyboardHandling() {
    if (!window.visualViewport) return;

    const viewport = window.visualViewport;
    const header = document.getElementById('header');
    const searchResults = document.getElementById('search-results');
    const searchInput = document.getElementById('search-input');

    function updateLayout() {
        // Only active if search input is focused
        if (document.activeElement !== searchInput) {
            resetLayout();
            return;
        }

        // Calculate offset from bottom of layout viewport to bottom of visual viewport
        // This handles iOS keyboard pushing visual viewport up
        // bottom position = layoutHeight - (visualHeight + visualOffsetTop)
        const offset = window.innerHeight - viewport.height - viewport.offsetTop;

        // On Android, viewport.height tracks resize, so offset might be near 0 if innerHeight resizes too.
        // On iOS, innerHeight is constant, height shrinks, offset increases.

        // If the viewport is significantly compressed (keyboard likely open)
        // or if there is a significant offset
        const isKeyboardLike = viewport.height < window.innerHeight * 0.85 || offset > 100;

        if (isKeyboardLike) {
            // Apply lifting
            // Use 0 as floor to prevent negative values
            const liftAmount = Math.max(0, offset);

            header.style.bottom = `${liftAmount}px`;
            if (searchResults) {
                // Keep search results above where the header is
                searchResults.style.bottom = `${liftAmount + 90}px`;
                // A keyboard-open panel must not occupy the whole remaining
                // screen. Preserve room for the query and the first results.
                const maxHeight = Math.max(190, Math.min(320, viewport.height - 210));
                searchResults.style.setProperty('--search-results-max-height', `${maxHeight}px`);
            }
        } else {
            resetLayout();
        }
    }

    function resetLayout() {
        header.style.removeProperty('bottom');
        if (searchResults) {
            searchResults.style.removeProperty('bottom');
            searchResults.style.removeProperty('--search-results-max-height');
        }
    }

    viewport.addEventListener('resize', updateLayout);
    viewport.addEventListener('scroll', updateLayout);

    searchInput.addEventListener('focus', updateLayout);
    searchInput.addEventListener('blur', () => {
        // Delay slightly to handle immediate focus changes or clicks
        setTimeout(() => {
            if (document.activeElement !== searchInput) {
                document.body.classList.remove('search-input-active');
                resetLayout();
            }
        }, 100);
    });
}

// === PWA Install Prompt ===
let deferredPrompt = null;

function setupPwaInstallPrompt() {
    const prompt = document.getElementById('pwa-install-prompt');
    if (!prompt) return;

    // Check if already installed (standalone mode)
    if (window.matchMedia('(display-mode: standalone)').matches) {
        prompt.remove();
        return;
    }

    // Listen for beforeinstallprompt
    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredPrompt = e;
        showInstallPrompt();
    });

    // Handle click
    prompt.addEventListener('click', async () => {
        if (!deferredPrompt) return;

        deferredPrompt.prompt();
        const { outcome } = await deferredPrompt.userChoice;
        console.log('PWA Install:', outcome);

        deferredPrompt = null;
        hideInstallPrompt();
    });
}

function showInstallPrompt() {
    const prompt = document.getElementById('pwa-install-prompt');
    if (!prompt) return;

    // Show as expanded banner
    prompt.classList.remove('hidden', 'collapsed');
    prompt.classList.add('visible');

    // Collapse to button after 2.5 seconds
    setTimeout(() => {
        prompt.classList.add('collapsed');
    }, 2500);
}

function hideInstallPrompt() {
    const prompt = document.getElementById('pwa-install-prompt');
    if (!prompt) {
        return;
    }
    prompt.classList.remove('visible');
    prompt.classList.add('hidden');
}

// Initialize on DOM ready (add to existing DOMContentLoaded or call separately)
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setupPwaInstallPrompt);
} else {
    setupPwaInstallPrompt();
}

// === Drag to Pan for Expanded Video Panels ===
function setupVideoPan() {
    const panels = document.querySelectorAll('.video-panel');

    panels.forEach(panel => {
        let isDragging = false;
        let startX, startY;
        let currentX = 50, currentY = 50; // Object position percentages (Video)
        let transX = 0, transY = 0; // Transform pixels (UTIC Iframe)

        const getVideoElement = () => panel.querySelector('video, iframe');

        const onStart = (e) => {
            // Ignore if touching controls (select box, buttons)
            if (e.target.closest('.panel-controls') || e.target.closest('.panel-floating-close')) {
                return;
            }

            isDragging = true;
            panel.classList.add('dragging');
            const touch = e.touches ? e.touches[0] : e;
            startX = touch.clientX;
            startY = touch.clientY;
            panel.dataset.didPan = 'false';

            // Initialize transformation values from current element style
            const video = getVideoElement();
            if (video && video.classList.contains('utic-iframe')) {
                transX = parseFloat(video.style.getPropertyValue('--tx')) || 0;
                transY = parseFloat(video.style.getPropertyValue('--ty')) || 0;
            }
        };

        const onMove = (e) => {
            if (!isDragging) return;
            e.preventDefault();
            const touch = e.touches ? e.touches[0] : e;
            if (Math.abs(touch.clientX - startX) > 8 || Math.abs(touch.clientY - startY) > 8) {
                panel.dataset.didPan = 'true';
            }

            const video = getVideoElement();
            if (!video) return;

            // UTIC Iframe: Use Transform Translate
            if (video.classList.contains('utic-iframe')) {
                const dx = (touch.clientX - startX);
                const dy = (touch.clientY - startY);

                transX += dx;
                transY += dy;

                video.style.setProperty('--translate-x', `${transX}px`);
                video.style.setProperty('--translate-y', `${transY}px`);
            } else {
                // Normal Video: Object Position (Percent)
                const deltaX = (touch.clientX - startX) * 0.15;
                const deltaY = panel.classList.contains('expanded')
                    ? (touch.clientY - startY) * 0.15
                    : 0;

                currentX = Math.max(0, Math.min(100, currentX - deltaX));
                currentY = Math.max(0, Math.min(100, currentY - deltaY));
                video.style.objectPosition = `${currentX}% ${currentY}%`;
            }

            startX = touch.clientX;
            startY = touch.clientY;
        };

        const onEnd = () => {
            isDragging = false;
            panel.classList.remove('dragging');
        };

        // Mouse events
        panel.addEventListener('mousedown', onStart);
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onEnd);

        // Touch events
        panel.addEventListener('touchstart', onStart, { passive: true });
        panel.addEventListener('touchmove', onMove, { passive: false });
        panel.addEventListener('touchend', onEnd);
    });
}

// Initialize pan feature
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setupVideoPan);
} else {
    setupVideoPan();
}

// === Drag to Pan for Video Layer (Map Popup) ===
function setupVideoLayerPan() {
    const content = document.querySelector('.video-layer-content');
    if (!content) return;

    let isDragging = false;
    let startX, startY;
    let currentX = 50, currentY = 50;
    let transX = 0, transY = 0; // Transform pixels

    const getVideoElement = () => document.querySelector('#video-frame video, #video-frame iframe');

    const onStart = (e) => {
        if (!content.classList.contains('maximized')) return;
        isDragging = true;
        content.classList.add('dragging');
        const touch = e.touches ? e.touches[0] : e;
        startX = touch.clientX;
        startY = touch.clientY;

        // Initialize transformation values from current element style
        // This ensures smoothness if we pause/resume or switch videos
        const video = getVideoElement();
        if (video && video.classList.contains('utic-iframe')) {
            const style = window.getComputedStyle(video);
            // We use CSS variables --tx/--ty, so read them directly from inline style or computed?
            // Inline style is safest for what we set.
            transX = parseFloat(video.style.getPropertyValue('--tx')) || 0;
            transY = parseFloat(video.style.getPropertyValue('--ty')) || 0;
        }
    };

    const onMove = (e) => {
        if (!isDragging) return;
        e.preventDefault();
        const touch = e.touches ? e.touches[0] : e;

        const video = getVideoElement();
        if (!video) return;

        if (video.classList.contains('utic-iframe')) {
            const dx = (touch.clientX - startX);
            const dy = (touch.clientY - startY);

            transX += dx;
            transY += dy;

            video.style.setProperty('--tx', `${transX}px`);
            video.style.setProperty('--ty', `${transY}px`);
        } else {
            const deltaX = (touch.clientX - startX) * 0.15;
            const deltaY = (touch.clientY - startY) * 0.15;

            currentX = Math.max(0, Math.min(100, currentX - deltaX));
            currentY = Math.max(0, Math.min(100, currentY - deltaY));
            video.style.objectPosition = `${currentX}% ${currentY}%`;
        }

        startX = touch.clientX;
        startY = touch.clientY;
    };

    const onEnd = () => {
        isDragging = false;
        content.classList.remove('dragging');
    };

    const frame = document.getElementById('video-frame');
    if (frame) {
        frame.addEventListener('mousedown', onStart);
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onEnd);
        frame.addEventListener('touchstart', onStart, { passive: true });
        frame.addEventListener('touchmove', onMove, { passive: false });
        frame.addEventListener('touchend', onEnd);
    }
}

// Initialize video layer pan
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setupVideoLayerPan);
} else {
    setupVideoLayerPan();
}

// === Dynamic UTIC Layout Calculation ===
function updateUticLayout() {
    const panels = document.querySelectorAll('.video-panel.expanded .utic-iframe');
    const layer = document.querySelector('.video-layer-content.maximized .utic-iframe');
    const targets = [...panels];
    if (layer) targets.push(layer);

    if (targets.length === 0) return;

    console.log('[Layout] Updating UTIC Layout for', targets.length, 'elements');

    targets.forEach(iframe => {
        const container = iframe.closest('.video-panel') || iframe.closest('.video-layer-content');
        if (!container) return;

        const cw = container.clientWidth;
        const ch = container.clientHeight;
        const cRatio = cw / ch;

        // Dynamic Aspect Ratio: Use hint if present (e.g. 4:3 for Namyangju/GITS)
        const is43 = iframe.dataset.aspectRatio === '4:3';
        const vRatio = is43 ? (4 / 3) : (16 / 9);

        let scale = 1;

        if (cRatio < vRatio) {
            // Container is Taller: Scale to fill HEIGHT
            scale = (ch * vRatio) / cw;
            iframe.style.setProperty('--origin-y', '0%');
        } else {
            // Container is Wider: Scale to fill WIDTH
            scale = cw / (ch * vRatio);
            iframe.style.setProperty('--origin-y', '50%');
        }

        // Apply a minimum scale of 1.0 and a tiny safety margin
        scale = Math.max(scale, 1.001);

        console.log(`[Layout] ${is43 ? '4:3' : '16:9'} | Container: ${cw}x${ch} (R:${cRatio.toFixed(2)}), Scale: ${scale.toFixed(3)}`);

        // Apply to CSS variable
        iframe.style.setProperty('--scale', scale.toFixed(3));

        // Enable drag if scaled
        if (scale > 1.01 && !iframe.dataset.dragEnabled) {
            enableIframeDrag(iframe);
        }
    });
}

// === UTIC Iframe Drag Handler ===
function enableIframeDrag(iframe) {
    if (iframe.dataset.dragEnabled) return;
    iframe.dataset.dragEnabled = 'true';

    let isDragging = false;
    let startX = 0, startY = 0;
    let translateX = 0, translateY = 0;
    let currentX = 0, currentY = 0;

    // Create drag overlay (to capture events over iframe)
    const overlay = document.createElement('div');
    overlay.className = 'utic-drag-overlay';
    overlay.style.cssText = `
        position: absolute;
        top: 0; left: 0; right: 0; bottom: 0;
        cursor: grab;
        z-index: 10;
        touch-action: none;
    `;

    const container = iframe.parentElement;
    container.style.position = 'relative';
    container.appendChild(overlay);

    function getEventPos(e) {
        if (e.touches && e.touches.length > 0) {
            return { x: e.touches[0].clientX, y: e.touches[0].clientY };
        }
        return { x: e.clientX, y: e.clientY };
    }

    function onStart(e) {
        isDragging = true;
        const pos = getEventPos(e);
        startX = pos.x - currentX;
        startY = pos.y - currentY;
        overlay.style.cursor = 'grabbing';
        e.preventDefault();
    }

    function onMove(e) {
        if (!isDragging) return;
        e.preventDefault();

        const pos = getEventPos(e);
        currentX = pos.x - startX;
        currentY = pos.y - startY;

        // Get scale and calculate bounds
        const scale = parseFloat(iframe.style.getPropertyValue('--scale')) || 1;
        const rect = container.getBoundingClientRect();
        const maxX = (rect.width * (scale - 1)) / 2;
        const maxY = (rect.height * (scale - 1)) / 2;

        // Clamp to bounds
        currentX = Math.max(-maxX, Math.min(maxX, currentX));
        currentY = Math.max(-maxY, Math.min(maxY, currentY));

        iframe.style.setProperty('--translate-x', `${currentX}px`);
        iframe.style.setProperty('--translate-y', `${currentY}px`);
    }

    function onEnd() {
        isDragging = false;
        overlay.style.cursor = 'grab';
    }

    // Mouse events
    overlay.addEventListener('mousedown', onStart);
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onEnd);

    // Touch events
    overlay.addEventListener('touchstart', onStart, { passive: false });
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('touchend', onEnd);

    // Double-tap to reset
    let lastTap = 0;
    overlay.addEventListener('click', (e) => {
        const now = Date.now();
        if (now - lastTap < 300) {
            // Double tap - reset position
            currentX = 0;
            currentY = 0;
            iframe.style.setProperty('--translate-x', '0px');
            iframe.style.setProperty('--translate-y', '0px');
        }
        lastTap = now;
    });

    // Store cleanup function
    iframe._cleanupDrag = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onEnd);
        document.removeEventListener('touchmove', onMove);
        document.removeEventListener('touchend', onEnd);
        overlay.remove();
        delete iframe.dataset.dragEnabled;
    };
}

// Bind events
window.addEventListener('resize', updateUticLayout);

// ================================================================
// 13가지 개선사항 도우미 및 핵심 로직 구현
// ================================================================

let activeMapOverlay = null;
const RECENT_CCTVS_STORAGE_KEY = 'cctv_recently_viewed_v1';

// 1. Swipe Navigation Helper
function bindSwipeNavigation(element, onSwipeLeft, onSwipeRight, shouldIgnoreFunc) {
    let startX = 0;
    let startY = 0;
    let isMouseDown = false;

    const handleStart = (clientX, clientY) => {
        if (shouldIgnoreFunc && shouldIgnoreFunc()) return;
        startX = clientX;
        startY = clientY;
    };

    const handleEnd = (clientX, clientY) => {
        if (shouldIgnoreFunc && shouldIgnoreFunc()) return;
        const diffX = clientX - startX;
        const diffY = clientY - startY;

        // Swipe threshold: 60px horizontal, vertical must be less than 1.5 * horizontal
        if (Math.abs(diffX) > 60 && Math.abs(diffY) < Math.abs(diffX) * 1.5) {
            if (diffX < 0) {
                if (typeof onSwipeLeft === 'function') onSwipeLeft();
            } else {
                if (typeof onSwipeRight === 'function') onSwipeRight();
            }
        }
    };

    element.addEventListener('touchstart', (e) => {
        if (e.touches && e.touches.length === 1) {
            handleStart(e.touches[0].clientX, e.touches[0].clientY);
        }
    }, { passive: true });

    element.addEventListener('touchend', (e) => {
        if (e.changedTouches && e.changedTouches.length === 1) {
            handleEnd(e.changedTouches[0].clientX, e.changedTouches[0].clientY);
        }
    }, { passive: true });

    element.addEventListener('mousedown', (e) => {
        if (e.target.closest('.panel-controls') || e.target.closest('.cctv-select-container') || e.target.closest('button') || e.target.closest('a')) return;
        isMouseDown = true;
        handleStart(e.clientX, e.clientY);
    });

    element.addEventListener('mouseup', (e) => {
        if (!isMouseDown) return;
        isMouseDown = false;
        handleEnd(e.clientX, e.clientY);
    });

    element.addEventListener('mouseleave', () => {
        isMouseDown = false;
    });
}

// 2. Setup Panel Swipe Navigation (PC & Mobile)
function setupPanelSwipe() {
    const panels = document.querySelectorAll('.video-panel');
    panels.forEach(panel => {
        bindSwipeNavigation(
            panel,
            // Swipe Left -> Next CCTV
            () => {
                const currentIndex = parseInt(panel.dataset.cctvIndex);
                if (Number.isFinite(currentIndex) && currentIndex + 1 < state.nearestCctvs.length) {
                    const nextCctv = state.nearestCctvs[currentIndex + 1];
                    attachStreamToPanel(panel, nextCctv, currentIndex + 1, { newIntent: true });
                }
            },
            // Swipe Right -> Prev CCTV
            () => {
                const currentIndex = parseInt(panel.dataset.cctvIndex);
                if (Number.isFinite(currentIndex) && currentIndex - 1 >= 0) {
                    const prevCctv = state.nearestCctvs[currentIndex - 1];
                    attachStreamToPanel(panel, prevCctv, currentIndex - 1, { newIntent: true });
                }
            },
            // Ignore during expanded state or active dropdowns
            () => {
                return panel.classList.contains('expanded') || !!panel.querySelector('.cctv-select-options.active');
            }
        );
    });
}

// 3. Setup Video Layer Swipe Navigation
function setupVideoLayerSwipe() {
    const layer = document.getElementById('video-layer');
    if (!layer) return;
    
    bindSwipeNavigation(
        layer,
        // Swipe Left -> Next
        () => {
            const currentCctv = findCctvById(state.activeCctvId);
            if (!currentCctv) return;
            const list = getCameraNavigationList();
            const currentIndex = list.findIndex(item => item.id === currentCctv.id);
            if (currentIndex !== -1 && currentIndex + 1 < list.length) {
                openVideoLayer(list[currentIndex + 1]);
            }
        },
        // Swipe Right -> Prev
        () => {
            const currentCctv = findCctvById(state.activeCctvId);
            if (!currentCctv) return;
            const list = getCameraNavigationList();
            const currentIndex = list.findIndex(item => item.id === currentCctv.id);
            if (currentIndex !== -1 && currentIndex - 1 >= 0) {
                openVideoLayer(list[currentIndex - 1]);
            }
        },
        // Ignore during maximized state
        () => {
            return !layer.classList.contains('active') || $('.video-layer-content')?.classList.contains('maximized');
        }
    );
}

// 4. Hls Live Check & Live Badge Rendering
// P1-2: LEVEL_LOADED only proves the playlist arrived, not that any frame
// did — a black screen used to wear a LIVE badge. Remember the manifest
// signal, but attach the badge only once the first frame is actually decoded
// (readyState >= 2 && videoWidth > 0). Until then the loading indicator
// ("영상 연결 중") is the honest state.
function bindHlsLiveCheck(hls, video) {
    if (!hls || !video) return;
    const attachLiveBadgeIfFrame = () => {
        if (video.dataset.isLive === 'true') return;
        if (video.dataset.hlsManifestLive !== 'true') return;
        if (video.readyState >= 2 && video.videoWidth > 0) {
            video.controls = false;
            video.dataset.isLive = 'true';
            ensureLiveBadge(video);
        }
    };
    hls.on(Hls.Events.LEVEL_LOADED, (event, data) => {
        const isLive = data && data.details && data.details.live;
        if (isLive) {
            video.dataset.hlsManifestLive = 'true';
            attachLiveBadgeIfFrame();
        }
    });
    ['loadeddata', 'playing', 'canplay'].forEach(eventName => {
        video.addEventListener(eventName, attachLiveBadgeIfFrame);
    });
}

function ensureLiveBadge(element) {
    const parent = element.parentElement;
    if (!parent) return;
    let badge = parent.querySelector('.live-badge');
    if (!badge) {
        badge = document.createElement('div');
        badge.className = 'live-badge';
        badge.innerHTML = '<span class="live-dot"></span>LIVE';
        parent.appendChild(badge);
    }
}

// 5. Split Screens Mode Toggle (1/2/4 layouts)
function applySplitMode(mode) {
    const nextMode = ['1', '2', '4'].includes(String(mode)) ? String(mode) : '4';
    const grid = document.getElementById('video-grid');
    if (grid) grid.setAttribute('data-split', nextMode);
    const splitControls = document.getElementById('split-controls');
    if (splitControls) {
        splitControls.querySelectorAll('.split-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.split === nextMode);
        });
    }
    try {
        localStorage.setItem('cctv_split_mode', nextMode);
    } catch (_) {}
}

function initSplitMode() {
    const grid = document.getElementById('video-grid');
    if (!grid) return;

    let savedSplit = '4';
    try {
        savedSplit = localStorage.getItem('cctv_split_mode') || '4';
    } catch (_) {}

    applySplitMode(savedSplit);

    const splitControls = document.getElementById('split-controls');
    if (!splitControls) return;

    splitControls.addEventListener('click', (e) => {
        const btn = e.target.closest('.split-btn');
        if (btn) {
            applySplitMode(btn.dataset.split);
        }
    });
}

// 6. Share Grid URL copy
function buildGridShareUrl() {
    const panels = document.querySelectorAll('.video-panel');
    const ids = [];
    panels.forEach(p => {
        const id = p.dataset.cctvId;
        if (id) ids.push(id);
    });

    const params = new URLSearchParams();
    params.set('lat', state.center.lat.toFixed(6));
    params.set('lng', state.center.lng.toFixed(6));
    params.set('name', state.keyword);
    params.set('mode', 'video');
    if (ids.length > 0) {
        params.set('cams', ids.join(','));
    }
    
    const savedSplit = localStorage.getItem('cctv_split_mode') || '4';
    params.set('split', savedSplit);

    return `${window.location.origin}${window.location.pathname}?${params.toString()}`;
}

async function copyGridShareUrl() {
    const url = buildGridShareUrl();
    await copyShareUrl(url, {
        successMessage: '4분할 CCTV 화면 공유 링크가 복사되었습니다.'
    });
}

// Fix 3: 복원 카메라를 그리드 앞에 붙이는 공통 단계. restoreInitialCams가
// ?cams=에서 읽든, reapplyRestoredGridCctvs가 기록에서 다시 읽든 같다.
function prependGridCctvs(targetCctvs) {
    if (!targetCctvs || targetCctvs.length === 0) return;
    // Fix 2: 공유 URL(?cams=)에 중복 피드가 들어 있으면 같은 영상이
    // 여러 슬롯에 뜬다. 장면 기준으로 묶어 한 번만 올린다.
    const dedupedTargets = dedupeSceneCandidates(targetCctvs, NEAREST_RESULT_LIMIT);
    const dedupedIds = new Set(dedupedTargets.map(cctv => cctv.id));
    state.nearestCctvs = [...dedupedTargets, ...state.nearestCctvs.filter(c => !dedupedIds.has(c.id))];
}

function clearRestoredGridCctvs() {
    state.restoredGridCctvIds = null;
}

function reapplyRestoredGridCctvs() {
    const ids = state.restoredGridCctvIds;
    if (!Array.isArray(ids) || ids.length === 0) return;
    const targets = [];
    const seen = new Set();
    for (const id of ids) {
        const cctv = findCctvById(id);
        if (cctv && !seen.has(cctv.id)) {
            seen.add(cctv.id);
            targets.push(cctv);
        }
    }
    prependGridCctvs(targets);
}

// 슬롯을 손으로 바꾸면 복원 기록도 그 슬롯에 맞게 고친다. 안 그러면 다음
// 재순위 때 바꾼 슬롯에 이전 복원 카메라가 되살아난다.
function updateRestoredGridCctvForSlot(panel, cctv) {
    if (!panel || !cctv || !Array.isArray(state.restoredGridCctvIds)) return;
    let slotIndex = Number(panel.dataset.slotIndex);
    if (!Number.isFinite(slotIndex)) {
        const panels = Array.from(panel.parentElement?.querySelectorAll('.video-panel') || []);
        slotIndex = panels.indexOf(panel);
    }
    if (slotIndex < 0 || slotIndex >= state.restoredGridCctvIds.length) return;
    // Fix 5: 다른 슬롯이 이미 같은 카메라를 복원 기록에 갖고 있으면
    // 덮어쓰지 않는다. 동시에 페일오버한 두 슬롯이 같은 폴백
    // (제주 용두암·탑동)을 기록에 적으면 복원 기록 자체가 중복이
    // 되고, 다음 재순위 때 중복이 되살아난다. 기록은 그대로 두고,
    // 페일오버는 예약 검사(Fix 5)가 막은 distinct 폴백을 쓴다.
    for (let i = 0; i < state.restoredGridCctvIds.length; i++) {
        if (i !== slotIndex && state.restoredGridCctvIds[i] === cctv.id) return;
    }
    state.restoredGridCctvIds[slotIndex] = cctv.id;
}

// 7. Restore Initial Cams on URL Load
function restoreInitialCams() {
    // ?cams=는 4분할 그리드 복원용이다. 지도·고속도로·세계·저장 화면에는 그리드가
    // 보이지 않으므로 무시한다. 지도 탭 URL에 남은 옛 지역 cams=가 현재 지도 주변
    // 목록(state.nearestCctvs) 맨 앞에 끼어들어, 빨간 마커를 눌렀을 때 다른 지역
    // 영상이 열리던 사고의 한 경로였다.
    if (state.mode !== 'video') return;
    const params = new URLSearchParams(window.location.search);
    const camsStr = params.get('cams');
    if (!camsStr) return;

    const ids = camsStr.split(',').map(s => s.trim()).filter(Boolean);
    const targetCctvs = [];
    const seenIds = new Set();

    for (const id of ids) {
        const cctv = findCctvById(id);
        if (cctv && !seenIds.has(cctv.id)) {
            seenIds.add(cctv.id);
            targetCctvs.push(cctv);
        }
    }

    if (targetCctvs.length > 0) {
        // Fix 3: 복원 목록을 기억해 둔다. updateNearestCctvs가 재순위할 때마다
        // reapplyRestoredGridCctvs가 다시 앞에 붙여, 지연 로드·지도 이동이
        // 복원을 날리지 않게 한다.
        state.restoredGridCctvIds = targetCctvs.map(cctv => cctv.id);
        prependGridCctvs(targetCctvs);
    }
}

// 8. Rain (Precipitation) CCTV Auto play
async function showPrecipitationCctvs() {
    const data = await loadKmaPrecipData();
    if (!data || !Array.isArray(data.points)) {
        alert('기상청 강수 데이터를 불러오지 못했습니다.');
        return;
    }

    let rainPoints = data.points.filter(p => p.pty && p.pty !== 'none');
    rainPoints.sort((a, b) => (b.rainMm6h || b.snowCm6h || 0) - (a.rainMm6h || a.snowCm6h || 0));

    if (rainPoints.length === 0) {
        alert('현재 전국 기상 관측 지점 중 비/눈이 내리는 지역이 없습니다. ☀');
        return;
    }

    const selectedPoints = rainPoints.slice(0, 4);
    const targetCctvs = [];
    const seenIds = new Set();
    
    for (const pt of selectedPoints) {
        const candidates = getNearbyCandidates(pt.lat, pt.lng, 30);
        const best = candidates.find(c => 
            c && 
            !seenIds.has(c.id) &&
            !isKnownUnavailableCamera(c) && 
            !shouldIsolateProblemCamera(c) && 
            !isUnsupportedBrowserStream(c)
        );
        if (best) {
            seenIds.add(best.id);
            targetCctvs.push(best);
        }
    }

    if (targetCctvs.length === 0) {
        alert('비가 내리는 지역 근처의 정상 작동하는 CCTV를 찾지 못했습니다.');
        return;
    }

    // Fix 2: 지점별 ID 중복 제거만으로는 부족하다. 두 강수 지점이 같은
    // 물리 카메라(UTIC·GITS 중복 행)를 각자 골라 같은 피드를 두 슬롯에
    // 올릴 수 있으니 장면 기준으로 한 번 더 묶는다.
    const dedupedTargets = dedupeSceneCandidates(targetCctvs, 4);
    const dedupedIds = new Set(dedupedTargets.map(cctv => cctv.id));

    // Fix 3: 강수 선택이 그리드를 바꾸면 ?cams= 복원은 끝난다.
    clearRestoredGridCctvs();
    if (!state.backupNearestCctvs) {
        state.backupNearestCctvs = [...state.nearestCctvs];
    }

    state.nearestCctvs = [...dedupedTargets, ...state.nearestCctvs.filter(c => !dedupedIds.has(c.id))];
    showPrecipitationBanner(selectedPoints);
    renderVideoGrid();
}

function showPrecipitationBanner(points) {
    const names = escapeHtml(points.map(p => p.name).join(', '));
    showCctvRestoreBanner(`🌧 실시간 강수 지역 (<strong>${names}</strong>) CCTV 재생 중`);
}

// Shared "temporary CCTV selection" banner (rain, highway congestion, route).
// messageHtml must already be escaped by the caller.
function showCctvRestoreBanner(messageHtml, options = {}) {
    const { buttonLabel = '원래 위치로 복귀', action = 'restore' } = options;
    let banner = document.getElementById('precip-restore-banner');
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'precip-restore-banner';
        banner.className = 'precip-restore-banner';
        document.body.appendChild(banner);
    }
    const onclickAttr = action === 'highway-list' ? 'returnToHighwayListFromVideo()' : 'restoreOriginalCctvs()';
    banner.innerHTML = `
        <div class="precip-banner-content" style="display:flex;align-items:center;gap:12px;">
            <span>${messageHtml}</span>
            <button type="button" class="precip-restore-btn" onclick="${onclickAttr}">${escapeHtml(buttonLabel)}</button>
            <button type="button" class="precip-restore-close" onclick="dismissCctvRestoreBanner()" aria-label="알림 닫기">\u00d7</button>
        </div>
    `;
    banner.classList.add('active');
    document.body.classList.add('has-restore-banner');
}

function clearHighwayVideoMode() {
    state.activeHighwayVideoRoute = null;
    document.body.classList.remove('highway-video-active');
    if (state.backupKeyword !== null) {
        state.keyword = state.backupKeyword;
        const input = $('#search-input');
        if (input) input.value = state.backupKeyword;
        state.backupKeyword = null;
    }
}

function returnToHighwayListFromVideo() {
    clearRestoredGridCctvs();
    if (state.backupNearestCctvs) {
        state.nearestCctvs = [...state.backupNearestCctvs];
        state.backupNearestCctvs = null;
    }
    clearHighwayVideoMode();
    const banner = document.getElementById('precip-restore-banner');
    if (banner) banner.classList.remove('active');
    document.body.classList.remove('has-restore-banner');
    switchMode('highway');
}
window.returnToHighwayListFromVideo = returnToHighwayListFromVideo;

function restoreOriginalCctvs() {
    // Fix 3: 원래 선택으로 돌아가면 ?cams= 복원 기록도 끝난다.
    clearRestoredGridCctvs();
    clearHighwayVideoMode();
    if (state.backupNearestCctvs) {
        state.nearestCctvs = [...state.backupNearestCctvs];
        state.backupNearestCctvs = null;
    }
    const banner = document.getElementById('precip-restore-banner');
    if (banner) {
        banner.classList.remove('active');
    }
    document.body.classList.remove('has-restore-banner');
    updateNearestCctvs();
    renderVideoGrid();
    syncUrlState();
}
window.restoreOriginalCctvs = restoreOriginalCctvs;

// 알림 pill만 닫는다 (선택한 CCTV는 그대로 두고, 닫은 배너는 다시 뜨지 않는다).
function dismissCctvRestoreBanner() {
    const banner = document.getElementById('precip-restore-banner');
    if (banner) {
        banner.classList.remove('active');
    }
    document.body.classList.remove('has-restore-banner');
}
window.dismissCctvRestoreBanner = dismissCctvRestoreBanner;

// 9. Recently Viewed CCTV Tracking
function addRecentlyViewedCctv(cctv) {
    if (!cctv || !cctv.id) return;
    try {
        let list = JSON.parse(localStorage.getItem(RECENT_CCTVS_STORAGE_KEY) || '[]');
        list = list.filter(item => item.id !== cctv.id);
        list.unshift({
            id: cctv.id,
            name: cctv.name,
            source: cctv.source,
            lat: cctv.lat,
            lng: cctv.lng
        });
        list = list.slice(0, 10);
        localStorage.setItem(RECENT_CCTVS_STORAGE_KEY, JSON.stringify(list));
    } catch (e) {
        console.warn('Failed to save recently viewed CCTV:', e);
    }
}

function deleteRecentCctv(cctvId) {
    try {
        let list = JSON.parse(localStorage.getItem(RECENT_CCTVS_STORAGE_KEY) || '[]');
        list = list.filter(item => item.id !== cctvId);
        localStorage.setItem(RECENT_CCTVS_STORAGE_KEY, JSON.stringify(list));
    } catch (_) {}
    showSearchHistory();
}

function renderRecentCctvSearchItem(cctv) {
    const parsed = parseCctvLabel(cctv.name || 'CCTV');
    const sourceMeta = getSourceMeta(cctv);
    const health = getCameraHealthMeta(cctv);
    const confidence = getCameraPlaybackConfidence(cctv, health);
    const statusLabel = getCctvStatusLabel(cctv);
    const directionHtml = parsed.direction
        ? `<span class="cctv-favorite-direction"> (${escapeHtml(parsed.direction)})</span>`
        : '';
    return `
        <div class="search-result-item recent-cctv-item" data-cctv-id="${escapeHtml(cctv.id)}">
            <div class="search-result-info">
                <div class="search-result-name">
                    <span class="source-dot" style="background:${sourceMeta.color}" aria-hidden="true"></span>
                    ${renderCctvRouteBadgesHtml(parsed)}${escapeHtml(parsed.main)}${directionHtml}
                    <span class="cctv-status-dot tone-${confidence.tone}" style="display:inline-block; margin-left:6px; vertical-align:middle;" title="${confidence.label} · ${confidence.title}"></span>
                </div>
                <div class="search-result-address">${escapeHtml(sourceMeta.label)}${statusLabel ? ` · ${escapeHtml(statusLabel)}` : ''}</div>
            </div>
            <div class="search-result-actions">
                <button class="btn-delete" data-action="delete-recent-cctv" title="삭제">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                    </svg>
                </button>
            </div>
        </div>
    `;
}

// 10. Highway traffic (한국도로공사 실시간 소통, via Oracle /highway-traffic)
// The proxy caches data.ex.co.kr trafficAmountByRealtime for ~3 minutes and
// serves the last good snapshot when upstream fails. Everything here degrades
// silently: no snapshot -> no badges, the route list still works from the
// CCTV catalog alone. Direction codes (updownTypeCode) are intentionally not
// labelled 상행/하행 because that mapping is unverified.
const HIGHWAY_TRAFFIC_URL = `${PUBLIC_PROXY_BASE}/highway-traffic`;
const HIGHWAY_TRAFFIC_REFRESH_MS = 3 * 60 * 1000;
const HIGHWAY_TRAFFIC_FAILURE_RETRY_MS = 60 * 1000;
const HIGHWAY_TRAFFIC_TIMEOUT_MS = 20000;
const HIGHWAY_TRAFFIC_HEDGE_MS = 2000;
const HIGHWAY_ROUTE_RETRY_MS = 15000;
// The relay/upstream can keep serving an old snapshot; don't present hours-old
// congestion as current. Older snapshots are treated as unavailable.
const HIGHWAY_TRAFFIC_MAX_OBSERVED_AGE_MS = 90 * 60 * 1000;

function isHighwayTrafficOutdated(data, now = Date.now()) {
    const observed = Date.parse(data?.observed_at || '');
    return Number.isFinite(observed) && now - observed > HIGHWAY_TRAFFIC_MAX_OBSERVED_AGE_MS;
}
const HIGHWAY_CONGESTED_CCTV_LIMIT = 12;
const HIGHWAY_GRADE_META = {
    1: { label: '원활', tone: 'free' },
    2: { label: '서행', tone: 'slow' },
    3: { label: '정체', tone: 'jam' }
};
const HIGHWAY_POINT_SUFFIX_RE = /(나들목|분기점|요금소|영업소|휴게소|톨게이트|IC|JCT|JC|TG)$/i;
const HIGHWAY_FACILITY_TOKEN_RE = /(나들목|분기점|요금소|영업소|휴게소|톨게이트|IC|JCT|JC|TG)$/i;

const highwayTrafficState = {
    data: null,
    index: null,
    fetchedAt: 0,
    lastAttemptAt: 0,
    pending: null
};

function normalizeHighwayRouteName(raw) {
    return String(raw || '').replace(/\([^)]*\)/g, '').replace(/\s+/g, '').trim();
}

function isHighwayRouteName(route) {
    return /선$/.test(route) && !/^(위임)?국도|^지방도|^시도|^군도/.test(route);
}

function highwayPointKey(text) {
    return String(text || '').replace(/\s+/g, '').replace(HIGHWAY_POINT_SUFFIX_RE, '');
}

// "[경부선][부산]경부동탄터널(부산1)" / "[경부선] 서울TG" -> { route, point }
function parseHighwayCctvName(name) {
    const match = String(name || '').match(/^\s*\[([^\]]+)\]\s*(.+)$/);
    if (!match) return null;
    const route = normalizeHighwayRouteName(match[1]);
    if (!isHighwayRouteName(route)) return null;
    const point = match[2]
        .replace(/^\s*\[[^\]]*\]\s*/, '')
        .replace(/\([^)]*\)|\[[^\]]*\]/g, '')
        .replace(/[-_]\s*\d+\s*\/\s*\d+\s*$/, '')
        .replace(/\s+/g, '')
        .trim();
    if (!point) return null;
    return { route, point, pointKey: highwayPointKey(point) };
}

const highwayCctvInfoCache = new Map();

let highwayRouteExtraMap = new Map();
// 좌표 이상치로 격리된 노선 CCTV. scripts/route_geometry_guard.py 가 만든 목록을
// 그대로 따른다(노선 목록·폴리라인에서 제외).
let highwayRouteQuarantine = new Set();
async function loadHighwayRouteExtra() {
    try {
        const [response, outlierResponse] = await Promise.all([
            fetch('data/highway_route_extra.json', { cache: 'no-cache' }),
            fetch('data/route_coord_outliers.json', { cache: 'no-cache' }).catch(() => null)
        ]);
        if (outlierResponse && outlierResponse.ok) {
            try {
                const outliers = await outlierResponse.json();
                const cameras = outliers?.cameras || {};
                highwayRouteQuarantine = new Set(Object.keys(cameras));
            } catch (_) { /* 형식이 깨졌으면 기존 격리 목록을 유지한다 */ }
        }
        if (!response.ok) return;
        const data = await response.json();
        const cameras = data?.cameras || {};
        highwayRouteExtraMap = new Map(Object.entries(cameras));
        // 편입 목록이 늦게 도착했으므로 이미 만들어 둔 노선 카탈로그를 버린다.
        cachedHighwayCatalog = null;
        cachedHighwayRouteMap = null;
        cachedHighwayCatalogLength = -1;
    } catch (_) { /* 파일이 없으면 이름 파싱만 쓴다 */ }
}

function getHighwayCctvInfo(cctv) {
    const name = cctv?.name;
    if (!name) return null;
    // 원천 좌표가 튀는 CCTV는 노선 소속에서 격리한다(일반 지도 마커·영상은 그대로).
    if (cctv?.id && highwayRouteQuarantine.has(String(cctv.id))) return null;
    if (!highwayCctvInfoCache.has(name)) {
        highwayCctvInfoCache.set(name, parseHighwayCctvName(name));
    }
    const parsed = highwayCctvInfoCache.get(name);
    if (parsed) return parsed;
    // [노선] 태그가 없는 도시 CCTV는 지오메트리로 만든 편입 목록에서 찾는다.
    const extra = cctv?.id ? highwayRouteExtraMap.get(cctv.id) : null;
    if (extra) {
        const route = normalizeHighwayRouteName(extra.route);
        const point = String(extra.point || '').trim();
        if (route && point) return { route, point, pointKey: highwayPointKey(point), extra: true };
    }
    return null;
}

function makeHighwaySectionEntry(section) {
    const tokens = String(section?.conzoneName || '').split('-').map(token => token.replace(/\s+/g, '')).filter(Boolean);
    return {
        section,
        tokens,
        keys: tokens.map(highwayPointKey).filter(token => token.length >= 2)
    };
}

// CCTV 이름표의 노선명과 도로공사 소통 자료의 노선명이 다른 경우.
// whole=false 는 그 노선의 일부만 지나므로 구간만 잇고 노선 평균은 빌려 오지 않는다.
// scripts/build_highway_sections.py 의 ROUTE_ALIASES 와 같아야 한다(테스트가 비교한다).
const HIGHWAY_RING2_ROUTES = ['수도권제2순환선', '인천김포선', '봉담동탄선', '봉담송산선', '화성광주선'];
const HIGHWAY_ROUTE_ALIASES = {
    '익산포항선': { from: ['익산장수선', '대구포항선'], whole: true },
    '새만금포항선': { from: ['새만금전주선', '익산장수선', '대구포항선'], whole: true },
    '구리포천선': { from: ['세종포천선'], whole: false },
    '천안논산선': { from: ['논산천안선'], whole: true },
    '대전당진선': { from: ['당진대전선'], whole: true },
    '인천국제공항선': { from: ['인천공항선'], whole: true },
    '호남선지선': { from: ['호남지선'], whole: true },
    '중앙지선': { from: ['중앙선지선'], whole: true },
    '남해선제1지선': { from: ['남해1지선'], whole: true },
    '남해선제2지선': { from: ['남해2지선'], whole: true },
    '부산항신항선': { from: ['부산신항선'], whole: true },
    '제2영동선': { from: ['광주원주선'], whole: true },
    '서부내륙선': { from: ['익산평택선', '익산평택지선'], whole: true },
    '안양성남선': { from: ['제2경인선'], whole: false },
    '청주상주선': { from: ['청주영덕선'], whole: false },
    '수도권제2순환선': { from: HIGHWAY_RING2_ROUTES, whole: true },
    '제2외곽순환선': { from: HIGHWAY_RING2_ROUTES, whole: false },
    '제2순환선': { from: HIGHWAY_RING2_ROUTES, whole: false }
};

function applyHighwayRouteAliases(routes, sectionsByRoute) {
    const aliased = Object.entries(HIGHWAY_ROUTE_ALIASES).map(([route, { from, whole }]) => ({
        route,
        whole,
        entries: from.flatMap(name => sectionsByRoute.get(name) || []),
        observedAt: from.map(name => routes.get(name)?.observed_at).find(Boolean)
    }));
    aliased.forEach(({ route, whole, entries, observedAt }) => {
        if (!entries.length) return;
        sectionsByRoute.set(route, entries);
        const graded = entries.map(entry => entry.section).filter(section => section.grade);
        const speeds = graded.map(section => section.speed).filter(Number.isFinite);
        if (!whole || !graded.length) return;
        routes.set(route, {
            routeName: route,
            grade: Math.max(...graded.map(section => section.grade)),
            avgSpeed: speeds.length ? Math.round(speeds.reduce((sum, speed) => sum + speed, 0) / speeds.length) : undefined,
            sections: graded.length,
            congestedSections: graded.filter(section => section.grade === 3).length,
            slowSections: graded.filter(section => section.grade === 2).length,
            observed_at: observedAt
        });
    });
}

function buildHighwayTrafficIndex(data) {
    const routes = new Map();
    const sectionsByRoute = new Map();
    (Array.isArray(data?.routes) ? data.routes : []).forEach(route => {
        const key = normalizeHighwayRouteName(route.routeName);
        if (key) routes.set(key, route);
    });
    (Array.isArray(data?.sections) ? data.sections : []).forEach(section => {
        const key = normalizeHighwayRouteName(section.routeName);
        if (!key) return;
        if (!sectionsByRoute.has(key)) sectionsByRoute.set(key, []);
        sectionsByRoute.get(key).push(makeHighwaySectionEntry(section));
    });
    applyHighwayRouteAliases(routes, sectionsByRoute);
    return { routes, sectionsByRoute };
}

function highwaySectionMatchesPoint(entry, info) {
    if (!info || !info.point) return false;
    if (info.pointKey.length >= 2 && entry.keys.includes(info.pointKey)) return true;
    // "고등IC서울" contains the "고등IC" endpoint; only trust facility tokens
    // (IC/TG/JC/...) so short place names do not over-match.
    return entry.tokens.some(token => token.length >= 3
        && HIGHWAY_FACILITY_TOKEN_RE.test(token)
        && info.point.includes(token));
}

function getHighwayTrafficForCctv(cctv) {
    const info = getHighwayCctvInfo(cctv);
    const index = highwayTrafficState.index;
    if (!info || !index) return null;

    const matches = (index.sectionsByRoute.get(info.route) || [])
        .filter(entry => highwaySectionMatchesPoint(entry, info))
        .map(entry => entry.section)
        .filter(section => section.grade);
    if (matches.length > 0) {
        // Both directions/adjacent sections can match; show the worst one.
        matches.sort((a, b) => (b.grade - a.grade) || ((a.speed ?? 999) - (b.speed ?? 999)));
        const worst = matches[0];
        return {
            scope: 'section',
            routeName: info.route,
            grade: worst.grade,
            speed: worst.speed,
            observedAt: worst.observed_at || highwayTrafficState.data?.observed_at,
            label: worst.conzoneName
        };
    }

    const route = index.routes.get(info.route);
    if (route && route.grade) {
        return {
            scope: 'route',
            routeName: info.route,
            grade: route.grade,
            speed: route.avgSpeed,
            observedAt: route.observed_at || highwayTrafficState.data?.observed_at,
            label: `${info.route} 전체`
        };
    }
    return null;
}

function formatHighwayObservedTime(iso) {
    const match = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (!match) return '';
    const [, year, month, day, hour, minute] = match;
    // Observed times are KST; users are in Korea, so compare in local time.
    const now = new Date();
    const sameDay = Number(year) === now.getFullYear()
        && Number(month) === now.getMonth() + 1
        && Number(day) === now.getDate();
    // 같은 날은 시각만, 다른 날은 LDS §27 약식 일시(26.12.30 (수) 15:50)로 쓴다.
    const DOW = '일월화수목금토';
    return sameDay ? `${hour}:${minute}` : `${String(year).slice(2)}.${month}.${day} (${DOW[new Date(Date.UTC(+year, +month - 1, +day)).getUTCDay()]}) ${hour}:${minute}`;
}

function formatHighwayTrafficText(traffic) {
    if (!traffic) return '';
    const meta = HIGHWAY_GRADE_META[traffic.grade];
    if (!meta) return '';
    const speedText = Number.isFinite(traffic.speed)
        ? (traffic.scope === 'route' ? ` · 평균 ${traffic.speed}km/h` : ` · ${traffic.speed}km/h`)
        : '';
    const prefix = traffic.scope === 'route' ? `${traffic.routeName} ` : '';
    const observed = formatHighwayObservedTime(traffic.observedAt);
    return `${prefix}${meta.label}${speedText}${observed ? ` (${observed} 기준)` : ''}`;
}

function buildHighwayTrafficBadgeHtml(traffic, extraClass = '') {
    const text = formatHighwayTrafficText(traffic);
    const meta = HIGHWAY_GRADE_META[traffic?.grade];
    if (!text || !meta) return '';
    const stale = highwayTrafficState.data?.stale;
    const title = `${traffic.label || traffic.routeName} · 한국도로공사 실시간 소통${stale ? ' · 최신 정보 지연 가능' : ''}`;
    return `<span class="highway-traffic-badge tone-${meta.tone}${stale ? ' is-stale' : ''} ${extraClass}" title="${escapeHtml(title)}">${escapeHtml(text)}</span>`;
}

function highwayTrafficIsFresh() {
    return highwayTrafficState.data && Date.now() - highwayTrafficState.fetchedAt < HIGHWAY_TRAFFIC_REFRESH_MS;
}

async function fetchHighwayTrafficSnapshot(url) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), HIGHWAY_TRAFFIC_TIMEOUT_MS) : null;
    try {
        const response = await fetch(url, controller ? { signal: controller.signal } : {});
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (!data || data.ok === false || !Array.isArray(data.sections)) throw new Error('invalid payload');
        if (isHighwayTrafficOutdated(data)) throw new Error(`outdated snapshot (${data.observed_at})`);
        return data;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

// 기본 서버가 실패하거나 2초 안에 답하지 않으면 예비 서버도 함께 불러 먼저 온 값을 쓴다.
function fetchHighwayTrafficFromAny(urls) {
    return new Promise((resolve, reject) => {
        let next = 0;
        let failed = 0;
        let timer = null;
        const start = () => {
            clearTimeout(timer);
            if (next >= urls.length) return;
            const url = urls[next];
            next += 1;
            if (next < urls.length) timer = setTimeout(start, HIGHWAY_TRAFFIC_HEDGE_MS);
            fetchHighwayTrafficSnapshot(url).then(data => {
                clearTimeout(timer);
                next = urls.length;
                resolve(data);
            }, error => {
                failed += 1;
                if (failed === urls.length) reject(error);
                else start();
            });
        };
        start();
    });
}

async function loadHighwayTraffic(options = {}) {
    if (!options.force && highwayTrafficIsFresh()) return highwayTrafficState.data;
    if (highwayTrafficState.pending) return highwayTrafficState.pending;
    if (!options.force && !highwayTrafficState.data
        && Date.now() - highwayTrafficState.lastAttemptAt < HIGHWAY_TRAFFIC_FAILURE_RETRY_MS) {
        return null;
    }

    highwayTrafficState.lastAttemptAt = Date.now();
    highwayTrafficState.pending = (async () => {
        try {
            let data;
            try {
                data = await fetchHighwayTrafficFromAny([HIGHWAY_TRAFFIC_URL, `${GITS_PROXY_BASE}/highway-traffic`]);
            } catch (error) {
                if (highwayTrafficState.data && isHighwayTrafficOutdated(highwayTrafficState.data)) {
                    highwayTrafficState.data = null;
                    highwayTrafficState.index = null;
                }
                throw error;
            }
            highwayTrafficState.data = data;
            highwayTrafficState.index = buildHighwayTrafficIndex(data);
            highwayTrafficState.fetchedAt = Date.now();
            return data;
        } catch (error) {
            console.warn('[highway] traffic unavailable:', error?.message || error);
            // Keep any previous snapshot; badges keep showing its observed time.
            return highwayTrafficState.data;
        } finally {
            highwayTrafficState.pending = null;
        }
    })();
    return highwayTrafficState.pending;
}

function ensureHighwayTrafficFor(cctvs) {
    if (!Array.isArray(cctvs) || !cctvs.some(cctv => getHighwayCctvInfo(cctv))) return;
    if (highwayTrafficIsFresh()) return;
    loadHighwayTraffic().then(data => {
        if (data) refreshHighwayTrafficBadges();
    }).catch(() => {});
}

function renderPanelTrafficBadge(panel, cctv) {
    if (!panel) return;
    if (cctv) ensureHighwayTrafficFor([cctv]);
    const existing = panel.querySelector('.panel-traffic-badge');
    const traffic = getHighwayTrafficForCctv(cctv);
    const html = traffic ? buildHighwayTrafficBadgeHtml(traffic, 'panel-traffic-badge') : '';
    if (!html) {
        existing?.remove();
        return;
    }
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html;
    const badge = wrapper.firstElementChild;
    if (existing) existing.replaceWith(badge);
    else panel.appendChild(badge);
}

function renderVideoLayerTrafficBadge(cctv) {
    const block = $('#video-layer-title .video-title-block');
    if (!block) return;
    block.querySelector('.video-layer-traffic-badge')?.remove();
    ensureHighwayTrafficFor([cctv]);
    const traffic = getHighwayTrafficForCctv(cctv);
    if (!traffic) return;
    const html = buildHighwayTrafficBadgeHtml(traffic, 'video-layer-traffic-badge');
    if (html) block.insertAdjacentHTML('beforeend', html);
}

function refreshHighwayTrafficBadges() {
    document.querySelectorAll('.video-panel').forEach(panel => {
        const cctv = getPanelCctv(panel);
        if (cctv) renderPanelTrafficBadge(panel, cctv);
    });
    if ($('#video-layer')?.classList.contains('active') && state.activeCctvId) {
        const active = state.nearestCctvs.find(item => item.id === state.activeCctvId) || findCctvById(state.activeCctvId);
        if (active) renderVideoLayerTrafficBadge(active);
    }
    if (state.mode === 'highway') renderHighwayRouteList();
}

function isPlayableHighwayCandidate(cctv) {
    return cctv
        && !isKnownUnavailableCamera(cctv)
        && !shouldIsolateProblemCamera(cctv)
        && !isUnsupportedBrowserStream(cctv);
}

function hasFreshHighwayZ3Cache() {
    return Boolean(z3CacheData) && Object.keys(z3CacheData).length > 0;
}

// === 고속도로 영상 토큰 안내 =============================================
// UTIC Z3 토큰 캐시가 비었거나 오래되면 노선 목록 위에 안내를 띄운다.
// 소통 정보는 그대로 보이므로 안내는 '영상만 늦어진다'는 사실과 다음 확인 시각을 전한다.
const HIGHWAY_TOKEN_RETRY_MS = 60000;
let highwayTokenRetryTimer = null;
let highwayTokenRetryBusy = false;
let highwayTokenProbeStarted = false;

function getHighwayTokenNoticeState() {
    if (!z3CacheData) return null;                       // 아직 로드 전 — 안내 없음
    if (!hasFreshHighwayZ3Cache()) return { kind: 'missing' };
    if (Number.isFinite(z3CacheAgeMs) && z3CacheAgeMs > Z3_CACHE_STALE_MS) {
        return { kind: 'stale', ageMin: Math.round(z3CacheAgeMs / 60000) };
    }
    return null;
}

// 고속도로 화면에 들어오면 토큰 캐시를 한 번 확인한다(비어 있으면 안내가 뜨게).
function probeHighwayTokenCache() {
    if (highwayTokenProbeStarted || z3CacheData) return;
    highwayTokenProbeStarted = true;
    loadZ3Cache().then(() => { if (state.mode === 'highway') renderHighwayRouteList(); }).catch(() => {});
}

function formatHighwayTokenAge(ageMin) {
    if (!Number.isFinite(ageMin)) return '';
    if (ageMin < 60) return `${Math.max(1, Math.round(ageMin))}분 전`;
    const hours = Math.floor(ageMin / 60);
    const minutes = Math.round(ageMin % 60);
    return minutes ? `${hours}시간 ${minutes}분 전` : `${hours}시간 전`;
}

function renderHighwayTokenNotice() {
    const notice = $('#highway-token-notice');
    if (!notice) return;
    if (state.mode === 'highway') probeHighwayTokenCache();
    const stateInfo = getHighwayTokenNoticeState();
    if (!stateInfo) {
        notice.hidden = true;
        clearHighwayTokenRetry();
        return;
    }
    const title = $('#highway-token-notice-title');
    const text = $('#highway-token-notice-text');
    const meta = $('#highway-token-notice-meta');
    if (stateInfo.kind === 'stale') {
        if (title) title.textContent = `도로공사 영상 토큰이 ${formatHighwayTokenAge(stateInfo.ageMin)} 것이라 일부 영상이 안 열릴 수 있습니다`;
        if (text) text.textContent = '노선·구간 소통 정보는 그대로 볼 수 있습니다. 새 토큰을 받으면 영상이 바로 열립니다.';
    } else {
        if (title) title.textContent = '도로공사 영상 토큰이 아직 갱신되지 않았습니다';
        if (text) text.textContent = '노선·구간 소통 정보는 그대로 볼 수 있습니다. 도로공사 CCTV 영상은 토큰이 도착하는 대로 열립니다.';
    }
    if (meta) {
        meta.textContent = highwayTokenRetryBusy
            ? '토큰을 다시 확인하는 중입니다…'
            : `${Math.round(HIGHWAY_TOKEN_RETRY_MS / 1000)}초마다 자동으로 다시 확인합니다`;
    }
    notice.hidden = false;
    scheduleHighwayTokenRetry();
}

function clearHighwayTokenRetry() {
    if (highwayTokenRetryTimer) {
        clearTimeout(highwayTokenRetryTimer);
        highwayTokenRetryTimer = null;
    }
}

function scheduleHighwayTokenRetry() {
    if (highwayTokenRetryTimer || highwayTokenRetryBusy) return;
    highwayTokenRetryTimer = setTimeout(() => {
        highwayTokenRetryTimer = null;
        // 배너가 보이는 화면(고속도로)에서만 다시 확인한다.
        if (state.mode !== 'highway') return;
        if (!getHighwayTokenNoticeState()) return;
        refreshHighwayTokenCache();
    }, HIGHWAY_TOKEN_RETRY_MS);
}

async function refreshHighwayTokenCache() {
    if (highwayTokenRetryBusy) return;
    highwayTokenRetryBusy = true;
    const button = $('#highway-token-retry');
    if (button) {
        button.disabled = true;
        button.textContent = '확인 중…';
    }
    renderHighwayTokenNotice();
    try {
        await loadZ3Cache(true);
    } catch (_) { /* 실패해도 기존 안내를 유지한다 */ }
    highwayTokenRetryBusy = false;
    if (button) {
        button.disabled = false;
        button.textContent = '다시 시도';
    }
    renderHighwayTokenNotice();
    if (state.mode === 'highway') renderHighwayRouteList();
}

function updateHighwayMenuAvailability() {
    const button = $('#mode-tabs [data-mode-tab="highway"]');
    if (!button) return;
    button.disabled = false;
    button.removeAttribute('aria-disabled');
}

async function ensureHighwayPlaybackReady() {
    try {
        await loadZ3Cache();
    } catch (_) {}
    return true;
}

function decorateHighwaySelection(cctv) {
    const lat = Number(cctv.lat);
    const lng = Number(cctv.lng);
    const distance = Number.isFinite(cctv.distance)
        ? cctv.distance
        : (Number.isFinite(lat) && Number.isFinite(lng) && state.center ? getDistance(state.center.lat, state.center.lng, lat, lng) : cctv.distance);
    return { ...cctv, distance: Number.isFinite(distance) ? distance : cctv.distance, _health: getCameraHealthMeta(cctv) };
}

let cachedHighwayCatalog = null;
let cachedHighwayCatalogSource = null;
let cachedHighwayCatalogLength = -1;
let cachedHighwayRouteMap = null;

function getHighwayRouteCatalog() {
    if (cachedHighwayCatalog && cachedHighwayCatalogSource === state.cctvData && cachedHighwayCatalogLength === state.cctvData?.length) {
        return cachedHighwayCatalog;
    }
    const routes = new Map();
    (state.cctvData || []).forEach(cctv => {
        const info = getHighwayCctvInfo(cctv);
        if (!info) return;
        if (!routes.has(info.route)) routes.set(info.route, { routeName: info.route, cctvs: [] });
        routes.get(info.route).cctvs.push(cctv);
    });
    cachedHighwayCatalog = Array.from(routes.values());
    cachedHighwayRouteMap = routes;
    cachedHighwayCatalogSource = state.cctvData;
    cachedHighwayCatalogLength = state.cctvData?.length || 0;
    return cachedHighwayCatalog;
}

function getHighwayRouteItem(routeName) {
    if (!cachedHighwayRouteMap || cachedHighwayCatalogSource !== state.cctvData || cachedHighwayCatalogLength !== state.cctvData?.length) {
        getHighwayRouteCatalog();
    }
    return cachedHighwayRouteMap?.get(routeName) || null;
}

// P1-4: the toast count is capped at NEAREST_RESULT_LIMIT, so a full route
// reads "CCTV 100개" while the list says 190 points and the detail says 60.
// Say "최대" when the cap bit, so the three numbers stop looking like they
// disagree about the same thing.
function formatHighwayCctvCount(count) {
    return count >= NEAREST_RESULT_LIMIT ? `최대 ${count}개` : `${count}개`;
}

function applyHighwayCctvSelection(targetCctvs, bannerHtml, options = {}) {
    const { routeName = null } = options;
    // Fix 3: 노선 선택이 그리드를 바꾸면 ?cams= 복원은 끝난다.
    clearRestoredGridCctvs();
    // Fix 2: 방어선 — 이 함수를 거치는 모든 선택은 물리 피드당 최대 한
    // 슬롯만 차지한다 (노선 선택 외의 호출자도 같은 보장을 받는다).
    const dedupedTargets = dedupeSceneCandidates(targetCctvs, NEAREST_RESULT_LIMIT);
    if (dedupedTargets.length === 0) return false;
    if (!state.backupNearestCctvs) {
        state.backupNearestCctvs = [...state.nearestCctvs];
    }
    const seenIds = new Set(dedupedTargets.map(cctv => cctv.id));
    state.nearestCctvs = [
        ...dedupedTargets.map(decorateHighwaySelection),
        ...state.nearestCctvs.filter(cctv => !seenIds.has(cctv.id))
    ].slice(0, NEAREST_RESULT_LIMIT);
    if (routeName) {
        if (state.backupKeyword === null) state.backupKeyword = state.keyword || '';
        state.activeHighwayVideoRoute = routeName;
        document.body.classList.add('highway-video-active');
        const searchInput = $('#search-input');
        if (searchInput) searchInput.value = routeName;
    }
    if (typeof applySplitMode === 'function') applySplitMode('4');
    closeHighwayRouteDetail({ silent: true });
    if (state.mode !== 'video') {
        if (typeof pushModeHistory === 'function') pushModeHistory('video');
        switchMode('video');
    }
    showCctvRestoreBanner(
        bannerHtml,
        routeName ? { buttonLabel: '노선 목록으로', action: 'highway-list' } : {}
    );
    renderVideoGrid();
    if (typeof syncUrlState === 'function') syncUrlState();
    return true;
}

// 6. Highway route selector (SERVICE_ANALYSIS Phase 2 "Highway list selector").
// target: 'video'(4분할) | 'map'(지도 위 노선). 없으면 지금 보는 페이지를 따른다.
async function showHighwayRouteCctvs(routeName, buttonEl, target) {
    const origHtml = buttonEl ? buttonEl.innerHTML : '';
    if (buttonEl) {
        buttonEl.disabled = true;
        buttonEl.textContent = '불러오는 중...';
    }

    try {
        const route = getHighwayRouteItem(routeName) || getHighwayRouteCatalog().find(item => item.routeName === routeName);
        if (!route) return;
        if (!await ensureHighwayPlaybackReady()) return;

        const destination = target || (state.mode === 'map' ? 'map' : 'video');
        if (destination === 'map') {
            await showHighwayRouteOnMap(routeName);
            return;
        }

        const centerLat = state.center?.lat ?? 37.5665;
        const centerLng = state.center?.lng ?? 126.9780;
        const ranked = route.cctvs
            .filter(isPlayableHighwayCandidate)
            .map(cctv => {
                const lat = Number(cctv.lat);
                const lng = Number(cctv.lng);
                const distance = (Number.isFinite(lat) && Number.isFinite(lng))
                    ? getDistance(centerLat, centerLng, lat, lng)
                    : 999999;
                return {
                    cctv,
                    traffic: getHighwayTrafficForCctv(cctv),
                    distance
                };
            })
            .sort((a, b) => {
                const gradeA = a.traffic?.scope === 'section' ? a.traffic.grade : 0;
                const gradeB = b.traffic?.scope === 'section' ? b.traffic.grade : 0;
                if (gradeA !== gradeB) return gradeB - gradeA;
                return a.distance - b.distance;
            })
            .map(item => ({ ...item.cctv, distance: item.distance }))
            .slice(0, NEAREST_RESULT_LIMIT);

        if (ranked.length === 0) {
            alert(`${routeName}에서 재생 가능한 CCTV를 찾지 못했습니다.`);
            return;
        }

        // Fix 2: 노선 경로는 기존 중복 제거를 전혀 거치지 않아 같은 피드가
        // 3개 슬롯을 채웠다(시흥영업소: UTIC E912326·E912348·GITS_271).
        // 상위 후보의 URL을 먼저 받아오면(3초 상한) 스트림 번호 기준
        // 중복 제거가 동작하고, 이름·150m 근접 병합이 나머지를 잡는다.
        await withTimeout(ensureUrlsFor(ranked.slice(0, GRID_URL_PREFETCH_COUNT)), 3000);
        const dedupedRanked = dedupeSceneCandidates(ranked, NEAREST_RESULT_LIMIT)
            .slice(0, NEAREST_RESULT_LIMIT);
        if (dedupedRanked.length === 0) {
            alert(`${routeName}에서 재생 가능한 CCTV를 찾지 못했습니다.`);
            return;
        }

        const summary = highwayTrafficState.index?.routes.get(routeName);
        const summaryText = summary ? formatHighwayTrafficText({
            scope: 'route', routeName, grade: summary.grade, speed: summary.avgSpeed, observedAt: summary.observed_at
        }) : '';

        applyHighwayCctvSelection(
            dedupedRanked,
            `🛣 <strong>${escapeHtml(routeName)}</strong> CCTV ${formatHighwayCctvCount(dedupedRanked.length)}${summaryText ? ` · ${escapeHtml(summaryText)}` : ''}`,
            { routeName }
        );
    } finally {
        if (buttonEl) {
            buttonEl.disabled = false;
            if (origHtml) buttonEl.innerHTML = origHtml;
            else buttonEl.textContent = '4분할 영상';
        }
    }
}

// --- 지도보기: 노선 루트 + 지점 마커 ---------------------------------------
// 4분할 화면에서 노선을 고르면 기존처럼 4개 영상을 채우고, 지도보기에서
// 고르면 모달을 닫고 지도 위에 노선 폴리라인·소통 색상 마커·지점 칩을
// 펼친다. 지점(마커/칩)을 누르면 그 CCTV 영상이 바로 열린다.
const HIGHWAY_ROUTE_MARKER_COLORS = {
    1: { fill: '#22c55e', ring: 'rgba(34,197,94,0.35)' },
    2: { fill: '#f59e0b', ring: 'rgba(245,158,11,0.35)' },
    3: { fill: '#ef4444', ring: 'rgba(239,68,68,0.35)' }
};
const highwayRouteMarkerImageCache = new Map();

function createHighwayRouteMarkerImage(grade) {
    if (!window.kakao || !kakao.maps) return null;
    const key = String(grade || 0);
    if (highwayRouteMarkerImageCache.has(key)) return highwayRouteMarkerImageCache.get(key);
    const meta = HIGHWAY_ROUTE_MARKER_COLORS[grade] || { fill: '#38bdf8', ring: 'rgba(56,189,248,0.35)' };
    const svg = `
        <svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="0 0 26 26">
            <circle cx="13" cy="13" r="12" fill="${meta.ring}"/>
            <circle cx="13" cy="13" r="7.5" fill="${meta.fill}" stroke="rgba(255,255,255,0.95)" stroke-width="2"/>
        </svg>`;
    const image = new kakao.maps.MarkerImage(
        `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
        new kakao.maps.Size(26, 26),
        { offset: new kakao.maps.Point(13, 13) }
    );
    highwayRouteMarkerImageCache.set(key, image);
    return image;
}

function clearHighwayRouteSpeedOverlays() {
    (state.highwayRouteSpeedOverlays || []).forEach(overlay => {
        try { overlay.setMap(null); } catch (_) {}
    });
    state.highwayRouteSpeedOverlays = [];
}

function detachHighwayRouteMapListener() {
    if (state.highwayRouteMapListener && map && window.kakao?.maps?.event?.removeListener) {
        try {
            kakao.maps.event.removeListener(map, 'idle', state.highwayRouteMapListener);
            kakao.maps.event.removeListener(map, 'zoom_changed', state.highwayRouteMapListener);
        } catch (_) {}
    }
    state.highwayRouteMapListener = null;
}

function clearHighwayRouteView(options = {}) {
    const { restoreMarkers = true, silent = false } = options;
    clearTimeout(state.highwayRouteRefreshTimer);
    detachHighwayRouteMapListener();
    clearHighwayRouteSpeedOverlays();
    (state.highwayRouteOverlays || []).forEach(overlay => {
        try { overlay.setMap(null); } catch (_) {}
    });
    hideHighwayTip();
    state.highwayRouteOverlays = [];
    state.highwayRouteCameraMarkers = [];
    state.highwayRouteSpeedCandidates = [];
    state.highwayRouteCctvs = [];
    state.highwayRouteActive = false;
    state.highwayRouteName = null;
    $('#highway-route-map-card')?.remove();
    $('#highway-route-points')?.remove();
    document.body.classList.remove('highway-route-active');
    if (map && typeof map.setMaxLevel === 'function') map.setMaxLevel(MAP_MAX_OUT_LEVEL);
    if (restoreMarkers) {
        if (state.searchMarker && map) {
            try { state.searchMarker.setMap(map); } catch (_) {}
        }
        renderMapMarkers();
    }
    if (!silent && typeof syncUrlState === 'function') syncUrlState();
}

function getHighwayRoutePlayableCctvs(routeName) {
    const route = getHighwayRouteItem(routeName);
    if (!route) return [];
    return route.cctvs
        .filter(isPlayableHighwayCandidate)
        .filter(cctv => Number.isFinite(Number(cctv.lat)) && Number.isFinite(Number(cctv.lng)))
        .map(cctv => ({ ...cctv, lat: Number(cctv.lat), lng: Number(cctv.lng) }));
}

function isHighwayFacilityPoint(cctv) {
    const info = getHighwayCctvInfo(cctv);
    return Boolean(info && HIGHWAY_FACILITY_TOKEN_RE.test(info.point));
}

function clusterHighwayRoutePoints(cctvs) {
    // 같은 지점의 상·하행 카메라가 수십 미터 차이로 겹친다. 약 1km 격자로
    // 묶어 중심점 하나만 남기면 폴리라인이 지그재그로 꼬이지 않는다.
    const grid = new Map();
    cctvs.forEach(cctv => {
        const key = `${cctv.lat.toFixed(2)}:${cctv.lng.toFixed(2)}`;
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(cctv);
    });
    return Array.from(grid.values()).map(group => {
        const lat = group.reduce((sum, cctv) => sum + cctv.lat, 0) / group.length;
        const lng = group.reduce((sum, cctv) => sum + cctv.lng, 0) / group.length;
        const representative = group
            .map(cctv => ({ cctv, grade: getHighwayTrafficForCctv(cctv)?.grade || 0 }))
            .sort((a, b) => b.grade - a.grade)[0].cctv;
        return { lat, lng, cctv: representative, group };
    });
}

function orderHighwayRoutePoints(points) {
    if (points.length <= 2) return points;
    const latSpan = Math.max(...points.map(p => p.lat)) - Math.min(...points.map(p => p.lat));
    const lngSpan = (Math.max(...points.map(p => p.lng)) - Math.min(...points.map(p => p.lng)))
        * Math.cos((points[0].lat * Math.PI) / 180);
    const project = latSpan >= lngSpan ? p => p.lat : p => p.lng;
    // 노선 양 끝 중 하나에서 시작해 가장 가까운 지점을 잇는 탐욕 경로.
    const sortedByProjection = [...points].sort((a, b) => project(a) - project(b));
    const remaining = new Set(points);
    const ordered = [];
    let current = sortedByProjection[0];
    while (current && remaining.size) {
        ordered.push(current);
        remaining.delete(current);
        let next = null;
        let best = Infinity;
        remaining.forEach(candidate => {
            const d = getDistance(current.lat, current.lng, candidate.lat, candidate.lng);
            if (d < best) { best = d; next = candidate; }
        });
        current = next;
    }
    return ordered;
}

// 노선 폴리라인 방어: 원천 좌표가 다시 튀면 그 구간만 끊어 따로 그린다.
// (한 점이 수백 km 튀면 예전에는 인천~광주 같은 일직선이 그대로 그려졌다.)
const HIGHWAY_ROUTE_MAX_SEGMENT_KM = 35;

function highwayRouteDistanceKm(a, b) {
    const R = 6371;
    const dLat = (b.lat - a.lat) * Math.PI / 180;
    const dLng = (b.lng - a.lng) * Math.PI / 180;
    const h = Math.sin(dLat / 2) ** 2 +
        Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function splitHighwayRoutePath(points, maxKm = HIGHWAY_ROUTE_MAX_SEGMENT_KM) {
    const segments = [];
    let current = [];
    (points || []).forEach(point => {
        if (current.length) {
            const gap = highwayRouteDistanceKm(current[current.length - 1], point);
            if (gap > maxKm) {
                segments.push(current);
                current = [];
            }
        }
        current.push(point);
    });
    if (current.length) segments.push(current);
    return segments;
}

function buildHighwayRouteSummary(routeName, cctvs, routeSummary = null) {
    const summary = routeSummary || highwayTrafficState.index?.routes.get(routeName);
    const gradeMeta = HIGHWAY_GRADE_META[summary?.grade];
    const trafficText = gradeMeta
        ? `${summary.partial ? '일부 ' : ''}${gradeMeta.label}${Number.isFinite(summary.avgSpeed) ? ` · 평균 ${summary.avgSpeed}km/h` : ''}`
        : '소통 정보 없음';
    return { summary, gradeMeta, trafficText };
}

function getHighwayGradeStrokeColor(grade) {
    const tone = HIGHWAY_GRADE_META[grade]?.tone;
    if (tone === 'jam') return '#ef4444';
    if (tone === 'slow') return '#f59e0b';
    if (tone === 'free') return '#22c55e';
    return '#38bdf8';
}

function getHighwayRoutePolylineLatLngs(routeName) {
    const rawLines = highwayPolylines?.routes?.[routeName]?.lines;
    if (!Array.isArray(rawLines) || !rawLines.length) return [];
    const result = [];
    for (const line of rawLines) {
        if (!Array.isArray(line)) continue;
        const pts = [];
        for (const pair of line) {
            if (!Array.isArray(pair) || pair.length < 2) continue;
            const lat = pair[0] / 10000;
            const lng = pair[1] / 10000;
            if (Number.isFinite(lat) && Number.isFinite(lng)) pts.push({ lat, lng });
        }
        if (pts.length >= 2) result.push(pts);
    }
    return result;
}

// OSM 실측 선형의 각 변(edge)을 가장 가까운 구간 소통 CCTV에 매칭해
// 구간별 속도 색상(원활·서행·정체)으로 나눈 연속 폴리라인 목록을 만든다.
function buildColoredHighwayRouteSegments(polylineLines, routeCctvs, fallbackGrade = 0, maxMatchKm = 15) {
    const sectionPoints = (routeCctvs || [])
        .map(cctv => {
            const lat = Number(cctv?.lat);
            const lng = Number(cctv?.lng);
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
            const traffic = getHighwayTrafficForCctv(cctv);
            if (!traffic || traffic.scope !== 'section' || !Number.isFinite(traffic.grade)) return null;
            return { lat, lng, grade: traffic.grade, speed: traffic.speed };
        })
        .filter(Boolean);

    const segments = [];
    for (const line of polylineLines || []) {
        if (!Array.isArray(line) || line.length < 2) continue;
        if (!sectionPoints.length) {
            segments.push({
                grade: fallbackGrade || 0,
                color: getHighwayGradeStrokeColor(fallbackGrade),
                points: line
            });
            continue;
        }
        let current = null;
        for (let i = 0; i < line.length - 1; i++) {
            const a = line[i];
            const b = line[i + 1];
            const mid = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };
            let bestGrade = fallbackGrade || 0;
            let bestDist = maxMatchKm;
            for (const sp of sectionPoints) {
                const dist = highwayRouteDistanceKm(mid, sp);
                if (dist < bestDist) {
                    bestDist = dist;
                    bestGrade = sp.grade;
                }
            }
            if (current && current.grade === bestGrade) {
                current.points.push(b);
            } else {
                current = {
                    grade: bestGrade,
                    color: getHighwayGradeStrokeColor(bestGrade),
                    points: [a, b]
                };
                segments.push(current);
            }
        }
    }
    return segments;
}

// 노선의 구간별·노선별 현재 속도(km/h) 후보 목록을 우선순위(정체→서행→원활, 저속 우선)로 모은다.
function collectHighwaySpeedCandidates(routeName, points, polylineLines, summary) {
    const bySection = new Map();
    for (const point of points || []) {
        if (!Number.isFinite(point?.lat) || !Number.isFinite(point?.lng) || !point?.cctv) continue;
        const traffic = getHighwayTrafficForCctv(point.cctv);
        if (!traffic || traffic.scope !== 'section' || !Number.isFinite(traffic.speed)) continue;
        const sectionKey = traffic.sectionName || getHighwayCctvInfo(point.cctv)?.point || point.cctv.name;
        const info = getHighwayCctvInfo(point.cctv);
        const candidate = {
            lat: point.lat,
            lng: point.lng,
            grade: traffic.grade || 1,
            speed: Math.round(traffic.speed),
            label: info?.point || sectionKey || routeName,
            sectionName: traffic.sectionName || '',
            scope: 'section',
            cctv: point.cctv
        };
        const prev = bySection.get(sectionKey);
        if (!prev || candidate.grade > prev.grade || (candidate.grade === prev.grade && candidate.speed < prev.speed)) {
            bySection.set(sectionKey, candidate);
        }
    }

    const sorted = Array.from(bySection.values()).sort((a, b) => {
        if (b.grade !== a.grade) return b.grade - a.grade;
        return a.speed - b.speed;
    });

    if (!sorted.length && summary && Number.isFinite(summary.avgSpeed)) {
        let anchor = null;
        if (Array.isArray(polylineLines) && polylineLines.length) {
            const longest = [...polylineLines].sort((a, b) => b.length - a.length)[0];
            anchor = longest[Math.floor(longest.length / 2)];
        } else if (points && points.length) {
            anchor = points[Math.floor(points.length / 2)];
        }
        if (anchor && Number.isFinite(anchor.lat) && Number.isFinite(anchor.lng)) {
            sorted.push({
                lat: anchor.lat,
                lng: anchor.lng,
                grade: summary.grade || 1,
                speed: Math.round(summary.avgSpeed),
                label: routeName,
                sectionName: '',
                scope: 'route',
                cctv: points?.[Math.floor((points.length || 1) / 2)]?.cctv || null
            });
        }
    }
    return sorted;
}

function getHighwaySpeedLabelLimit(isMobile, zoomLevel) {
    const level = Number.isFinite(Number(zoomLevel)) ? Number(zoomLevel) : 11;
    if (isMobile) {
        if (level <= 7) return 10;
        if (level <= 9) return 7;
        return 5;
    }
    if (level <= 7) return 14;
    if (level <= 9) return 11;
    return 8;
}

function estimateHighwaySpeedPillBox(item, isMobile = false) {
    const rawLabel = String(item?.label || '');
    const shortLen = Math.min(rawLabel.length, 9);
    const speedDigits = String(Math.round(Number(item?.speed) || 0)).length;
    if (isMobile) {
        return {
            width: Math.max(76, Math.round(44 + shortLen * 9.5 + speedDigits * 6.5)),
            height: 26
        };
    }
    return {
        width: Math.max(92, Math.round(54 + shortLen * 11 + speedDigits * 7.5)),
        height: 30
    };
}

function rectsOverlap(a, b) {
    return !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
}

// 화면 픽셀 좌표 기준으로 겹침을 검사해, 겹치면 위·아래로 비켜 놓거나 낮은 우선순위 배지를 숨긴다.
function layoutHighwaySpeedLabels(candidates, projectFn, options = {}) {
    const {
        maxLabels = 8,
        isMobile = false,
        viewport = null,
        avoidRects = [],
        padX = 8,
        padY = 6
    } = options;
    const placed = [];
    const placedBoxes = [];
    const slots = [
        { yAnchor: 1.35, offsetMul: -1.35 },
        { yAnchor: -0.35, offsetMul: 0.35 },
        { yAnchor: 2.85, offsetMul: -2.85 }
    ];

    for (const candidate of candidates || []) {
        if (placed.length >= maxLabels) break;
        const pt = projectFn ? projectFn(candidate) : null;
        if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
        if (viewport && (pt.x < -16 || pt.x > viewport.width + 16 || pt.y < -12 || pt.y > viewport.height + 12)) {
            continue;
        }
        const { width, height } = estimateHighwaySpeedPillBox(candidate, isMobile);
        let chosen = null;
        for (const slot of slots) {
            const top = pt.y + Math.round(height * slot.offsetMul);
            const box = {
                left: pt.x - width / 2 - padX,
                right: pt.x + width / 2 + padX,
                top: top - padY,
                bottom: top + height + padY
            };
            if (viewport && (box.left < -4 || box.right > viewport.width + 4 || box.top < -4 || box.bottom > viewport.height + 4)) {
                continue;
            }
            const collidesPlaced = placedBoxes.some(existing => rectsOverlap(existing, box));
            if (collidesPlaced) continue;
            const collidesAvoid = avoidRects.some(rect => rectsOverlap(rect, box));
            if (collidesAvoid) continue;
            chosen = { slot, box };
            break;
        }
        if (chosen) {
            placed.push({ ...candidate, yAnchor: chosen.slot.yAnchor, screenX: pt.x, screenY: pt.y });
            placedBoxes.push(chosen.box);
        }
    }
    return placed;
}

function refreshHighwayRouteSpeedLabels() {
    clearHighwayRouteSpeedOverlays();
    if (!state.highwayRouteActive || !map || typeof kakao?.maps?.CustomOverlay !== 'function') return;
    const candidates = state.highwayRouteSpeedCandidates || [];
    if (!candidates.length) return;

    const isMobile = typeof window !== 'undefined' && window.innerWidth <= 640;
    const zoomLevel = typeof map.getLevel === 'function' ? map.getLevel() : 11;
    const maxLabels = getHighwaySpeedLabelLimit(isMobile, zoomLevel);
    const projection = typeof map.getProjection === 'function' ? map.getProjection() : null;
    const mapEl = $('#kakao-map');
    const mapRect = mapEl && typeof mapEl.getBoundingClientRect === 'function' ? mapEl.getBoundingClientRect() : null;
    const viewport = mapRect && mapRect.width > 0 && mapRect.height > 0
        ? { width: mapRect.width, height: mapRect.height }
        : null;

    const avoidRects = [];
    const cardEl = $('#highway-route-map-card');
    if (cardEl && mapRect && typeof cardEl.getBoundingClientRect === 'function') {
        const cr = cardEl.getBoundingClientRect();
        if (cr.width > 0 && cr.height > 0) {
            avoidRects.push({
                left: cr.left - mapRect.left - 4,
                right: cr.right - mapRect.left + 4,
                top: cr.top - mapRect.top - 4,
                bottom: cr.bottom - mapRect.top + 4
            });
        }
    }
    const pointsBar = $('#highway-route-points');
    if (pointsBar && mapRect && typeof pointsBar.getBoundingClientRect === 'function') {
        const pr = pointsBar.getBoundingClientRect();
        if (pr.width > 0 && pr.height > 0) {
            avoidRects.push({
                left: pr.left - mapRect.left - 4,
                right: pr.right - mapRect.left + 4,
                top: pr.top - mapRect.top - 4,
                bottom: pr.bottom - mapRect.top + 4
            });
        }
    }

    let placed = [];
    if (projection && typeof projection.containerPointFromCoords === 'function') {
        placed = layoutHighwaySpeedLabels(
            candidates,
            item => {
                try {
                    const p = projection.containerPointFromCoords(new kakao.maps.LatLng(item.lat, item.lng));
                    return p ? { x: Number(p.x), y: Number(p.y) } : null;
                } catch (_) {
                    return null;
                }
            },
            { maxLabels, isMobile, viewport, avoidRects }
        );
    } else {
        placed = candidates.slice(0, maxLabels).map(item => ({ ...item, yAnchor: 1.35 }));
    }

    placed.forEach(item => {
        const overlay = new kakao.maps.CustomOverlay({
            map,
            position: new kakao.maps.LatLng(item.lat, item.lng),
            content: buildHighwaySpeedLabelElement(item),
            yAnchor: item.yAnchor ?? 1.35,
            zIndex: 14
        });
        state.highwayRouteSpeedOverlays.push(overlay);
    });
}

// 지도 위에 겹치지 않게 올릴 구간별·노선별 현재 속도(km/h) 숫자 라벨을 고른다.
function selectHighwaySpeedLabels(routeName, points, polylineLines, summary, maxLabels = 8) {
    const allCoords = [];
    (polylineLines || []).forEach(line => line.forEach(p => allCoords.push(p)));
    (points || []).forEach(p => {
        if (Number.isFinite(p?.lat) && Number.isFinite(p?.lng)) allCoords.push(p);
    });
    let routeSpanKm = 40;
    if (allCoords.length >= 2) {
        let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
        for (const c of allCoords) {
            if (c.lat < minLat) minLat = c.lat;
            if (c.lat > maxLat) maxLat = c.lat;
            if (c.lng < minLng) minLng = c.lng;
            if (c.lng > maxLng) maxLng = c.lng;
        }
        routeSpanKm = Math.max(4, highwayRouteDistanceKm({ lat: minLat, lng: minLng }, { lat: maxLat, lng: maxLng }));
    }
    const minSpacingKm = Math.max(3.5, Math.min(28, routeSpanKm / (maxLabels + 1)));

    const bySection = new Map();
    for (const point of points || []) {
        if (!Number.isFinite(point?.lat) || !Number.isFinite(point?.lng) || !point?.cctv) continue;
        const traffic = getHighwayTrafficForCctv(point.cctv);
        if (!traffic || traffic.scope !== 'section' || !Number.isFinite(traffic.speed)) continue;
        const sectionKey = traffic.sectionName || getHighwayCctvInfo(point.cctv)?.point || point.cctv.name;
        const info = getHighwayCctvInfo(point.cctv);
        const candidate = {
            lat: point.lat,
            lng: point.lng,
            grade: traffic.grade || 1,
            speed: Math.round(traffic.speed),
            label: info?.point || sectionKey || routeName,
            sectionName: traffic.sectionName || '',
            scope: 'section',
            cctv: point.cctv
        };
        const prev = bySection.get(sectionKey);
        if (!prev || candidate.grade > prev.grade || (candidate.grade === prev.grade && candidate.speed < prev.speed)) {
            bySection.set(sectionKey, candidate);
        }
    }

    // 정체(3) → 서행(2) → 원활(1), 같은 등급이면 속도가 낮은 병목 구간을 우선 표시.
    const sorted = Array.from(bySection.values()).sort((a, b) => {
        if (b.grade !== a.grade) return b.grade - a.grade;
        return a.speed - b.speed;
    });

    const picked = [];
    for (const candidate of sorted) {
        if (picked.length >= maxLabels) break;
        const tooClose = picked.some(existing => highwayRouteDistanceKm(existing, candidate) < minSpacingKm);
        if (!tooClose) picked.push(candidate);
    }

    if (!picked.length && summary && Number.isFinite(summary.avgSpeed)) {
        let anchor = null;
        if (Array.isArray(polylineLines) && polylineLines.length) {
            const longest = [...polylineLines].sort((a, b) => b.length - a.length)[0];
            anchor = longest[Math.floor(longest.length / 2)];
        } else if (points && points.length) {
            anchor = points[Math.floor(points.length / 2)];
        }
        if (anchor && Number.isFinite(anchor.lat) && Number.isFinite(anchor.lng)) {
            picked.push({
                lat: anchor.lat,
                lng: anchor.lng,
                grade: summary.grade || 1,
                speed: Math.round(summary.avgSpeed),
                label: routeName,
                sectionName: '',
                scope: 'route',
                cctv: points?.[Math.floor((points.length || 1) / 2)]?.cctv || null
            });
        }
    }

    return picked;
}

function buildHighwaySpeedLabelElement(item) {
    const tone = HIGHWAY_GRADE_META[item.grade]?.tone || 'free';
    const gradeLabel = HIGHWAY_GRADE_META[item.grade]?.label || '';
    const el = document.createElement('button');
    el.type = 'button';
    el.className = `highway-map-speed-pill tone-${tone}${item.scope === 'route' ? ' is-route' : ''}`;
    const shortName = String(item.label || '').length > 9
        ? `${String(item.label).slice(0, 8)}…`
        : String(item.label || '');
    el.title = `${item.sectionName || item.label} · ${gradeLabel} ${item.speed}km/h`;
    el.innerHTML = `<span class="highway-map-speed-dot" aria-hidden="true"></span><span class="highway-map-speed-name">${escapeHtml(shortName)}</span><strong class="highway-map-speed-num">${item.speed}</strong><span class="highway-map-speed-unit">km/h</span>`;
    if (item.tip) {
        const position = () => new kakao.maps.LatLng(item.lat, item.lng);
        el.removeAttribute('title');
        el.setAttribute('aria-label', `${item.label} ${gradeLabel} ${item.speed}km/h, 상세 보기`);
        el.addEventListener('mouseenter', () => { if (highwayCanHover()) showHighwayTip(position(), item.tip); });
        el.addEventListener('mouseleave', () => hideHighwayTip({ onlyHover: true }));
        el.addEventListener('click', event => {
            event.stopPropagation();
            state.highwayTipShownAt = Date.now();
            showHighwayTip(position(), item.tip, { pinned: true });
        });
    } else if (item.cctv) {
        el.addEventListener('click', event => {
            event.stopPropagation();
            openVideoLayer(item.cctv);
        });
    }
    return el;
}

function renderHighwayRouteMapCard(routeName, cctvs, ranked, coloredSegments = [], routePoints = [], routeSummary = null) {
    $('#highway-route-map-card')?.remove();
    const { summary, gradeMeta, trafficText } = buildHighwayRouteSummary(routeName, cctvs, routeSummary);
    const observed = formatHighwayObservedTime(summary?.observed_at || highwayTrafficState.data?.observed_at);

    // F4: 가장 막히는 구간 찾기(정체→서행, 저속 우선)
    const worstSection = (coloredSegments || [])
        .filter(segment => segment.directions?.length && segment.grade >= 2)
        .sort((a, b) => b.grade - a.grade || (a.speed ?? 999) - (b.speed ?? 999))[0];
    const bottleneck = worstSection
        ? { point: getHighwayPathMidpoint(worstSection.points), traffic: worstSection }
        : (routePoints || [])
            .map(p => ({ point: p, traffic: p?.cctv ? getHighwayTrafficForCctv(p.cctv) : null }))
            .filter(item => item.traffic?.scope === 'section' && item.traffic.grade >= 2)
            .sort((a, b) => {
                if (b.traffic.grade !== a.traffic.grade) return b.traffic.grade - a.traffic.grade;
                return (a.traffic.speed ?? 999) - (b.traffic.speed ?? 999);
            })[0] || null;
    const jamBtnLabel = bottleneck
        ? (bottleneck.traffic.grade === 3 ? '정체 구간으로' : '서행 구간으로')
        : '';

    // F4: 노선 전체 한 줄 소통 띠
    const stripSegments = (coloredSegments || []).filter(s => Array.isArray(s.points) && s.points.length >= 2);
    const stripHtml = stripSegments.length
        ? `<div class="highway-route-strip" aria-label="노선 구간별 소통 요약">${stripSegments.map(seg => {
            const segTone = HIGHWAY_GRADE_META[seg.grade]?.tone || 'none';
            const weight = Math.max(0.5, getHighwayPathKm(seg.points)).toFixed(1);
            const label = seg.directions?.length ? `${seg.name} · ${HIGHWAY_GRADE_META[seg.grade].label}${Number.isFinite(seg.speed) ? ` ${Math.round(seg.speed)}km/h` : ''}` : `${seg.name || routeName} · 속도 정보 없음`;
            return `<span class="highway-route-strip-seg tone-${segTone}" style="flex:${weight} 1 0" title="${escapeHtml(label)}"></span>`;
        }).join('')}</div>`
        : '';

    // F17: 목록·상세·지도 3화면 CCTV 숫자 기준 통일(전체·재생 가능)
    const routeItem = getHighwayRouteItem(routeName);
    const totalCctvCount = routeItem?.cctvs?.length || cctvs.length;
    const playableCctvCount = getHighwayRoutePlayableCctvs(routeName).length;

    // F19: 지도에서 다른 노선으로 바로 전환(이전·선택·다음)
    const catalogRoutes = getHighwayRouteCatalog()
        .slice()
        .sort((a, b) => b.cctvs.length - a.cctvs.length || a.routeName.localeCompare(b.routeName, 'ko'));
    const currentIdx = catalogRoutes.findIndex(r => r.routeName === routeName);
    const prevRoute = currentIdx > 0 ? catalogRoutes[currentIdx - 1].routeName : (catalogRoutes.length > 1 ? catalogRoutes[catalogRoutes.length - 1].routeName : null);
    const nextRoute = currentIdx >= 0 && currentIdx < catalogRoutes.length - 1 ? catalogRoutes[currentIdx + 1].routeName : (catalogRoutes.length > 1 ? catalogRoutes[0].routeName : null);
    const switcherHtml = catalogRoutes.length > 1
        ? `<div class="highway-route-map-switcher" aria-label="다른 노선으로 이동">
            <button type="button" class="highway-route-switch-btn" data-switch-route="${escapeHtml(prevRoute || '')}" aria-label="이전 노선" title="이전 노선: ${escapeHtml(prevRoute || '')}">‹</button>
            <select class="highway-route-map-select" aria-label="고속도로 노선 선택">
                ${catalogRoutes.map(r => `<option value="${escapeHtml(r.routeName)}"${r.routeName === routeName ? ' selected' : ''}>${escapeHtml(r.routeName)}</option>`).join('')}
            </select>
            <button type="button" class="highway-route-switch-btn" data-switch-route="${escapeHtml(nextRoute || '')}" aria-label="다음 노선" title="다음 노선: ${escapeHtml(nextRoute || '')}">›</button>
        </div>`
        : '';

    const card = document.createElement('div');
    card.id = 'highway-route-map-card';
    card.className = `highway-route-map-card tone-${gradeMeta?.tone || 'none'}`;
    card.innerHTML = `
        <div class="highway-route-map-card-nav">
            <button type="button" class="highway-route-map-card-back" aria-label="고속도로 노선 목록으로 돌아가기">
                <span aria-hidden="true">←</span> 노선 목록
            </button>
            <button type="button" class="highway-route-map-card-close" aria-label="노선 표시 닫기" title="노선 표시 닫기">×</button>
        </div>
        <div class="highway-route-map-card-head">
            <div>
                <span class="highway-route-map-card-kicker">고속도로 노선</span>
                <strong>${escapeHtml(routeName)}</strong>
            </div>
        </div>
        ${switcherHtml}
        <div class="highway-route-map-card-meta">
            <div class="highway-route-map-card-traffic-row">
                <span class="highway-route-map-card-traffic tone-${gradeMeta?.tone || 'none'}">${escapeHtml(trafficText)}</span>
                ${summary && observed ? `<span class="highway-route-map-card-time">${escapeHtml(observed)} 기준</span>` : ''}
            </div>
            ${stripHtml}
            <div class="highway-route-map-legend" aria-label="소통 속도 범례">
                <span class="legend-item tone-free"><i></i>원활</span>
                <span class="legend-item tone-slow"><i></i>서행</span>
                <span class="legend-item tone-jam"><i></i>정체</span>
                <span class="legend-item tone-none"><i></i>정보 없음</span>
            </div>
            <span>CCTV ${totalCctvCount}대 (재생 ${playableCctvCount}대) · 선이나 지점에 올리거나 누르면 구간 속도</span>
        </div>
        <div class="highway-route-map-card-actions">
            ${bottleneck ? `<button type="button" class="highway-route-map-card-jam">${jamBtnLabel}</button>` : ''}
            <button type="button" class="highway-route-map-card-split">4분할로 보기</button>
            <button type="button" class="highway-route-map-card-detail">노선 상세</button>
        </div>
    `;
    $('#map-view')?.appendChild(card);
    card.querySelector('.highway-route-map-card-back')?.addEventListener('click', () => {
        clearHighwayRouteView({ restoreMarkers: false, silent: true });
        switchMode('highway');
    });
    card.querySelector('.highway-route-map-card-close')?.addEventListener('click', () => clearHighwayRouteView());
    card.querySelector('.highway-route-map-card-jam')?.addEventListener('click', () => {
        if (!bottleneck || !map) return;
        const pos = new kakao.maps.LatLng(bottleneck.point.lat, bottleneck.point.lng);
        if (typeof map.setLevel === 'function') map.setLevel(7);
        if (typeof map.panTo === 'function') map.panTo(pos);
        setTimeout(() => { if (state.highwayRouteActive) refreshHighwayRouteSpeedLabels(); }, 180);
    });
    card.querySelector('.highway-route-map-card-split')?.addEventListener('click', () => {
        const banner = `🛣 <strong>${escapeHtml(routeName)}</strong> CCTV ${formatHighwayCctvCount(ranked.length)}${summary ? ` · ${escapeHtml(trafficText)}` : ''}`;
        clearHighwayRouteView({ restoreMarkers: false, silent: true });
        applyHighwayCctvSelection(ranked, banner, { routeName });
    });
    card.querySelector('.highway-route-map-card-detail')?.addEventListener('click', () => {
        openHighwayRouteDetail(routeName);
    });
    card.querySelectorAll('[data-switch-route]').forEach(btn => {
        btn.addEventListener('click', () => {
            const target = btn.dataset.switchRoute;
            if (target && target !== routeName) showHighwayRouteOnMap(target, { pushHistory: false });
        });
    });
    card.querySelector('.highway-route-map-select')?.addEventListener('change', (e) => {
        const target = e.target.value;
        if (target && target !== routeName) showHighwayRouteOnMap(target, { pushHistory: false });
    });
}

function renderHighwayRoutePointChips(routeName, points) {
    $('#highway-route-points')?.remove();
    if (!points.length) return;
    const bar = document.createElement('div');
    bar.id = 'highway-route-points';
    bar.className = 'highway-route-points';
    bar.innerHTML = `
        <span class="highway-route-points-label">${escapeHtml(routeName)} 지점</span>
        <div class="highway-route-points-rail">
            ${points.map((point, index) => {
                const info = getHighwayCctvInfo(point.cctv);
                const traffic = getHighwayTrafficForCctv(point.cctv);
                const tone = HIGHWAY_GRADE_META[traffic?.grade]?.tone || 'free';
                const speedChip = traffic?.scope === 'section' && Number.isFinite(traffic.speed)
                    ? ` <b class="highway-route-point-speed">${Math.round(traffic.speed)}km/h</b>`
                    : '';
                return `<button type="button" class="highway-route-point-chip tone-${tone}" data-point-index="${index}">${escapeHtml(info?.point || point.cctv.name || '지점')}${speedChip}</button>`;
            }).join('')}
        </div>
    `;
    $('#map-view')?.appendChild(bar);
    bar.querySelectorAll('[data-point-index]').forEach(button => {
        button.addEventListener('click', () => {
            const point = points[Number(button.dataset.pointIndex)];
            if (!point) return;
            if (map) {
                map.panTo(new kakao.maps.LatLng(point.lat, point.lng));
            }
            openVideoLayer(point.cctv);
        });
    });
}

// --- 노선 지도: 구간별 속도 선 + 상세 툴팁 -----------------------------------
// 구간 모양은 scripts/build_highway_sections.py가 만든 data/highway_sections.json,
// 속도는 /highway-traffic 실시간 값을 conzoneId로 붙인다.
const HIGHWAY_SECTIONS_URL = 'data/highway_sections.json';
const HIGHWAY_NO_DATA_COLOR = '#94a3b8';
let highwaySections = null;
let highwaySectionsRequest = null;

function loadHighwaySections() {
    if (highwaySections) return Promise.resolve(highwaySections);
    if (highwaySectionsRequest) return highwaySectionsRequest;
    highwaySectionsRequest = fetch(HIGHWAY_SECTIONS_URL, { cache: 'no-cache' })
        .then(response => (response.ok ? response.json() : null))
        .then(data => {
            highwaySections = data?.routes && Array.isArray(data.sections) ? data : null;
            return highwaySections;
        })
        .catch(() => null)
        .finally(() => { highwaySectionsRequest = null; });
    return highwaySectionsRequest;
}

function decodeHighwaySectionPath(path, scale) {
    return (path || []).map(([lat, lng]) => ({ lat: lat / scale, lng: lng / scale }));
}

/** 노선의 구간 목록: [{name, points, grade, speed, directions:[{from,to,grade,speed}], observedAt}] */
function getHighwaySectionModels(routeName, geometry = highwaySections, traffic = highwayTrafficState.data) {
    const route = geometry?.routes?.[routeName];
    if (!route) return [];
    const live = new Map((traffic?.sections || []).map(section => [section.conzoneId, section]));
    return route.sections.map(index => {
        const shape = geometry.sections[index];
        const directions = shape.ids
            .map(id => live.get(id))
            .filter(section => section && section.grade)
            .map(section => {
                // 이름이 곧 진행 방향이다: 반대 방향 구간은 "B-A"로 뒤집혀 온다.
                const [from = '', to = ''] = String(section.conzoneName || '').split('-').map(part => part.trim());
                return { from, to, grade: section.grade, speed: Number.isFinite(section.speed) ? section.speed : null };
            });
        const worst = [...directions].sort((a, b) => b.grade - a.grade || (a.speed ?? 999) - (b.speed ?? 999))[0];
        return {
            name: shape.name,
            points: decodeHighwaySectionPath(shape.path, geometry.scale),
            directions,
            grade: worst?.grade || 0,
            speed: worst?.speed ?? null,
            observedAt: traffic?.observed_at || ''
        };
    }).filter(model => model.points.length >= 2);
}

function getHighwayRouteRestLines(routeName, geometry = highwaySections) {
    return (geometry?.routes?.[routeName]?.rest || []).map(path => decodeHighwaySectionPath(path, geometry.scale));
}

function getHighwayPathKm(points) {
    let total = 0;
    for (let i = 1; i < points.length; i += 1) total += highwayRouteDistanceKm(points[i - 1], points[i]);
    return total;
}

function getHighwayPathMidpoint(points) {
    let left = getHighwayPathKm(points) / 2;
    for (let i = 1; i < points.length; i += 1) {
        const step = highwayRouteDistanceKm(points[i - 1], points[i]);
        if (step >= left && step > 0) {
            const t = left / step;
            return {
                lat: points[i - 1].lat + (points[i].lat - points[i - 1].lat) * t,
                lng: points[i - 1].lng + (points[i].lng - points[i - 1].lng) * t
            };
        }
        left -= step;
    }
    return points[0];
}

function getHighwayPointToPathKm(point, points) {
    const kx = 111.32 * Math.cos(point.lat * Math.PI / 180);
    let best = Infinity;
    for (let i = 1; i < points.length; i += 1) {
        const ax = (points[i - 1].lng - point.lng) * kx, ay = (points[i - 1].lat - point.lat) * 110.95;
        const dx = (points[i].lng - point.lng) * kx - ax, dy = (points[i].lat - point.lat) * 110.95 - ay;
        const length = dx * dx + dy * dy;
        const t = length ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length)) : 0;
        best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
    return best;
}

function findNearestHighwaySection(point, models, maxKm = 1.5) {
    let best = null;
    let bestKm = maxKm;
    (models || []).forEach(model => {
        const distance = getHighwayPointToPathKm(point, model.points);
        if (distance < bestKm) { bestKm = distance; best = model; }
    });
    return best;
}

/** 지도에 그린 구간 그대로 노선 요약을 낸다(거리 가중 평균 속도). */
function summarizeHighwaySectionModels(models) {
    const known = (models || []).filter(model => model.grade);
    if (!known.length) return null;
    let km = 0;
    let weighted = 0;
    known.forEach(model => {
        const speeds = model.directions.map(item => item.speed).filter(Number.isFinite);
        if (!speeds.length) return;
        const length = Math.max(0.1, getHighwayPathKm(model.points));
        km += length;
        weighted += length * speeds.reduce((sum, speed) => sum + speed, 0) / speeds.length;
    });
    const grade = Math.max(...known.map(model => model.grade));
    const lengthOf = list => list.reduce((sum, model) => sum + getHighwayPathKm(model.points), 0);
    return {
        grade,
        // 막히는 구간이 노선의 절반이 안 되면 "일부 정체"라고 적는다.
        partial: grade >= 2 && lengthOf(known.filter(model => model.grade === grade)) < lengthOf(known) / 2,
        avgSpeed: km ? Math.round(weighted / km) : undefined,
        observed_at: known[0].observedAt
    };
}

function buildHighwayTipHtml({ title, model, cameras = [], pinned = false }) {
    const rows = (model?.directions || []).map(item => {
        const meta = HIGHWAY_GRADE_META[item.grade];
        return `<div class="highway-tip-row tone-${meta?.tone || 'none'}">
            <span class="highway-tip-way">${escapeHtml(item.from)} → ${escapeHtml(item.to)}</span>
            <strong>${Number.isFinite(item.speed) ? `${Math.round(item.speed)}km/h` : '–'}</strong>
            <em>${escapeHtml(meta?.label || '정보 없음')}</em>
        </div>`;
    }).join('');
    const km = model ? getHighwayPathKm(model.points) : 0;
    const observed = model?.directions?.length ? formatHighwayObservedTime(model.observedAt) : '';
    const meta = [km ? `${km.toFixed(1)}km 구간` : '', observed ? `${observed} 기준` : ''].filter(Boolean).join(' · ');
    return `
        <div class="highway-tip-head">
            <strong>${escapeHtml(title)}</strong>
            ${pinned ? '<button type="button" class="highway-tip-close" aria-label="상세 정보 닫기">×</button>' : ''}
        </div>
        ${rows || '<p class="highway-tip-empty">이 구간은 도로공사 속도 정보가 없습니다.</p>'}
        ${meta ? `<p class="highway-tip-meta">${escapeHtml(meta)}</p>` : ''}
        ${pinned && cameras.length ? `<div class="highway-tip-cams">${cameras.map((cctv, index) => `<button type="button" data-tip-cam="${index}">▶ ${escapeHtml(getHighwayCctvInfo(cctv)?.point || cctv.name || '영상')}</button>`).join('')}</div>` : ''}
        ${!pinned && cameras.length ? '<p class="highway-tip-hint">누르면 영상을 볼 수 있습니다</p>' : ''}`;
}

function hideHighwayTip(options = {}) {
    const tip = $('#highway-route-tip');
    if (!tip || (options.onlyHover && tip.classList.contains('is-pinned'))) return;
    tip.remove();
}

function showHighwayTip(latLng, content, options = {}) {
    const { pinned = false } = options;
    const existing = $('#highway-route-tip');
    if (!pinned && existing?.classList.contains('is-pinned')) return;
    const view = $('#map-view');
    const point = map?.getProjection?.().containerPointFromCoords(latLng);
    if (!view || !point) return;
    const tip = existing || document.createElement('div');
    tip.id = 'highway-route-tip';
    tip.className = `highway-route-tip${pinned ? ' is-pinned' : ''}`;
    tip.setAttribute('role', pinned ? 'dialog' : 'tooltip');
    if (pinned) tip.setAttribute('aria-label', `${content.title} 상세 정보`);
    // 마우스를 따라 움직일 때는 내용이 같으면 위치만 바꾼다.
    if (tip._content !== content.model || tip._title !== content.title || tip._pinned !== pinned) {
        tip.innerHTML = buildHighwayTipHtml({ ...content, pinned });
        tip._content = content.model;
        tip._title = content.title;
        tip._pinned = pinned;
        tip.querySelector('.highway-tip-close')?.addEventListener('click', () => hideHighwayTip());
        tip.querySelectorAll('[data-tip-cam]').forEach(button => button.addEventListener('click', () => {
            openVideoLayer(content.cameras[Number(button.dataset.tipCam)]);
        }));
    }
    if (!existing) view.appendChild(tip);
    const width = view.clientWidth;
    const bottomLimit = view.clientHeight - (parseFloat(getComputedStyle(document.body).getPropertyValue('--bottom-bar-space')) || 148);
    const left = Math.max(8, Math.min(width - tip.offsetWidth - 8, point.x - tip.offsetWidth / 2));
    let top = point.y - tip.offsetHeight - 16;
    if (top < 8) top = Math.min(point.y + 18, Math.max(8, bottomLimit - tip.offsetHeight));
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
}

const highwayCanHover = () => Boolean(window.matchMedia?.('(hover: hover) and (pointer: fine)').matches);

// 지도를 옮기거나 빈 곳을 누르면 상세를 닫는다. 지도에 한 번만 건다.
function bindHighwayTipDismiss() {
    if (state.highwayTipBound || !map || !window.kakao?.maps?.event?.addListener) return;
    state.highwayTipBound = true;
    ['dragstart', 'zoom_start'].forEach(name => kakao.maps.event.addListener(map, name, () => hideHighwayTip()));
    kakao.maps.event.addListener(map, 'click', () => {
        // 구간·마커를 누른 클릭이 지도까지 전달된 경우는 닫지 않는다.
        if (Date.now() - (state.highwayTipShownAt || 0) > 250) hideHighwayTip();
    });
}

function getHighwaySectionTip(model, cctvs) {
    const cameras = (cctvs || [])
        .map(cctv => ({ cctv, km: getHighwayPointToPathKm(cctv, model.points) }))
        .filter(item => item.km <= 1)
        .sort((a, b) => a.km - b.km);
    const seen = new Set();
    return {
        title: model.name,
        model,
        cameras: cameras.map(item => item.cctv).filter(cctv => {
            const name = getHighwayCctvInfo(cctv)?.point || cctv.name;
            if (seen.has(name)) return false;
            seen.add(name);
            return true;
        }).slice(0, 4)
    };
}

/** 구간 선(테두리·색·넓은 터치 영역)을 그리고 롤오버·터치에 상세를 띄운다. */
function drawHighwaySectionLines(models, restLines, cctvs) {
    const overlays = [];
    const toPath = points => points.map(point => new kakao.maps.LatLng(point.lat, point.lng));
    const line = (points, strokeWeight, strokeColor, strokeOpacity, zIndex, strokeStyle = 'solid') => {
        const polyline = new kakao.maps.Polyline({ map, path: toPath(points), strokeWeight, strokeColor, strokeOpacity, strokeStyle, zIndex });
        overlays.push(polyline);
        return polyline;
    };
    restLines.forEach(points => line(points, 5, HIGHWAY_NO_DATA_COLOR, 0.75, 1, 'shortdash'));
    models.forEach(model => line(model.points, 11, '#020617', 0.55, 2));
    models.forEach(model => {
        const color = model.grade ? getHighwayGradeStrokeColor(model.grade) : HIGHWAY_NO_DATA_COLOR;
        const colored = line(model.points, 7, color, 0.96, 3 + model.grade);
        const hit = line(model.points, 28, '#ffffff', 0.01, 8);
        const tip = getHighwaySectionTip(model, cctvs);
        const emphasize = on => colored.setOptions({ strokeWeight: on ? 12 : 7 });
        const hover = event => {
            if (highwayCanHover()) showHighwayTip(event.latLng, tip);
        };
        kakao.maps.event.addListener(hit, 'mouseover', event => { emphasize(true); hover(event); });
        kakao.maps.event.addListener(hit, 'mousemove', hover);
        kakao.maps.event.addListener(hit, 'mouseout', () => { emphasize(false); hideHighwayTip({ onlyHover: true }); });
        kakao.maps.event.addListener(hit, 'click', event => {
            state.highwayTipShownAt = Date.now();
            showHighwayTip(event.latLng, tip, { pinned: true });
        });
    });
    return overlays;
}

/** 노선 카메라 원. 겹치는 것은 숨기고 확대하면 더 나타난다. */
function createHighwayCameraMarkers(points, models, routeName) {
    return points.map(point => {
        const model = findNearestHighwaySection(point, models);
        const position = new kakao.maps.LatLng(point.lat, point.lng);
        const marker = new kakao.maps.Marker({
            position,
            image: createHighwayRouteMarkerImage(model?.grade || getHighwayTrafficForCctv(point.cctv)?.grade) || undefined,
            zIndex: 12
        });
        const tip = {
            title: getHighwayCctvInfo(point.cctv)?.point || point.cctv.name || routeName,
            model,
            cameras: point.group?.length ? [point.cctv, ...point.group.filter(cctv => cctv !== point.cctv)].slice(0, 4) : [point.cctv]
        };
        kakao.maps.event.addListener(marker, 'mouseover', () => { if (highwayCanHover()) showHighwayTip(position, tip); });
        kakao.maps.event.addListener(marker, 'mouseout', () => hideHighwayTip({ onlyHover: true }));
        kakao.maps.event.addListener(marker, 'click', () => {
            if (highwayCanHover()) { hideHighwayTip(); openVideoLayer(point.cctv); return; }
            state.highwayTipShownAt = Date.now();
            showHighwayTip(position, tip, { pinned: true });
        });
        return { marker, point, facility: isHighwayFacilityPoint(point.cctv), grade: model?.grade || 0 };
    });
}

function refreshHighwayCameraMarkers() {
    const projection = map?.getProjection?.();
    if (!state.highwayRouteActive || !projection) return;
    const placed = [];
    [...(state.highwayRouteCameraMarkers || [])]
        .sort((a, b) => Number(b.grade >= 2) - Number(a.grade >= 2) || Number(b.facility) - Number(a.facility))
        .forEach(item => {
            const p = projection.containerPointFromCoords(new kakao.maps.LatLng(item.point.lat, item.point.lng));
            const free = placed.every(other => Math.hypot(other.x - p.x, other.y - p.y) >= 34);
            if (free) placed.push(p);
            if (free !== Boolean(item.marker.getMap())) item.marker.setMap(free ? map : null);
        });
}

// 노선을 보고 있는 동안 속도를 새로 받아, 값이 바뀌면 보던 위치 그대로 다시 그린다.
function scheduleHighwayRouteRefresh(routeName) {
    clearTimeout(state.highwayRouteRefreshTimer);
    const isCurrent = () => state.highwayRouteActive && state.highwayRouteName === routeName;
    state.highwayRouteRefreshTimer = setTimeout(async () => {
        if (!isCurrent()) return;
        const before = state.highwayRouteObservedAt;
        const data = document.hidden ? null : await loadHighwayTraffic({ force: true });
        if (!isCurrent()) return;
        const reading = document.querySelector('.highway-route-tip.is-pinned');
        if (data && data.observed_at !== before && !reading) {
            showHighwayRouteOnMap(routeName, { pushHistory: false, keepView: true });
        } else {
            scheduleHighwayRouteRefresh(routeName);
        }
    }, highwayTrafficState.data ? HIGHWAY_TRAFFIC_REFRESH_MS : HIGHWAY_ROUTE_RETRY_MS);
}

async function showHighwayRouteOnMap(routeName, options = {}) {
    const { pushHistory = true, keepView = false } = options;
    if (state.mode !== 'map') {
        if (pushHistory && typeof pushModeHistory === 'function') pushModeHistory('map');
        switchMode('map');
    }
    if (!window.kakao?.maps?.Map && typeof waitForKakaoSdk === 'function') {
        await waitForKakaoSdk();
    }
    if (!state.mapInitialized && window.kakao?.maps?.Map) initMap();
    if (!map) {
        alert('지도를 불러오지 못했습니다. 잠시 후 다시 시도해주세요.');
        return;
    }
    const view = keepView
        ? { center: map.getCenter(), level: map.getLevel(), chips: $('#highway-route-points')?.scrollLeft || 0 }
        : null;
    clearHighwayRouteView({ restoreMarkers: false, silent: true });

    // 속도가 늦으면 4초까지만 기다리고 선부터 보여 준다. 속도는 도착하는 대로 다시 칠한다.
    const traffic = loadHighwayTraffic();
    await Promise.allSettled([
        Promise.race([traffic, new Promise(resolve => setTimeout(resolve, 4000))]),
        loadHighwayPolylines(), loadHighwaySections()
    ]);
    const drawnTraffic = highwayTrafficState.data;

    const osmLines = getHighwayRoutePolylineLatLngs(routeName);
    // 원천 좌표가 틀려 노선에서 멀리 떨어진 카메라는 지도에 찍지 않는다(목록·4분할에는 남는다).
    const cctvs = getHighwayRoutePlayableCctvs(routeName)
        .filter(cctv => !osmLines.length || osmLines.some(line => getHighwayPointToPathKm(cctv, line) <= 5));
    if (!cctvs.length && !osmLines.length) {
        alert(`${routeName}에서 지도에 표시할 노선 정보를 찾지 못했습니다.`);
        return;
    }

    const points = cctvs.length ? orderHighwayRoutePoints(clusterHighwayRoutePoints(cctvs)) : [];
    const sectionModels = getHighwaySectionModels(routeName);
    const summary = summarizeHighwaySectionModels(sectionModels) || highwayTrafficState.index?.routes.get(routeName);
    const fallbackGrade = summary?.grade || 0;
    const restLines = sectionModels.length ? getHighwayRouteRestLines(routeName) : [];
    const baseLines = sectionModels.length
        ? sectionModels.map(model => model.points).concat(restLines)
        : osmLines.length
            ? osmLines
            : splitHighwayRoutePath(points).filter(segment => segment.length > 1);

    // 1) 구간마다 실시간 속도 색으로 선을 긋는다. 구간 모양이 없는 노선은 예전 방식(선형 + 가까운 CCTV 구간)으로 그린다.
    let coloredSegments;
    let routePolylineOverlays;
    if (sectionModels.length) {
        coloredSegments = sectionModels;
        routePolylineOverlays = drawHighwaySectionLines(sectionModels, restLines, cctvs);
    } else {
        coloredSegments = buildColoredHighwayRouteSegments(baseLines, cctvs, fallbackGrade)
            .filter(segment => segment.points.length >= 2)
            .map(segment => ({ ...segment, name: routeName, directions: [], observedAt: '' }));
        routePolylineOverlays = drawHighwaySectionLines(coloredSegments, [], cctvs);
    }

    state.highwayRouteActive = true;
    state.highwayRouteName = routeName;
    state.highwayRouteOverlays = routePolylineOverlays;
    // 노선 보기에서는 스와이프·이전/다음이 '근처 카메라'가 아니라 이 노선의 지점 순서를 따른다.
    state.highwayRouteCctvs = points.map(point => point.cctv).filter(Boolean);
    document.body.classList.add('highway-route-active');
    // 경부선처럼 긴 노선은 기본 최대 축소(10)에서 화면에 다 들어오지 않는다.
    // 모바일에서도 전 구간이 보이도록 노선 보기 중에만 14까지 허용한다.
    if (typeof map.setMaxLevel === 'function') map.setMaxLevel(14);

    // 기존 근처 카메라 마커 및 검색 위치 핀(F3)은 노선 보기 동안 숨긴다.
    hideNearbyMapMarkers();
    if (state.searchMarker) {
        try { state.searchMarker.setMap(null); } catch (_) {}
    }

    const facilityPoints = points.filter(point => isHighwayFacilityPoint(point.cctv));
    const facilitySource = facilityPoints.length >= 6 ? facilityPoints : points;
    const seenPointNames = new Set();
    const markerPoints = facilitySource.filter(point => {
        const name = getHighwayCctvInfo(point.cctv)?.point || point.cctv.name || '';
        if (seenPointNames.has(name)) return false;
        seenPointNames.add(name);
        return true;
    }).slice(0, 70);
    state.highwayRouteCameraMarkers = createHighwayCameraMarkers(points, sectionModels, routeName);
    state.highwayRouteOverlays.push(...state.highwayRouteCameraMarkers.map(item => item.marker));

    // 2) 전체 노선 선형 + CCTV 좌표가 모두 들어오도록 지도 범위를 먼저 맞춘다.
    const bounds = new kakao.maps.LatLngBounds();
    let boundCount = 0;
    baseLines.forEach(line => line.forEach(p => {
        bounds.extend(new kakao.maps.LatLng(p.lat, p.lng));
        boundCount += 1;
    }));
    points.forEach(p => {
        bounds.extend(new kakao.maps.LatLng(p.lat, p.lng));
        boundCount += 1;
    });
    if (view) {
        map.setLevel(view.level);
        map.setCenter(view.center);
    } else if (boundCount > 1) {
        // 안내 카드·하단 바에 노선이 가려지지 않게 그만큼 비워 둔다(위, 오른쪽, 아래, 왼쪽).
        if (window.innerWidth <= 640) map.setBounds(bounds, 340, 24, 210, 24);
        else map.setBounds(bounds, 60, 90, 220, 370);
    } else if (points.length === 1) {
        map.panTo(new kakao.maps.LatLng(points[0].lat, points[0].lng));
    }

    const ranked = cctvs
        .map(cctv => {
            const distance = getDistance(map.getCenter().getLat(), map.getCenter().getLng(), cctv.lat, cctv.lng);
            return { ...cctv, distance, _health: getCameraHealthMeta(cctv) };
        })
        .sort((a, b) => {
            const gradeA = getHighwayTrafficForCctv(a)?.scope === 'section' ? getHighwayTrafficForCctv(a).grade : 0;
            const gradeB = getHighwayTrafficForCctv(b)?.scope === 'section' ? getHighwayTrafficForCctv(b).grade : 0;
            if (gradeA !== gradeB) return gradeB - gradeA;
            return a.distance - b.distance;
        })
        .slice(0, NEAREST_RESULT_LIMIT);

    renderHighwayRouteMapCard(routeName, cctvs, ranked, coloredSegments, points, summary);
    renderHighwayRoutePointChips(routeName, markerPoints);
    if (view && $('#highway-route-points')) $('#highway-route-points').scrollLeft = view.chips;

    // 3) 구간별·노선별 현재 속도(km/h) 숫자 배지를 화면 픽셀 충돌 검사로 겹치지 않게 올린다.
    state.highwayRouteSpeedCandidates = sectionModels.some(model => Number.isFinite(model.speed))
        ? sectionModels.filter(model => Number.isFinite(model.speed))
            .map(model => ({
                ...getHighwayPathMidpoint(model.points),
                grade: model.grade,
                speed: Math.round(model.speed),
                label: model.name,
                sectionName: model.name,
                scope: 'section',
                tip: getHighwaySectionTip(model, cctvs)
            }))
            .sort((a, b) => b.grade - a.grade || a.speed - b.speed)
        : collectHighwaySpeedCandidates(routeName, points, baseLines, summary);
    const refreshRouteOverlays = () => {
        refreshHighwayCameraMarkers();
        refreshHighwayRouteSpeedLabels();
    };
    refreshRouteOverlays();
    setTimeout(() => {
        if (state.highwayRouteActive && state.highwayRouteName === routeName) refreshRouteOverlays();
    }, 120);
    if (window.kakao?.maps?.event?.addListener) {
        const onMapChange = debounce(() => {
            if (state.highwayRouteActive) refreshRouteOverlays();
        }, 90);
        state.highwayRouteMapListener = onMapChange;
        kakao.maps.event.addListener(map, 'idle', onMapChange);
        kakao.maps.event.addListener(map, 'zoom_changed', onMapChange);
    }
    bindHighwayTipDismiss();
    if (typeof syncUrlState === 'function') syncUrlState();
    state.highwayRouteObservedAt = drawnTraffic?.observed_at || '';
    scheduleHighwayRouteRefresh(routeName);
    if (!drawnTraffic) {
        traffic.then(data => {
            if (data && state.highwayRouteActive && state.highwayRouteName === routeName) {
                showHighwayRouteOnMap(routeName, { pushHistory: false, keepView: true });
            }
        });
    }
}

const HIGHWAY_INITIALS = ['ㄱ','ㄴ','ㄷ','ㄹ','ㅁ','ㅂ','ㅅ','ㅇ','ㅈ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
const HIGHWAY_INITIAL_CLUSTER = { 'ㄲ':'ㄱ', 'ㄸ':'ㄷ', 'ㅃ':'ㅂ', 'ㅆ':'ㅅ', 'ㅉ':'ㅈ' };
function highwayRouteInitial(name) {
    const ch = String(name || '').trim().charAt(0);
    const code = ch.charCodeAt(0);
    if (code < 0xAC00 || code > 0xD7A3) return '';
    const idx = Math.floor((code - 0xAC00) / 588);
    const initial = HIGHWAY_INITIALS[idx] || '';
    return HIGHWAY_INITIAL_CLUSTER[initial] || initial;
}

function getHighwayRouteFilter() {
    const value = state.highwayRouteFilter;
    return typeof value === 'string' && value ? value : 'all';
}

function renderHighwayRouteFilter(routes) {
    const bar = $('#highway-route-filter');
    if (!bar) return;
    const counts = new Map();
    routes.forEach(route => {
        const initial = highwayRouteInitial(route.routeName);
        if (!initial) return;
        counts.set(initial, (counts.get(initial) || 0) + 1);
    });
    const current = getHighwayRouteFilter();
    if (current !== 'all' && !counts.has(current)) state.highwayRouteFilter = 'all';
    const active = getHighwayRouteFilter();
    const chips = [
        { key: 'all', label: '전체', count: routes.length },
        ...HIGHWAY_INITIALS.filter(initial => counts.has(initial)).map(initial => ({ key: initial, label: initial, count: counts.get(initial) }))
    ];
    bar.innerHTML = chips.map(chip => `
        <button type="button" class="highway-filter-chip${chip.key === active ? ' is-on' : ''}" data-filter="${chip.key}" aria-pressed="${chip.key === active}">${chip.label}<span class="n">${chip.count}</span></button>
    `).join('');
}

function bindHighwayRouteFilter() {
    const bar = $('#highway-route-filter');
    if (!bar || bar.dataset.bound) return;
    bar.dataset.bound = '1';
    bar.addEventListener('click', event => {
        const chip = event.target.closest('[data-filter]');
        if (!chip) return;
        state.highwayRouteFilter = chip.dataset.filter;
        closeHighwayRouteDetail({ silent: true });
        renderHighwayRouteList();
    });
}

let highwayRouteExtraLoaded = false;
let highwayRouteListRenders = 0;

// 노선의 지점 이름(IC/JC/휴게소 등)을 중복 없이 뽑는다.
function getHighwayRoutePointNames(route, limit = Infinity) {
    const names = [];
    const seen = new Set();
    (route?.cctvs || []).forEach(cctv => {
        const point = getHighwayCctvInfo(cctv)?.point;
        if (!point || seen.has(point)) return;
        seen.add(point);
        names.push(point);
    });
    return names.slice(0, limit);
}

// 카드/상세에 보여줄 '주요 구간'. 소통 데이터가 있으면 그 노선의 구간을,
// 없으면 실제 CCTV 지점의 첫·끝 이름을 쓴다.
function getHighwayRouteSectionEntries(route, limit = 3) {
    const sections = (highwayTrafficState.data?.sections || [])
        .filter(section => normalizeHighwayRouteName(section.routeName) === route.routeName);
    if (sections.length) {
        return [...sections]
            .sort((a, b) => (b.grade || 0) - (a.grade || 0))
            .slice(0, limit)
            .map(section => ({
                name: String(section.conzoneName || '').replace(/\s*-\s*/g, '–'),
                grade: section.grade,
                speed: section.speed
            }));
    }
    const points = getHighwayRoutePointNames(route);
    if (points.length >= 2) return [{ name: `${points[0]} – ${points[points.length - 1]}` }];
    return points.map(name => ({ name }));
}

function normalizeHighwayQuery(value) {
    return String(value || '').replace(/\s+/g, '').toLowerCase();
}

// 노선명 또는 노선 안의 지점명(IC/JC/나들목…)으로 검색한다.
function searchHighwayRoutes(query, limit = 12) {
    const needle = normalizeHighwayQuery(query);
    if (!needle) return [];
    const results = [];
    for (const route of getHighwayRouteCatalog()) {
        const nameHit = normalizeHighwayQuery(route.routeName).includes(needle);
        const pointHits = [];
        if (needle.length >= 1) {
            for (const point of getHighwayRoutePointNames(route)) {
                if (normalizeHighwayQuery(point).includes(needle)) {
                    pointHits.push(point);
                    if (pointHits.length >= 3) break;
                }
            }
        }
        if (!nameHit && !pointHits.length) continue;
        results.push({ route, nameHit, pointHits });
        if (results.length >= limit) break;
    }
    return results;
}

// === 고속도로 노선 썸네일 (전국 윤곽 + OSM 실제 노선 선형) ===
// 윤곽·투영 상수는 scripts/build_korea_outline.py가 만든 data/korea_outline.json을 그대로 쓴다.
// 노선 선은 scripts/build_highway_polylines.py가 OSM 노선 관계에서 뽑은 실측 선형(data/highway_polylines.json)을 쓴다.
// 카메라가 1~2대뿐인 노선도 실제 도로 전체가 그려지고, 전국 축척에서 너무 작아지는 노선은
// 권역으로 확대해 그리고 모서리 미니맵에 전국 위치를 함께 보여준다.
let koreaOutline = null;
let koreaOutlineRequest = null;

function loadKoreaOutline() {
    if (koreaOutline) return Promise.resolve(koreaOutline);
    if (koreaOutlineRequest) return koreaOutlineRequest;
    koreaOutlineRequest = fetch('data/korea_outline.json', { cache: 'no-cache' })
        .then(response => (response.ok ? response.json() : null))
        .then(data => {
            if (data?.path && data?.projection) {
                koreaOutline = data;
                ensureKoreaOutlineDefs(data);
            }
            return koreaOutline;
        })
        .catch(() => null);
    return koreaOutlineRequest;
}

// <use href="#korea-outline-path">가 참조할 윤곽 path를 문서에 한 번만 심는다.
function ensureKoreaOutlineDefs(outline) {
    if (!outline?.path) return;
    if (document.getElementById('korea-outline-defs')) return;
    const holder = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    holder.setAttribute('id', 'korea-outline-defs');
    holder.setAttribute('aria-hidden', 'true');
    holder.setAttribute('focusable', 'false');
    holder.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
    const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    const outlinePath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    outlinePath.setAttribute('id', 'korea-outline-path');
    outlinePath.setAttribute('d', outline.path);
    defs.appendChild(outlinePath);
    holder.appendChild(defs);
    document.body.appendChild(holder);
}

function projectKoreaLatLngPrecise(lat, lng) {
    const projection = koreaOutline?.projection;
    if (!projection) return null;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    const x = (lng - projection.lngCenter) * projection.cosLat * projection.k + projection.width / 2;
    const y = (projection.latMax - lat) * projection.k;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return [x, y];
}

function projectKoreaLatLng(lat, lng) {
    const point = projectKoreaLatLngPrecise(lat, lng);
    if (!point) return null;
    return [Math.round(point[0] * 10) / 10, Math.round(point[1] * 10) / 10];
}

// --- 노선 실측 선형 로드 -----------------------------------------------------
const HIGHWAY_POLYLINES_URL = 'data/highway_polylines.json';
const HW_THUMB_ZOOM_SPAN = 16;   // viewBox 단위(1≈7km) — 노선 폭이 이보다 짧으면 권역 확대
const HW_THUMB_MIN_SPAN = 3.2;   // 확대해도 이보다 좁게 당기지 않는다(약 22km — 도시 하나가 화면에 남도록)
const HW_THUMB_ASPECT = 56 / 59; // 카드 썸네일 가로/세로 비
const HW_THUMB_WIDTH_PX = 56;    // 카드 썸네일 가로(px) — 선 굵기를 화면 픽셀로 맞출 때 쓴다
const HW_THUMB_INSET_RATIO = 0.3; // 확대 카드 전국 미니맵 폭 비율
let highwayPolylines = null;
let highwayPolylinesRequest = null;

function loadHighwayPolylines() {
    if (highwayPolylines) return Promise.resolve(highwayPolylines);
    if (highwayPolylinesRequest) return highwayPolylinesRequest;
    highwayPolylinesRequest = fetch(HIGHWAY_POLYLINES_URL, { cache: 'no-cache' })
        .then(response => (response.ok ? response.json() : null))
        .then(data => {
            highwayPolylines = data?.routes ? data : { routes: {} };
            if (Object.keys(highwayPolylines.routes).length) {
                highwayThumbGeometryCache.clear();
                renderHighwayRouteList();
            }
            return highwayPolylines;
        })
        .catch(() => {
            highwayPolylines = { routes: {} };
            return highwayPolylines;
        });
    return highwayPolylinesRequest;
}

// --- CCTV 궤적(선형 데이터가 없을 때의 대체) ---------------------------------
const highwayRouteTraceCache = new Map();

function getHighwayRouteTrace(route) {
    const cacheKey = `${route?.routeName || ''}|${route?.cctvs?.length || 0}|${route?.cctvs?.[0]?.id || ''}`;
    if (highwayRouteTraceCache.has(cacheKey)) return highwayRouteTraceCache.get(cacheKey);
    const cctvs = (route?.cctvs || [])
        .map(cctv => ({ ...cctv, lat: Number(cctv?.lat), lng: Number(cctv?.lng) }))
        .filter(cctv => Number.isFinite(cctv.lat) && Number.isFinite(cctv.lng));
    if (!cctvs.length) return { d: '', start: null, end: null };
    const ordered = orderHighwayRoutePoints(clusterHighwayRoutePoints(cctvs));
    const segments = splitHighwayRoutePath(ordered, 25)
        .map(segment => segment.map(point => projectKoreaLatLng(point.lat, point.lng)).filter(Boolean))
        .filter(segment => segment.length);
    const d = segments.map(segment => `M${segment.map(([x, y]) => `${x} ${y}`).join('L')}`).join('');
    const firstSegment = segments[0] || [];
    const lastSegment = segments[segments.length - 1] || [];
    const traces = {
        d,
        start: firstSegment[0] || null,
        end: lastSegment[lastSegment.length - 1] || null,
        single: segments.length === 1 && firstSegment.length === 1
    };
    highwayRouteTraceCache.set(cacheKey, traces);
    return traces;
}

// --- 노선 선형 → 카드 뷰박스 좌표 ---------------------------------------------
// {name, d(전국 좌표 path), bbox, lines: [{d, start, end}], minSpan}
const highwayThumbGeometryCache = new Map();

function roundThumbCoord(value) {
    return Math.round(value * 100) / 100;
}

function buildHighwayThumbGeometry(routeName) {
    if (highwayThumbGeometryCache.has(routeName)) return highwayThumbGeometryCache.get(routeName);
    const data = highwayPolylines?.routes?.[routeName];
    const lines = [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const line of data?.lines || []) {
        const points = [];
        for (const pair of line) {
            if (!Array.isArray(pair) || pair.length < 2) continue;
            const point = projectKoreaLatLngPrecise(pair[0] / 10000, pair[1] / 10000);
            if (point) points.push([roundThumbCoord(point[0]), roundThumbCoord(point[1])]);
        }
        if (points.length < 2) continue;
        for (const [x, y] of points) {
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
        }
        lines.push({
            d: `M${points.map(([x, y]) => `${x} ${y}`).join('L')}`,
            start: points[0],
            end: points[points.length - 1]
        });
    }
    if (!lines.length) {
        // 선형 파일이 아직 도착하지 않았을 수 있으므로 null은 캐시하지 않는다.
        return null;
    }
    const geometry = {
        d: lines.map(line => line.d).join(''),
        lines,
        bbox: [minX, minY, maxX, maxY],
        span: Math.max(maxX - minX, maxY - minY)
    };
    highwayThumbGeometryCache.set(routeName, geometry);
    return geometry;
}

// 확대 카드의 뷰박스: 노선 바운딩박스에 여백을 두고 카드 비율(56:59)에 맞춘다.
function buildHighwayThumbView(bbox) {
    const [minX, minY, maxX, maxY] = bbox;
    let width = Math.max((maxX - minX) * 1.34, HW_THUMB_MIN_SPAN);
    let height = Math.max((maxY - minY) * 1.34, HW_THUMB_MIN_SPAN);
    if (width / height > HW_THUMB_ASPECT) {
        height = width / HW_THUMB_ASPECT;
    } else {
        width = height * HW_THUMB_ASPECT;
    }
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    return { x: centerX - width / 2, y: centerY - height / 2, w: width, h: height };
}

function formatThumbNumber(value) {
    return String(Math.round(value * 1000) / 1000);
}

// 선 굵기는 화면 픽셀 기준으로 잡고 viewBox 배율로 나눠 사용자 단위로 바꾼다.
// (전국 카드와 확대 카드의 선 굵기가 같아 보이게 하고, 렌더러의 vector-effect 지원 여부에 기대지 않는다.)
function thumbStroke(px, view) {
    return formatThumbNumber(Math.max(px * (view.w / HW_THUMB_WIDTH_PX), 0.01));
}

// 확대 카드 오른쪽 위에 얹는 전국 미니맵(현재 보고 있는 권역을 사각형으로 표시).
function renderHighwayThumbInset(view, outlineViewBox) {
    const nationalWidth = Number(outlineViewBox[2]) || 100;
    const nationalHeight = Number(outlineViewBox[3]) || 106.18;
    const insetWidth = view.w * HW_THUMB_INSET_RATIO;
    const insetHeight = insetWidth * (nationalHeight / nationalWidth);
    const pad = view.w * 0.035;
    const x = view.x + view.w - insetWidth - pad;
    const y = view.y + pad;
    // 미니맵은 축소돼 있어 같은 픽셀 굵기를 쓰려면 inset 배율로 한 번 더 나눈다.
    const insetScale = nationalWidth / (insetWidth * (HW_THUMB_WIDTH_PX / view.w));
    const spark = px => formatThumbNumber(Math.max(px * insetScale, 0.2));
    return `
        <svg class="hw-thumb-inset" x="${formatThumbNumber(x)}" y="${formatThumbNumber(y)}"
             width="${formatThumbNumber(insetWidth)}" height="${formatThumbNumber(insetHeight)}"
             viewBox="${outlineViewBox.join(' ')}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
            <rect class="hw-thumb-inset-plate" x="${formatThumbNumber(Number(outlineViewBox[0]) || 0)}"
                  y="${formatThumbNumber(Number(outlineViewBox[1]) || 0)}"
                  width="${formatThumbNumber(nationalWidth)}" height="${formatThumbNumber(nationalHeight)}" rx="5"
                  stroke-width="${spark(0.5)}"/>
            <use href="#korea-outline-path" class="hw-thumb-inset-land" stroke-width="${spark(0.3)}"/>
            <rect class="hw-thumb-inset-window" x="${formatThumbNumber(view.x)}" y="${formatThumbNumber(view.y)}"
                  width="${formatThumbNumber(view.w)}" height="${formatThumbNumber(view.h)}" stroke-width="${spark(0.7)}"/>
        </svg>`;
}

function renderHighwayThumbProvinces(outline, view) {
    const provinces = outline?.provinces;
    if (!Array.isArray(provinces) || !provinces.length) return '';
    const width = thumbStroke(0.4, view);
    return `<g class="hw-thumb-provinces">${provinces
        .map(province => `<path d="${province.path}" stroke-width="${width}"/>`)
        .join('')}</g>`;
}

function renderHighwayRouteThumb(route) {
    if (!koreaOutline) return '';
    if (!highwayPolylines) loadHighwayPolylines();
    const outlineViewBox = koreaOutline.viewBox?.length === 4
        ? koreaOutline.viewBox
        : [0, 0, 100, 106.18];
    const geometry = buildHighwayThumbGeometry(route.routeName);
    const trace = geometry ? null : getHighwayRouteTrace(route);
    if (!geometry && !trace?.d && !trace?.start) return '';

    const zoom = Boolean(geometry) && geometry.span <= HW_THUMB_ZOOM_SPAN;
    const view = zoom
        ? buildHighwayThumbView(geometry.bbox)
        : { x: outlineViewBox[0], y: outlineViewBox[1], w: outlineViewBox[2], h: outlineViewBox[3] };
    const viewBox = `${formatThumbNumber(view.x)} ${formatThumbNumber(view.y)} ${formatThumbNumber(view.w)} ${formatThumbNumber(view.h)}`;
    const nodeRadius = zoom ? Math.max(view.w * 0.012, 0.06) : 2.1;
    const haloWidth = thumbStroke(zoom ? 3.6 : 4, view);
    const routeWidth = thumbStroke(zoom ? 2 : 1.7, view);
    const landWidth = thumbStroke(0.5, view);

    let line = '';
    if (geometry) {
        const ends = geometry.lines
            .map(item => item.end)
            .filter(Boolean)
            .map(point => `<circle class="hw-thumb-node" cx="${point[0]}" cy="${point[1]}" r="${formatThumbNumber(nodeRadius)}"/>`)
            .join('');
        line = `<path class="hw-thumb-route-halo" d="${geometry.d}" stroke-width="${haloWidth}"/>`
            + `<path class="hw-thumb-route" d="${geometry.d}" stroke-width="${routeWidth}"/>${ends}`;
    } else {
        const dot = point => (point
            ? `<circle class="hw-thumb-node" cx="${point[0]}" cy="${point[1]}" r="${formatThumbNumber(nodeRadius)}"/>`
            : '');
        line = trace.single
            ? `<circle class="hw-thumb-node" cx="${trace.start[0]}" cy="${trace.start[1]}" r="${formatThumbNumber(nodeRadius * 1.3)}"/>`
            : `<path class="hw-thumb-route-halo" d="${trace.d}" stroke-width="${haloWidth}"/>`
                + `<path class="hw-thumb-route" d="${trace.d}" stroke-width="${routeWidth}"/>${dot(trace.start)}${dot(trace.end)}`;
    }

    return `
        <span class="highway-route-thumb${zoom ? ' is-zoom' : ''}" aria-hidden="true">
            <svg viewBox="${viewBox}" preserveAspectRatio="xMidYMid meet" focusable="false">
                <use href="#korea-outline-path" class="hw-thumb-land" stroke-width="${landWidth}"/>
                ${zoom ? renderHighwayThumbProvinces(koreaOutline, view) : ''}
                ${line}
                ${zoom ? renderHighwayThumbInset(view, outlineViewBox) : ''}
            </svg>
        </span>`;
}

// F18: 소통 정보 도착 전에는 정렬을 고정하고, 주요 노선순 / 정체순 / 이름순을 지원한다.
function sortHighwayRoutes(routes, sortMode = 'major', hasTrafficData = false) {
    const list = [...(routes || [])];
    if (sortMode === 'name') {
        return list.sort((a, b) => String(a.routeName || '').localeCompare(String(b.routeName || ''), 'ko'));
    }
    if (sortMode === 'congestion' && hasTrafficData) {
        return list.sort((a, b) => {
            const gradeA = a.summary?.grade || 0;
            const gradeB = b.summary?.grade || 0;
            if (gradeA !== gradeB) return gradeB - gradeA;
            const speedA = Number.isFinite(a.summary?.avgSpeed) ? a.summary.avgSpeed : 999;
            const speedB = Number.isFinite(b.summary?.avgSpeed) ? b.summary.avgSpeed : 999;
            if (speedA !== speedB) return speedA - speedB;
            return (b.cctvs?.length || 0) - (a.cctvs?.length || 0);
        });
    }
    // 기본값('major') 또는 소통 도착 전: CCTV 수 많은 주요 노선순으로 고정해 목록 점프 방지
    return list.sort((a, b) => {
        const diff = (b.cctvs?.length || 0) - (a.cctvs?.length || 0);
        if (diff !== 0) return diff;
        return String(a.routeName || '').localeCompare(String(b.routeName || ''), 'ko');
    });
}

// F15: 노선 상세 구간 소통을 가나다순이 아닌 실제 노선 진행 순서(시점→종점)로 정렬한다.
function orderHighwayRouteSections(sections, routeCctvs) {
    const list = [...(sections || [])];
    if (list.length <= 1) return list;
    const validCctvs = (routeCctvs || [])
        .filter(c => Number.isFinite(Number(c?.lat)) && Number.isFinite(Number(c?.lng)))
        .map(c => ({ ...c, lat: Number(c.lat), lng: Number(c.lng) }));
    if (!validCctvs.length) {
        return list.sort((a, b) => (a.conzoneName || '').localeCompare(b.conzoneName || '', 'ko'));
    }
    const orderedPoints = orderHighwayRoutePoints(clusterHighwayRoutePoints(validCctvs));
    const pointTokens = orderedPoints.map((pt, idx) => {
        const raw = getHighwayCctvInfo(pt.cctv)?.point || pt.cctv?.name || '';
        const norm = String(raw).replace(/(IC|JC|TG|SA|JCT|분기점|나들목|영업소|휴게소|터널|교|대교)/gi, '').replace(/s+/g, '');
        return { idx, norm };
    }).filter(t => t.norm.length >= 2);

    const scoreSection = (section) => {
        const name = String(section.conzoneName || '');
        const parts = name.split(/[-–—~]/).map(s => s.replace(/(IC|JC|TG|SA|JCT|분기점|나들목|영업소|휴게소)/gi, '').replace(/s+/g, '')).filter(s => s.length >= 2);
        const matchedIndices = [];
        for (const part of parts) {
            const found = pointTokens.find(t => t.norm.includes(part) || part.includes(t.norm));
            if (found) matchedIndices.push(found.idx);
        }
        if (matchedIndices.length) {
            return matchedIndices.reduce((a, b) => a + b, 0) / matchedIndices.length;
        }
        return Number.POSITIVE_INFINITY;
    };

    const scored = list.map(section => ({ section, pos: scoreSection(section) }));
    scored.sort((a, b) => {
        if (a.pos !== b.pos) return a.pos - b.pos;
        return (a.section.conzoneName || '').localeCompare(b.section.conzoneName || '', 'ko');
    });
    return scored.map(item => item.section);
}

function renderHighwayRouteList() {
    if (!highwayRouteExtraLoaded) {
        highwayRouteExtraLoaded = true;
        loadHighwayRouteExtra().then(() => renderHighwayRouteList());
    }
    const list = $('#highway-route-list');
    if (!list) return;
    // 토큰 안내는 노선 목록과 별개로 항상 최신 상태로 맞춘다(목록이 비어도 안내는 뜬다).
    renderHighwayTokenNotice();
    if (!koreaOutline) {
        // 윤곽은 한 번만 받고, 도착하면 목록을 한 번 다시 그려 썸네일을 채운다.
        loadKoreaOutline().then(outline => { if (outline) renderHighwayRouteList(); });
    }
    if (!highwayPolylines) loadHighwayPolylines();
    highwayRouteListRenders += 1;
    const index = highwayTrafficState.index;
    const data = highwayTrafficState.data;

    // 정체 구간 수·출처·기준 시각은 모두 제목 옆 (i) 안에 둔다(LDS §21 · §33-4).
    const hwTip = document.getElementById('highwayInfoTip');
    if (hwTip) {
        if (data) {
            const observed = formatHighwayObservedTime(data.observed_at);
            const jamCount = data.sections.filter(section => section.grade === 3).length;
            hwTip.textContent = `한국도로공사 실시간 소통${observed ? ` ${observed} 기준` : ''}\n정체 ${jamCount}구간`
                + (data.stale ? '\n최신 정보가 지연되고 있습니다.' : '');
        } else {
            hwTip.textContent = '고속도로 소통 정보를 불러오는 중입니다.';
        }
    }

    const sortMode = state.highwayRouteSort || 'major';
    const hasTrafficData = Boolean(index && index.routes && index.routes.size > 0);
    const routes = sortHighwayRoutes(
        getHighwayRouteCatalog().map(route => ({
            ...route,
            summary: index?.routes.get(route.routeName) || null
        })),
        sortMode,
        hasTrafficData
    );

    if (routes.length === 0) {
        list.innerHTML = '<div class="highway-route-empty">고속도로 CCTV 목록을 불러오는 중입니다.</div>';
        renderHighwayRouteFilter([]);
        bindHighwayRouteFilter();
        return;
    }

    renderHighwayRouteFilter(routes);
    bindHighwayRouteFilter();

    const query = String(state.highwayRouteSearch || '').trim();
    const activeFilter = getHighwayRouteFilter();
    let visibleRoutes = activeFilter === 'all'
        ? routes
        : routes.filter(route => highwayRouteInitial(route.routeName) === activeFilter);

    let matchedPoints = new Map();
    if (query) {
        const hits = searchHighwayRoutes(query, 60);
        matchedPoints = new Map(hits.map(hit => [hit.route.routeName, hit.pointHits]));
        visibleRoutes = hits
            .map(hit => visibleRoutes.find(route => route.routeName === hit.route.routeName))
            .filter(Boolean);
    }

    if (!visibleRoutes.length) {
        list.innerHTML = query
            ? `<div class="highway-route-empty-filter">‘${escapeHtml(query)}’에 맞는 노선이나 지점이 없습니다.</div>`
            : '<div class="highway-route-empty-filter">이 초성에 해당하는 노선이 없습니다.</div>';
        return;
    }

    list.innerHTML = `
        <div class="highway-route-grid">
            ${visibleRoutes.map(route => {
                const gradeMeta = HIGHWAY_GRADE_META[route.summary?.grade];
                const pill = gradeMeta
                    ? `<span class="highway-grade-pill tone-${gradeMeta.tone}">${gradeMeta.label}${Number.isFinite(route.summary.avgSpeed) ? ` · ${route.summary.avgSpeed}km/h` : ''}</span>`
                    : '';
                const pointCount = getHighwayRoutePointNames(route).length;
                const playableCount = route.cctvs.filter(isPlayableHighwayCandidate).length;
                const sectionNames = (matchedPoints.get(route.routeName) || []).length
                    ? matchedPoints.get(route.routeName)
                    : getHighwayRouteSectionEntries(route, 2).map(entry => entry.name);
                return `
                    <article class="highway-route-card" data-hw-route="${escapeHtml(route.routeName)}">
                        ${renderHighwayRouteThumb(route)}
                        <span class="highway-route-card-body">
                            <span class="highway-route-card-head">
                                <button type="button" class="highway-route-card-name" data-hw-card-action="detail" aria-label="${escapeHtml(route.routeName)} 노선 상세 보기"><span class="highway-route-card-name-text">${escapeHtml(route.routeName)}</span><span class="highway-route-card-chevron" aria-hidden="true">›</span></button>
                                ${pill}
                            </span>
                            <span class="highway-route-card-meta">
                                <span><b>CCTV ${route.cctvs.length}대</b> (재생 ${playableCount}대)</span>
                                <span class="highway-route-card-dot" aria-hidden="true">·</span>
                                <span>지점 ${pointCount}곳</span>
                            </span>
                            <span class="highway-route-card-sections">${sectionNames.map(name => escapeHtml(name)).join(' · ')}</span>
                            <span class="highway-route-card-actions">
                                <button type="button" class="highway-route-card-action is-video" data-hw-card-action="video" aria-label="${escapeHtml(route.routeName)} 4분할 영상 보기"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6,4 20,12 6,20"/></svg><span>4분할 영상</span></button>
                                <button type="button" class="highway-route-card-action is-route" data-hw-card-action="route" aria-label="${escapeHtml(route.routeName)} 지도에서 노선·속도 보기"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg><span>지도로 보기</span></button>
                            </span>
                        </span>
                    </article>`;
            }).join('')}
        </div>`;
}

function renderHighwayRouteDetail(routeName) {
    const detail = $('#highway-route-detail');
    if (!detail) return;
    const route = getHighwayRouteItem(routeName) || getHighwayRouteCatalog().find(item => item.routeName === routeName);
    if (!route) return;

    const { summary, gradeMeta, trafficText } = buildHighwayRouteSummary(routeName, route.cctvs);
    const rawSections = (highwayTrafficState.data?.sections || [])
        .filter(section => normalizeHighwayRouteName(section.routeName) === routeName);
    const sections = orderHighwayRouteSections(rawSections, route.cctvs);
    const points = getHighwayRoutePointNames(route, 60);
    const pointsCapped = points.length >= 60;
    const playableCount = route.cctvs.filter(isPlayableHighwayCandidate).length;
    const isFavRoute = isHighwayRouteFavorite(routeName);

    detail.innerHTML = `
        <div class="highway-detail-head">
            <div class="highway-detail-topbar">
                <button type="button" class="highway-detail-back" data-hw-back>
                    <span aria-hidden="true">←</span> 노선 목록
                </button>
                <button type="button" class="highway-detail-fav${isFavRoute ? ' active' : ''}" data-hw-fav aria-pressed="${isFavRoute ? 'true' : 'false'}" aria-label="${escapeHtml(routeName)} ${isFavRoute ? '저장 해제' : '노선 저장'}">
                    <span aria-hidden="true">${isFavRoute ? '★' : '☆'}</span> ${isFavRoute ? '저장됨' : '노선 저장'}
                </button>
            </div>
            <span class="highway-detail-kicker">고속도로 노선</span>
            <div class="highway-detail-title-row">
                <h2 class="highway-detail-title">${escapeHtml(routeName)}</h2>
                ${gradeMeta ? `<span class="highway-grade-pill tone-${gradeMeta.tone}">${escapeHtml(trafficText)}</span>` : ''}
            </div>
            <p class="highway-detail-meta">CCTV ${route.cctvs.length}대 (재생 ${playableCount}대) · 지점 ${pointsCapped ? '최대 ' : ''}${points.length}곳</p>
            <div class="highway-detail-actions">
                <button type="button" class="highway-detail-action is-primary" data-hw-action="map">지도에서 노선 보기</button>
                <button type="button" class="highway-detail-action" data-hw-action="split">4분할로 재생</button>
            </div>
        </div>
        <section class="highway-detail-section" aria-label="구간 소통">
            <h3>구간 소통${sections.length ? ` <span>${sections.length}구간 · 노선 진행순</span>` : ''}</h3>
            ${sections.length
                ? `<ul class="highway-detail-rows">
                    ${sections.map(section => {
                        const tone = HIGHWAY_GRADE_META[section.grade]?.tone || 'unknown';
                        const label = HIGHWAY_GRADE_META[section.grade]?.label || '정보 없음';
                        return `<li>
                            <span class="highway-detail-row-name">${escapeHtml(String(section.conzoneName || '').replace(/\s*-\s*/g, '–'))}</span>
                            <span class="highway-grade-pill tone-${tone}">${label}${Number.isFinite(section.speed) ? ` · ${section.speed}km/h` : ''}</span>
                        </li>`;
                    }).join('')}
                </ul>`
                : '<p class="highway-detail-empty">구간 소통 정보가 아직 없습니다. 지점 목록에서 바로 영상을 볼 수 있습니다.</p>'}
        </section>
        <section class="highway-detail-section" aria-label="노선 지점">
            <h3>노선 지점 <span>${points.length}곳</span></h3>
            <div class="highway-detail-points" id="highway-detail-points">
                ${points.map(point => `<button type="button" class="highway-point-chip" data-hw-point="${escapeHtml(point)}">${escapeHtml(point)}</button>`).join('')}
            </div>
        </section>
    `;

    detail.hidden = false;
    const listEl = $('#highway-route-list');
    if (listEl) listEl.hidden = true;
    detail.closest('.page-highway')?.classList.add('is-detail');

    detail.querySelector('[data-hw-back]')?.addEventListener('click', () => closeHighwayRouteDetail());
    detail.querySelector('[data-hw-fav]')?.addEventListener('click', (e) => {
        const btn = e.currentTarget;
        const active = toggleHighwayRouteFavorite(routeName);
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.innerHTML = `<span aria-hidden="true">${active ? '★' : '☆'}</span> ${active ? '저장됨' : '노선 저장'}`;
    });
    detail.querySelectorAll('[data-hw-action]').forEach(button => {
        button.addEventListener('click', () => {
            const action = button.dataset.hwAction;
            if (action === 'map') {
                showHighwayRouteOnMap(routeName);
            } else {
                showHighwayRouteCctvs(routeName, button, 'video');
            }
        });
    });
    detail.querySelectorAll('[data-hw-point]').forEach(button => {
        button.addEventListener('click', () => {
            const point = button.dataset.hwPoint;
            const cctv = route.cctvs.find(item => getHighwayCctvInfo(item)?.point === point && isPlayableHighwayCandidate(item))
                || route.cctvs.find(item => getHighwayCctvInfo(item)?.point === point);
            if (cctv) openVideoLayer(cctv);
        });
    });

    const pageEl = detail.closest('.page');
    if (pageEl) pageEl.scrollTop = 0;
}

function pushHighwayDetailHistory(routeName) {
    const params = new URLSearchParams(window.location.search);
    params.set('mode', 'highway');
    params.set('route', routeName);
    if (state.activeCctvId) params.set('cctv', state.activeCctvId);
    else params.delete('cctv');
    const url = `${window.location.origin}${window.location.pathname}?${params.toString()}#highway`;
    if (url === window.location.href) return;
    try {
        window.history.pushState({ mode: 'highway', route: routeName, highwayDetail: true }, '', url);
    } catch (_) { /* history unavailable */ }
}

function openHighwayRouteDetail(routeName, options = {}) {
    if (!routeName) return;
    const { silent = false } = options;
    if (state.mode !== 'highway') {
        state.highwayDetailRoute = routeName;
        switchMode('highway');
        renderHighwayRouteDetail(routeName);
        if (!silent) pushHighwayDetailHistory(routeName);
        return;
    }
    if (!state.highwayDetailRoute) {
        const listPageEl = $('#highway-route-list')?.closest('.page');
        if (listPageEl) state.highwayListScrollTop = listPageEl.scrollTop || 0;
    }
    state.highwayDetailRoute = routeName;
    renderHighwayRouteDetail(routeName);
    if (!silent) pushHighwayDetailHistory(routeName);
}

function closeHighwayRouteDetail(options = {}) {
    const detail = $('#highway-route-detail');
    if (!detail || detail.hidden) {
        state.highwayDetailRoute = null;
        return;
    }
    state.highwayDetailRoute = null;
    detail.hidden = true;
    detail.innerHTML = '';
    detail.closest('.page-highway')?.classList.remove('is-detail');
    const listEl = $('#highway-route-list');
    if (listEl) listEl.hidden = false;
    const savedScroll = Number(state.highwayListScrollTop) || 0;
    const pageEl = detail.closest('.page');
    if (pageEl && savedScroll > 0) {
        const restore = () => { pageEl.scrollTop = savedScroll; };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
        else restore();
    }
    if (!options.silent) syncUrlState();
}

function enterHighwayPage() {
    $('#search-results')?.classList.remove('active');
    if ($('#weather-layer')?.classList.contains('active')) closeWeather({ restoreDomesticMap: false });
    renderHighwayRouteList();
    if (state.highwayInitialRoute) {
        const initialRoute = state.highwayInitialRoute;
        state.highwayInitialRoute = null;
        loadHighwayRouteExtra().then(() => openHighwayRouteDetail(initialRoute, { silent: true }));
    }
    Promise.all([loadHighwayTraffic(), loadZ3Cache()]).then(() => {
        if (state.mode !== 'highway') return;
        renderHighwayRouteList();
        if (state.highwayDetailRoute) renderHighwayRouteDetail(state.highwayDetailRoute);
        refreshHighwayTrafficBadges();
    }).catch(() => {});
}

async function openHighwayPanel() {
    // 예전 팝업 진입 함수 이름은 유지하고, 이제는 페이지로 이동한다.
    if (state.mode === 'highway') {
        enterHighwayPage();
        return;
    }
    switchMode('highway');
}

function closeHighwayPanel() {
    if (state.mode !== 'highway') return;
    closeHighwayRouteDetail({ silent: true });
    switchMode('video');
}

function toggleHighwayPanel() {
    if (state.mode === 'highway') closeHighwayPanel();
    else openHighwayPanel();
}

function initHighwayTrafficUi() {
    $('#highway-route-sort')?.addEventListener('click', event => {
        const chip = event.target.closest('[data-hw-sort]');
        if (!chip) return;
        const nextSort = chip.dataset.hwSort;
        if (!nextSort || nextSort === state.highwayRouteSort) return;
        state.highwayRouteSort = nextSort;
        $$('#highway-route-sort [data-hw-sort]').forEach(btn => {
            const active = btn.dataset.hwSort === nextSort;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        renderHighwayRouteList();
    });

    $('#highway-route-list')?.addEventListener('click', event => {
        const actionBtn = event.target.closest('[data-hw-card-action]');
        if (actionBtn) {
            event.stopPropagation();
            const card = actionBtn.closest('[data-hw-route]');
            const routeName = card?.dataset.hwRoute;
            if (!routeName) return;
            const action = actionBtn.dataset.hwCardAction;
            if (action === 'video') {
                showHighwayRouteCctvs(routeName, actionBtn, 'video');
            } else if (action === 'route') {
                showHighwayRouteCctvs(routeName, actionBtn, 'map');
            } else {
                openHighwayRouteDetail(routeName);
            }
            return;
        }
        const card = event.target.closest('[data-hw-route]');
        if (card?.dataset.hwRoute) openHighwayRouteDetail(card.dataset.hwRoute);
    });

    // 카드가 article이라 키보드(Enter/Space)로도 상세 열기
    $('#highway-route-list')?.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        if (event.target.closest('[data-hw-card-action]')) return;
        const card = event.target.closest('[data-hw-route]');
        if (!card?.dataset.hwRoute) return;
        event.preventDefault();
        openHighwayRouteDetail(card.dataset.hwRoute);
    });

    const searchInput = $('#highway-route-search');
    if (searchInput) {
        searchInput.addEventListener('input', debounce(() => {
            state.highwayRouteSearch = searchInput.value || '';
            closeHighwayRouteDetail({ silent: true });
            renderHighwayRouteList();
        }, 180));
        searchInput.addEventListener('keydown', event => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            const results = searchHighwayRoutes(searchInput.value, 1);
            if (results.length) openHighwayRouteDetail(results[0].route.routeName);
        });
    }
    $('#highway-route-search-clear')?.addEventListener('click', () => {
        if (searchInput) {
            searchInput.value = '';
            searchInput.focus();
        }
        state.highwayRouteSearch = '';
        renderHighwayRouteList();
    });
}

