// Lazy-loaded World Tour module
/* LDS §32 (v5.9.0) — 공용 마이크로인터랙션 SDK(sdk/lds-motion.js) 로더 대기 */
const whenMotion = (fn, tries = 100) => {
    (function tick(left) {
        if (window.LDSMotion) { try { fn(window.LDSMotion); } catch (e) { /* 무시 */ } return; }
        if (left <= 0) return;
        setTimeout(() => tick(left - 1), 50);
    })(tries);
};
export function createWorldTourApi(ctx) {
    const {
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
    } = ctx;

    const $ = selector => document.querySelector(selector);
    // 세계 관광 라이브는 이제 날씨 팝업이 아니라 #world-view 안의 페이지다.
    // (#world-list 가 있으면 페이지 모드, 없으면 옛 팝업 호스트로 폴백한다.)
    const getWorldTourHost = () => document.getElementById('world-list') || $('#weather-list');
    let worldTourMapLibraryPromise = null;
    let worldTourLeafletMap = null;
    let worldTourLeafletMarkers = [];
    let youtubeApiPromise = null;
    const WORLD_TOUR_RAIL_LIMIT = 120;
    const WORLD_TOUR_LIST_RENDER_LIMIT = 200;
    const WORLD_TOUR_MAP_MARKER_LIMIT = 2500;

function getWorldTourRailCams(cams, selectedId) {
    if (cams.length <= WORLD_TOUR_RAIL_LIMIT) return cams;
    const selectedIndex = Math.max(0, cams.findIndex(cam => cam.id === selectedId));
    const halfWindow = Math.floor(WORLD_TOUR_RAIL_LIMIT / 2);
    const start = Math.min(
        Math.max(0, selectedIndex - halfWindow),
        cams.length - WORLD_TOUR_RAIL_LIMIT
    );
    return cams.slice(start, start + WORLD_TOUR_RAIL_LIMIT);
}

function getWorldTourMapCams(cams, selectedId) {
    if (cams.length <= WORLD_TOUR_MAP_MARKER_LIMIT) return cams;
    const sampled = [];
    const seen = new Set();
    const stride = cams.length / (WORLD_TOUR_MAP_MARKER_LIMIT - 1);
    for (let index = 0; index < WORLD_TOUR_MAP_MARKER_LIMIT - 1; index += 1) {
        const cam = cams[Math.floor(index * stride)];
        if (cam && !seen.has(cam.id)) {
            sampled.push(cam);
            seen.add(cam.id);
        }
    }
    const selected = cams.find(cam => cam.id === selectedId);
    if (selected && !seen.has(selected.id)) sampled.push(selected);
    return sampled;
}

function renderWorldTourFavoriteButton(cam, variant = 'card') {
    const isActive = isWorldTourFavorite(cam);
    const title = isActive ? '즐겨찾기 해제' : '즐겨찾기 추가';

    return `
        <button
            type="button"
            class="world-tour-favorite-btn world-tour-favorite-btn-${escapeWorldTourHtml(variant)} ${isActive ? 'active' : ''}"
            data-world-tour-favorite="${escapeWorldTourHtml(cam.id)}"
            data-lds-heart="true" data-lds-burst-shape="star"
            aria-pressed="${isActive}"
            aria-label="${escapeWorldTourHtml(`${cam.title} ${title}`)}"
            title="${escapeWorldTourHtml(title)}"
        >${WORLD_TOUR_STAR_SVG}</button>
    `;
}

// 스키·리조트 제휴 웹캠(sourceType 'partner' 등) 테마 필터. 대부분 원본 링크 아웃이라
// 직접 재생되는 것만 보이는 기본 설정(worldTourListExcludeExternal)을 그대로 따른다.
const WORLD_TOUR_SKI_THEME = 'ski';

function isWorldTourSkiCam(cam) {
    return Array.isArray(cam?.tags) && cam.tags.includes(WORLD_TOUR_SKI_THEME);
}

function getWorldTourRegionCounts(cams) {
    // Honor the "원본만 보기" toggle — when active, region chip counts
    // (All / North America / Europe / ...) drop to the playable-only set
    // so the count matches the map markers and card rail.
    const source = state.worldTourListExcludeExternal
        ? cams.filter(canPlayWorldTourInApp)
        : cams;
    const favorites = getWorldTourFavoriteIds();
    return source.reduce((counts, cam) => {
        const region = cam.region || 'Other';
        counts.All = (counts.All || 0) + 1;
        if (favorites.has(String(cam.id))) {
            counts[WORLD_TOUR_FAVORITE_REGION] = (counts[WORLD_TOUR_FAVORITE_REGION] || 0) + 1;
        }
        counts[region] = (counts[region] || 0) + 1;
        return counts;
    }, { All: 0, [WORLD_TOUR_FAVORITE_REGION]: 0, [WORLD_TOUR_SKI_THEME]: source.filter(isWorldTourSkiCam).length });
}

function getWorldTourVisibleCams(cams) {
    // The video-off toggle in the list panel is treated as a global
    // filter — it should also hide external-only cams from the bottom
    // rail and from the world-tour map markers, not just the panel list.
    if (state.worldTourTheme === WORLD_TOUR_SKI_THEME) {
        let skiCams = (state.worldTourListExcludeExternal ? cams.filter(canPlayWorldTourInApp) : cams)
            .filter(isWorldTourSkiCam);
        if (state.worldTourListCountry && state.worldTourListCountry !== 'All') {
            skiCams = skiCams.filter(cam => cam.country === state.worldTourListCountry);
        }
        return skiCams;
    }
    const base = state.worldTourListExcludeExternal
        ? cams.filter(canPlayWorldTourInApp)
        : cams;
    let visible = base;
    if (state.worldTourRegion === WORLD_TOUR_FAVORITE_REGION) {
        const favorites = getWorldTourFavoriteIds();
        visible = base.filter(cam => favorites.has(String(cam.id)));
    } else if (state.worldTourRegion !== 'All') {
        visible = base.filter(cam => cam.region === state.worldTourRegion);
    }
    if (state.worldTourListCountry && state.worldTourListCountry !== 'All') {
        visible = visible.filter(cam => cam.country === state.worldTourListCountry);
    }
    return visible;
}

function getWorldTourNearbyCams(selected, cams, limit = 6) {
    if (!selected) return [];

    return cams
        .filter(cam => cam.id !== selected.id && Number.isFinite(Number(cam.lat)) && Number.isFinite(Number(cam.lng)))
        .map(cam => ({
            ...cam,
            distance: getDistance(Number(selected.lat), Number(selected.lng), Number(cam.lat), Number(cam.lng))
        }))
        .sort((a, b) => a.distance - b.distance)
        .slice(0, limit);
}

function renderWorldTourRegionTabs(cams) {
    const counts = getWorldTourRegionCounts(cams);
    const regions = [WORLD_TOUR_FAVORITE_REGION, ...WORLD_TOUR_REGIONS];

    return `
        <div class="world-tour-region-tabs" role="tablist" aria-label="대륙별 관광 라이브 필터">
            ${regions
                .filter(region => region === WORLD_TOUR_FAVORITE_REGION || counts[region] > 0)
                .map(region => `
                    <button
                        type="button"
                        class="world-tour-region-tab ${state.worldTourRegion === region ? 'active' : ''}"
                        data-world-region="${escapeWorldTourHtml(region)}"
                    >
                        <span class="world-tour-region-tab-label">
                            ${region === WORLD_TOUR_FAVORITE_REGION ? `<span class="world-tour-favorite-tab-icon active">${WORLD_TOUR_STAR_SVG}</span>` : ''}
                            <span>${escapeWorldTourHtml(getWorldTourRegionLabel(region))}</span>
                        </span>
                        <b>${counts[region]}</b>
                    </button>
                `).join('')}
        </div>
    `;
}

function renderWorldTourListToggle(cams) {
    return `
        <button
            type="button"
            class="world-tour-list-toggle ${state.worldTourListOpen ? 'active' : ''}"
            data-world-tour-list-toggle
            aria-label="세계 CCTV 리스트 열기"
            title="세계 CCTV 리스트"
        >
            ${WORLD_TOUR_SEARCH_SVG}
        </button>
    `;
}

function renderWorldTourCountrySelect(cams) {
    const entries = getWorldTourCountryEntries(cams, state.worldTourRegion || 'All');
    const selectedCountry = entries.some(([country]) => country === state.worldTourListCountry)
        ? state.worldTourListCountry
        : 'All';
    if (selectedCountry !== state.worldTourListCountry) {
        state.worldTourListCountry = 'All';
    }
    return `
        <select
            class="world-tour-country-select"
            data-world-tour-country-select
            aria-label="국가 필터"
            title="국가 필터"
        >
            <option value="All"${selectedCountry === 'All' ? ' selected' : ''}>모든국가</option>
            ${entries.map(([country, count]) => `
                <option value="${escapeWorldTourHtml(country)}"${selectedCountry === country ? ' selected' : ''}>
                    ${escapeWorldTourHtml(country)} (${count})
                </option>
            `).join('')}
        </select>
    `;
}

function renderWorldTourRegionControls(cams) {
    return `
        <div class="world-tour-region-bar">
            ${renderWorldTourRegionTabs(cams)}
            ${renderWorldTourCountrySelect(cams)}
        </div>
        ${renderWorldTourListToggle(cams)}
    `;
}

function renderWorldTourCard(cam, selectedId) {
    const isActive = cam.id === selectedId;
    const regionColor = WORLD_TOUR_REGION_COLORS[cam.region] || '#86efac';
    const sourceLabel = getWorldTourSourceLabel(cam);
    const externalOnly = !canPlayWorldTourInApp(cam);
    const externalBadge = externalOnly
        ? `<span class="world-tour-external-badge" title="원본사이트에서만 재생 가능" aria-label="원본사이트에서만 재생 가능">${WORLD_TOUR_VIDEO_OFF_SVG}</span>`
        : '';

    return `
        <article class="world-tour-card ${isActive ? 'active' : ''}" data-id="${escapeWorldTourHtml(cam.id)}" tabindex="0" aria-label="${escapeWorldTourHtml(`${cam.title} 영상 선택`)}">
            <span class="world-tour-card-title-row">
                <span class="world-tour-card-title">${escapeWorldTourHtml(cam.title)}${externalBadge}</span>
                <span class="world-tour-card-actions">
                    <button
                        type="button"
                        class="world-tour-share-card-btn"
                        data-world-tour-share="${escapeWorldTourHtml(cam.id)}"
                        title="단일 영상 공유 링크 복사"
                        aria-label="${escapeWorldTourHtml(cam.title)} 단일 영상 공유 링크 복사"
                    >${SEARCH_VIDEO_SHARE_SVG}</button>
                    ${renderWorldTourFavoriteButton(cam, 'card')}
                </span>
            </span>
            <span class="world-tour-card-sub">${escapeWorldTourHtml(cam.city)} · ${escapeWorldTourHtml(cam.country)}</span>
            <span class="world-tour-card-footer">
                <span class="world-tour-card-tag" style="--region-color:${regionColor}">${escapeWorldTourHtml(getWorldTourRegionLabel(cam.region))}</span>
                <span class="world-tour-source-tag ${canPlayWorldTourInApp(cam) ? 'playable' : 'external'}">${escapeWorldTourHtml(sourceLabel)}</span>
            </span>
        </article>
    `;
}

function renderWorldTourListRegionChips(cams) {
    const counts = getWorldTourRegionCounts(cams);
    const regions = [WORLD_TOUR_FAVORITE_REGION, ...WORLD_TOUR_REGIONS]
        .filter(region => region === WORLD_TOUR_FAVORITE_REGION || counts[region] > 0);

    return regions.map(region => `
        <button
            type="button"
            class="world-tour-list-chip ${state.worldTourListRegion === region ? 'active' : ''}"
            data-world-tour-list-region="${escapeWorldTourHtml(region)}"
        >
            ${region === WORLD_TOUR_FAVORITE_REGION ? `<span class="world-tour-favorite-tab-icon active">${WORLD_TOUR_STAR_SVG}</span>` : ''}
            <span>${escapeWorldTourHtml(getWorldTourRegionLabel(region))}</span>
            <b>${counts[region] || 0}</b>
        </button>
    `).join('');
}

function renderWorldTourListSelectOptions(entries, selectedValue, allLabel) {
    const options = [`<option value="All">${escapeWorldTourHtml(allLabel)}</option>`];
    entries.forEach(entry => {
        const value = Array.isArray(entry) ? entry[0] : entry.sourceType;
        const label = Array.isArray(entry) ? entry[0] : entry.label;
        const count = Array.isArray(entry) ? entry[1] : entry.count;
        options.push(`
            <option value="${escapeWorldTourHtml(value)}" ${selectedValue === value ? 'selected' : ''}>
                ${escapeWorldTourHtml(label)} (${count})
            </option>
        `);
    });
    return options.join('');
}

// Wraps every occurrence of `search` inside `text` with a <mark> element,
// returning HTML-safe output. The match is case-insensitive (we lowercase
// both haystack and needle). Use this anywhere we surface a field that
// might be why the row was matched, so users can see WHY their query hit.
function highlightWorldTourMatch(text, search) {
    const raw = text == null ? '' : String(text);
    if (!raw) return '';
    const needle = normalizeWorldTourText(search);
    if (!needle) return escapeWorldTourHtml(raw);

    const lower = raw.toLowerCase();
    const len = needle.length;
    const out = [];
    let cursor = 0;
    while (cursor < raw.length) {
        const idx = lower.indexOf(needle, cursor);
        if (idx < 0) {
            out.push(escapeWorldTourHtml(raw.slice(cursor)));
            break;
        }
        if (idx > cursor) out.push(escapeWorldTourHtml(raw.slice(cursor, idx)));
        out.push(`<mark class="world-tour-search-highlight">${escapeWorldTourHtml(raw.slice(idx, idx + len))}</mark>`);
        cursor = idx + len;
    }
    return out.join('');
}

function renderWorldTourListItems(items, selectedId) {
    if (!items.length) {
        return '<div class="world-tour-list-empty">조건에 맞는 세계 CCTV가 없습니다. 검색어나 필터를 줄여보세요.</div>';
    }

    const search = state.worldTourListSearch;

    return items.slice(0, WORLD_TOUR_LIST_RENDER_LIMIT).map(cam => {
        const isActive = cam.id === selectedId;
        const sourceLabel = getWorldTourSourceLabel(cam);
        const regionLabel = getWorldTourRegionLabel(cam.region);
        const externalOnly = !canPlayWorldTourInApp(cam);
        const externalBadge = externalOnly
            ? `<span class="world-tour-external-badge" title="원본사이트에서만 재생 가능" aria-label="원본사이트에서만 재생 가능">${WORLD_TOUR_VIDEO_OFF_SVG}</span>`
            : '';
        // Only render the subtitle row when a search is active and the
        // subtitle would actually help explain the match — otherwise we
        // keep list rows compact like before.
        const subtitle = cam.subtitle || '';
        const subtitleMatches = search
            && subtitle
            && normalizeWorldTourText(subtitle).includes(normalizeWorldTourText(search));
        const subtitleRow = subtitleMatches
            ? `<span class="world-tour-list-item-subtitle">${highlightWorldTourMatch(subtitle, search)}</span>`
            : '';
        return `
            <article class="world-tour-list-item ${isActive ? 'active' : ''}" data-world-tour-list-item="${escapeWorldTourHtml(cam.id)}" tabindex="0">
                ${renderWorldTourFavoriteButton(cam, 'list')}
                <div class="world-tour-list-item-main">
                    <strong class="world-tour-list-item-title">
                        <span class="world-tour-list-item-title-text">${highlightWorldTourMatch(cam.title, search)}</span>
                        ${externalBadge}
                    </strong>
                    <span>${highlightWorldTourMatch(cam.city, search)} · ${highlightWorldTourMatch(cam.country, search)}</span>
                    <em>${highlightWorldTourMatch(regionLabel, search)} · ${highlightWorldTourMatch(sourceLabel, search)}</em>
                    ${subtitleRow}
                </div>
                <div class="world-tour-list-item-actions">
                    <button type="button" data-world-tour-list-map="${escapeWorldTourHtml(cam.id)}">지도</button>
                    <button type="button" data-world-tour-list-video="${escapeWorldTourHtml(cam.id)}">영상</button>
                    <button type="button" data-world-tour-list-share="${escapeWorldTourHtml(cam.id)}" title="공유 링크 복사" aria-label="${escapeWorldTourHtml(cam.title)} 공유 링크 복사">${SEARCH_VIDEO_SHARE_SVG}</button>
                </div>
            </article>
        `;
    }).join('');
}

function renderWorldTourListPanel(cams, selected) {
    sanitizeWorldTourListFilters(cams);
    const filteredCams = getWorldTourListFilteredCams(cams);
    const countryOptions = renderWorldTourListSelectOptions(
        getWorldTourListCountries(cams),
        state.worldTourListCountry,
        '모든 국가'
    );
    const externalOnly = state.worldTourListExcludeExternal;

    return `
        <div class="world-tour-list-overlay" data-world-tour-list-overlay>
            <aside class="world-tour-list-panel" role="dialog" aria-modal="true" aria-label="세계 CCTV 리스트">
                <div class="world-tour-list-head">
                    <div>
                        <span>WORLD CCTV LIST</span>
                        <strong>세계 관광 라이브 검색</strong>
                    </div>
                    <button type="button" class="world-tour-list-close" data-world-tour-list-close aria-label="리스트 닫기">×</button>
                </div>
                <label class="world-tour-list-search">
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none"
                        stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/>
                    </svg>
                    <input
                        type="search"
                        data-world-tour-list-search
                        value="${escapeWorldTourHtml(state.worldTourListSearch)}"
                        placeholder="국가, 도시, 영상명 검색"
                        autocomplete="off"
                    >
                </label>
                <div class="world-tour-list-filter-group">
                    <div class="world-tour-list-chip-row" aria-label="대륙/즐겨찾기 필터">
                        ${renderWorldTourListRegionChips(cams)}
                    </div>
                    <div class="world-tour-list-select-row">
                        <select data-world-tour-list-country aria-label="국가 필터">${countryOptions}</select>
                        <button
                            type="button"
                            class="world-tour-list-external-toggle ${externalOnly ? 'active' : ''}"
                            data-world-tour-list-external-toggle
                            aria-pressed="${externalOnly}"
                            aria-label="${externalOnly ? '원본사이트 영상 포함' : '원본사이트 영상 제외'}"
                            title="${externalOnly ? '원본사이트 영상 제외중 — 클릭하면 포함' : '원본사이트로만 재생되는 영상을 제외'}"
                        >
                            ${WORLD_TOUR_VIDEO_OFF_SVG}
                            <span>원본만${externalOnly ? ' 숨김' : ' 보기'}</span>
                        </button>
                    </div>
                </div>
                <div class="world-tour-list-count" data-world-tour-list-count>
                    ${filteredCams.length}개 영상${filteredCams.length > WORLD_TOUR_LIST_RENDER_LIMIT ? ` · 상위 ${WORLD_TOUR_LIST_RENDER_LIMIT}개 표시` : ''} · 선택 ${escapeWorldTourHtml(selected.title)}
                    ${state.worldTourAuditNote ? `<span class="world-tour-list-audit-note">${escapeWorldTourHtml(state.worldTourAuditNote)}</span>` : ''}
                </div>
                <div class="world-tour-list-results" data-world-tour-list-results>
                    ${renderWorldTourListItems(filteredCams, selected.id)}
                </div>
            </aside>
        </div>
    `;
}

function renderWorldTourModeSwitch(selected) {
    const videoLabel = '영상';
    return `
        <div class="world-tour-mode-switch" role="tablist" aria-label="관광 라이브 보기 방식">
            <button
                type="button"
                class="world-tour-mode-option ${state.worldTourViewMode === 'map' ? 'active' : ''}"
                data-world-tour-view="map"
                aria-selected="${state.worldTourViewMode === 'map'}"
            >지도</button>
            <button
                type="button"
                class="world-tour-mode-option ${state.worldTourViewMode === 'video' ? 'active' : ''}"
                data-world-tour-view="video"
                aria-selected="${state.worldTourViewMode === 'video'}"
            >${videoLabel}</button>
        </div>
    `;
}

function updateWorldTourHeaderSwitch(selected = null) {
    const switchEl = $('#world-tour-header-switch');
    if (!switchEl) return;
    const isWorldTour = document.body.classList.contains('world-tour-active');
    if (!isWorldTour || !selected) {
        switchEl.hidden = true;
        switchEl.innerHTML = '';
        return;
    }

    switchEl.hidden = false;
    switchEl.innerHTML = renderWorldTourModeSwitch(selected);
}

function normalizeWorldTourViewMode(viewMode) {
    return (viewMode === 'map' || viewMode === 'video') ? viewMode : 'list';
}

function switchWorldTourViewMode(viewMode) {
    const nextMode = normalizeWorldTourViewMode(viewMode);
    const list = getWorldTourHost();
    if (!list) return;
    const cardRail = list.querySelector('.world-tour-card-rail');
    const regionTabs = list.querySelector('.world-tour-region-tabs');
    renderWorldTourCams(state.selectedWorldTourId, {
        viewMode: nextMode,
        cardScrollLeft: cardRail?.scrollLeft ?? state.worldTourCardScrollLeft,
        regionScrollLeft: regionTabs?.scrollLeft ?? state.worldTourRegionScrollLeft,
        focusSelected: nextMode !== 'list'
    });
}

function renderWorldTourSections(cams, selectedId) {
    if (state.worldTourRegion !== 'All') {
        return `
            <section class="world-tour-region-section">
                <div class="world-tour-section-title">
                    <h4>${escapeWorldTourHtml(getWorldTourRegionLabel(state.worldTourRegion))}</h4>
                    <span>${cams.length} live cams</span>
                </div>
                <div class="world-tour-grid">
                    ${cams.map(cam => renderWorldTourCard(cam, selectedId)).join('')}
                </div>
            </section>
        `;
    }

    return WORLD_TOUR_REGIONS
        .filter(region => region !== 'All')
        .map(region => {
            const regionCams = cams.filter(cam => cam.region === region);
            if (!regionCams.length) return '';
            return `
                <section class="world-tour-region-section">
                    <div class="world-tour-section-title">
                        <h4>${escapeWorldTourHtml(getWorldTourRegionLabel(region))}</h4>
                        <span>${regionCams.length} live cams</span>
                    </div>
                    <div class="world-tour-grid">
                        ${regionCams.map(cam => renderWorldTourCard(cam, selectedId)).join('')}
                    </div>
                </section>
            `;
        }).join('');
}

function renderWorldTourBottomMenu(cams, visibleCams, selected) {
    const shareButton = `
        <button
            type="button"
            class="world-tour-open-btn world-tour-share-btn"
            data-world-tour-share="${escapeWorldTourHtml(selected.id)}"
            aria-label="공유 링크 복사"
            title="공유 링크 복사"
        >${SEARCH_VIDEO_SHARE_SVG}</button>
    `;
    const openLink = selected.sourceUrl
        ? `
            <a
                class="world-tour-open-btn"
                href="${escapeWorldTourHtml(selected.sourceUrl)}"
                target="_blank"
                rel="noopener"
                aria-label="원본 열기"
                title="원본 열기"
            >
                <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none"
                    stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
                    aria-hidden="true" focusable="false">
                    <path stroke="none" d="M0 0h24v24H0z" fill="none" />
                    <path d="M5 10a7 7 0 1 0 14 0a7 7 0 1 0 -14 0" />
                    <path d="M9 10a3 3 0 1 0 6 0a3 3 0 1 0 -6 0" />
                    <path d="M8 16l-2.091 3.486a1 1 0 0 0 .857 1.514h10.468a1 1 0 0 0 .857 -1.514l-2.091 -3.486" />
                </svg>
            </a>
        `
        : '';
    const selectedIndex = Math.max(0, visibleCams.findIndex(cam => cam.id === selected.id));
    const nearbyCams = getWorldTourNearbyCams(selected, visibleCams, 2);
    const previousCam = nearbyCams[1] || (visibleCams.length
        ? visibleCams[(selectedIndex - 1 + visibleCams.length) % visibleCams.length]
        : null);
    const nextCam = nearbyCams[0] || (visibleCams.length
        ? visibleCams[(selectedIndex + 1) % visibleCams.length]
        : null);
    const railCams = getWorldTourRailCams(visibleCams, selected.id);

    return `
        <section class="world-tour-bottom-menu" aria-label="세계 관광 라이브 선택 메뉴">
            <div class="world-tour-selected-summary">
                <span class="world-tour-kicker">${escapeWorldTourHtml(getWorldTourRegionLabel(selected.region))} live cam</span>
                <div class="world-tour-title-row">
                    <h3>${escapeWorldTourHtml(selected.title)}</h3>
                    ${renderWorldTourFavoriteButton(selected, 'summary')}
                    <div class="world-tour-title-nav" aria-label="인근 관광 라이브 이동">
                        <button
                            type="button"
                            class="world-tour-title-nav-btn"
                            data-world-tour-neighbor="${escapeWorldTourHtml(previousCam?.id || selected.id)}"
                            aria-label="이전 관광 라이브"
                        >${WORLD_TOUR_CHEVRON_LEFT_SVG}</button>
                        <button
                            type="button"
                            class="world-tour-title-nav-btn"
                            data-world-tour-neighbor="${escapeWorldTourHtml(nextCam?.id || selected.id)}"
                            aria-label="다음 관광 라이브"
                        >${WORLD_TOUR_CHEVRON_RIGHT_SVG}</button>
                    </div>
                </div>
                <p>${escapeWorldTourHtml(selected.subtitle || `${selected.city}, ${selected.country}`)}</p>
                ${renderWorldTourHashTags(selected)}
                <div class="world-tour-actions">
                    ${renderWorldTourModeSwitch(selected)}
                    ${shareButton}
                    ${openLink}
                </div>
            </div>
            <div class="world-tour-bottom-main">
                ${renderWorldTourRegionControls(cams)}
                <div class="world-tour-card-rail" aria-label="선택 가능한 세계 관광 라이브">
                    ${railCams.length
                        ? railCams.map(cam => renderWorldTourCard(cam, selected.id)).join('')
                        : '<div class="world-tour-empty-favorites">아직 즐겨찾기한 세계 영상이 없습니다.</div>'}
                </div>
            </div>
        </section>
    `;
}

function renderWorldTourVideoHero(selected) {
    const isPlayable = canPlayWorldTourInApp(selected);
    const embedUrl = getWorldTourEmbedUrl(selected);
    const sourceLabel = getWorldTourSourceLabel(selected);
    const isDirectVideo = isWorldTourHlsUrl(embedUrl) || isWorldTourDirectVideoUrl(embedUrl);
    const snapshotUrl = !embedUrl ? (selected.snapshotUrl || '') : '';

    let mediaHtml;
    if (!isPlayable) {
        const playbackStatus = String(selected?.playbackStatus || '').toLowerCase();
        const isTemporaryOutage = !selected?.sourceOnly &&
            (['unavailable', 'source-only'].includes(playbackStatus) || selected?.sourceOnlyReason);

        const title = isTemporaryOutage ? '⚠️ 임시 점검 중' : '외부 원본 사이트 제공 영상';
        const msg = isTemporaryOutage
            ? '현재 해당 스트림에 일시적인 연결 장애가 발생했습니다.<br>우측 상단의 나침반 버튼 또는 아래 링크를 통해 원본 사이트에서 직접 확인하실 수 있습니다.'
            : '해당 채널은 외부 원본 사이트에서 직접 시청하실 수 있습니다.';

        const actionBtn = selected.sourceUrl
            ? `<a class="world-tour-action-btn" href="${escapeWorldTourHtml(selected.sourceUrl)}" target="_blank" rel="noopener">원본 사이트에서 시청</a>`
            : '';

        mediaHtml = `
            <div class="world-tour-video world-tour-outage-hero">
                <div class="world-tour-outage-content">
                    <div class="world-tour-outage-title">${title}</div>
                    <div class="world-tour-outage-text">${msg}</div>
                    ${actionBtn}
                </div>
            </div>`;
    } else if (embedUrl && isDirectVideo) {
        mediaHtml = `
            <div class="world-tour-video">
                <video
                    class="world-tour-direct-video"
                    data-world-tour-stream="${escapeWorldTourHtml(embedUrl)}"
                    data-world-tour-title="${escapeWorldTourHtml(selected.title)}"
                    poster="${escapeWorldTourHtml(selected.thumbnailUrl || selected.snapshotUrl || '')}"
                    preload="metadata"
                    autoplay muted playsinline controls
                ></video>
                <div class="world-tour-video-loading">
                    <div class="world-tour-spinner"></div>
                    <div class="world-tour-loading-text">영상을 불러오는 중...</div>
                </div>
            </div>`;
    } else if (embedUrl) {
        mediaHtml = `
            <div class="world-tour-video world-tour-iframe-container">
                <iframe
                    src="${escapeWorldTourHtml(embedUrl)}"
                    data-world-tour-youtube="${selected?.videoId ? escapeWorldTourHtml(selected.videoId) : ''}"
                    title="${escapeWorldTourHtml(selected.title)}"
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                    allowfullscreen
                ></iframe>
                <div class="world-tour-video-loading">
                    <div class="world-tour-spinner"></div>
                    <div class="world-tour-loading-text">영상을 불러오는 중...</div>
                </div>
            </div>`;
    } else if (snapshotUrl) {

        // In-app snapshot playback for sources without an embeddable player
        // (HK Traffic, USGS VolcView, Panomax, Roundshot). The image auto-
        // refreshes via initWorldTourSnapshotRefresh after the DOM mounts.
        const refreshMs = getWorldTourSnapshotRefreshMs(selected);
        mediaHtml = `
            <div class="world-tour-video world-tour-snapshot-hero">
                <img
                    class="world-tour-snapshot-img"
                    src="${escapeWorldTourHtml(snapshotUrl)}"
                    alt="${escapeWorldTourHtml(selected.title)} 실시간 스냅샷"
                    data-world-tour-snapshot="${escapeWorldTourHtml(snapshotUrl)}"
                    data-world-tour-snapshot-refresh="${refreshMs}"
                    loading="eager"
                    decoding="async"
                    data-lds-blur
                />
                <div class="world-tour-snapshot-overlay">
                    <span class="world-tour-snapshot-badge">${escapeWorldTourHtml(sourceLabel)} 정지 스냅샷</span>
                    ${refreshMs > 0 ? `<span class="world-tour-snapshot-meta">동영상 스트림 없음 · ${Math.round(refreshMs / 1000)}초마다 새 이미지 확인</span>` : '<span class="world-tour-snapshot-meta">동영상 스트림 없음 · 최신 캡처 이미지</span>'}
                </div>
            </div>`;
    } else {
        mediaHtml = `
            <div class="world-tour-video world-tour-external-preview">
                ${selected.thumbnailUrl ? `<img src="${escapeWorldTourHtml(selected.thumbnailUrl)}" alt="${escapeWorldTourHtml(selected.title)} preview" loading="lazy" data-lds-blur>` : ''}
                <div class="world-tour-external-copy">
                    <span>${escapeWorldTourHtml(sourceLabel)} 공식 플레이어</span>
                    <strong>이 영상은 원본 사이트에서 안정적으로 재생됩니다.</strong>
                    <a href="${escapeWorldTourHtml(selected.sourceUrl)}" target="_blank" rel="noopener">원본에서 보기</a>
                </div>
            </div>`;
    }

    return `<section class="world-tour-hero">${mediaHtml}</section>`;
}

// Auto-refreshes the snapshot img every N ms. Adds a cache-busting query
// param so the browser doesn't serve a stale cached copy. Cleans up its
// interval when the element is removed.
let _worldTourSnapshotTimers = new WeakMap();
function initWorldTourSnapshotRefresh() {
    document.querySelectorAll('.world-tour-snapshot-img[data-world-tour-snapshot]').forEach(img => {
        // De-dupe — avoid stacking intervals when re-render happens.
        const prev = _worldTourSnapshotTimers.get(img);
        if (prev) {
            clearInterval(prev);
            _worldTourSnapshotTimers.delete(img);
        }
        const refreshMs = Number(img.dataset.worldTourSnapshotRefresh || 0);
        if (!refreshMs || refreshMs < 5000) return; // skip static-image sources
        const baseUrl = img.dataset.worldTourSnapshot;
        if (!baseUrl) return;
        const timer = setInterval(() => {
            if (!img.isConnected) {
                clearInterval(timer);
                _worldTourSnapshotTimers.delete(img);
                return;
            }
            if (document.hidden) return; // pause when tab not visible
            const sep = baseUrl.includes('?') ? '&' : '?';
            img.src = `${baseUrl}${sep}_=${Date.now()}`;
        }, refreshMs);
        _worldTourSnapshotTimers.set(img, timer);
    });
}

function renderWorldTourMapHero(selected, visibleCams) {
    return `
        <section class="world-tour-map-stage" aria-label="세계 관광 라이브 지도">
            <div class="world-tour-map-wrap">
                <div id="world-tour-map" class="world-tour-map" aria-label="${escapeWorldTourHtml(selected.title)} 주변 관광 라이브 지도">
                    <div class="world-tour-map-loading">OpenStreetMap 지도를 불러오는 중...</div>
                </div>
            </div>
        </section>
    `;
}

function createWorldTourMarkerPopup(cam) {
    const sourceOnly = !canPlayWorldTourInApp(cam);
    const primaryLabel = sourceOnly ? '원본' : '영상';
    const primaryClass = sourceOnly ? ' world-tour-marker-video-btn-source-only' : '';
    const popup = document.createElement('div');
    popup.className = 'world-tour-marker-popup';
    popup.innerHTML = `
        <strong>${escapeWorldTourHtml(cam.title)}</strong>
        <span>${escapeWorldTourHtml(cam.city)} · ${escapeWorldTourHtml(getWorldTourCountryLabel(cam.country))}</span>
        <div class="world-tour-marker-popup-actions">
            <button type="button" class="world-tour-marker-video-btn${primaryClass}">${primaryLabel}</button>
            <button type="button" class="world-tour-marker-share-btn">공유</button>
        </div>
    `;

    popup.querySelector('.world-tour-marker-video-btn')?.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (sourceOnly && cam.sourceUrl) {
            const opened = window.open(cam.sourceUrl, '_blank', 'noopener,noreferrer');
            if (!opened) window.location.href = cam.sourceUrl;
            return;
        }
        renderWorldTourCams(cam.id, {
            viewMode: 'video',
            focusSelected: true,
            listScrollToSelected: true
        });
    });

    popup.querySelector('.world-tour-marker-share-btn')?.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        copyWorldTourShareLink(cam, { viewMode: 'video' });
    });

    return popup;
}

function enableHorizontalDragScroll(scroller, onScroll) {
    if (!scroller || scroller.dataset.dragScrollBound === 'true') return;
    scroller.dataset.dragScrollBound = 'true';

    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let startScrollLeft = 0;
    let didDrag = false;
    let suppressClick = false;
    const dragThreshold = 5;

    const finishDrag = event => {
        if (pointerId === null || event.pointerId !== pointerId) return;
        if (didDrag) {
            suppressClick = true;
            window.setTimeout(() => { suppressClick = false; }, 0);
        }
        scroller.classList.remove('is-dragging');
        try {
            scroller.releasePointerCapture?.(pointerId);
        } catch (error) {
            // Pointer capture can already be released by the browser.
        }
        pointerId = null;
        didDrag = false;
    };

    scroller.addEventListener('pointerdown', event => {
        if (event.button !== 0 || event.pointerType === 'touch') return;
        pointerId = event.pointerId;
        startX = event.clientX;
        startY = event.clientY;
        startScrollLeft = scroller.scrollLeft;
        didDrag = false;
    });

    scroller.addEventListener('pointermove', event => {
        if (pointerId === null || event.pointerId !== pointerId) return;
        const deltaX = event.clientX - startX;
        const deltaY = event.clientY - startY;
        if (!didDrag && Math.abs(deltaX) > dragThreshold && Math.abs(deltaX) >= Math.abs(deltaY)) {
            didDrag = true;
            scroller.classList.add('is-dragging');
            try {
                scroller.setPointerCapture?.(pointerId);
            } catch (error) {
                // Non-fatal: drag still works while the pointer stays inside.
            }
        }
        if (!didDrag) return;
        event.preventDefault();
        scroller.scrollLeft = startScrollLeft - deltaX;
        onScroll?.(scroller.scrollLeft);
    });

    scroller.addEventListener('pointerup', finishDrag);
    scroller.addEventListener('pointercancel', finishDrag);
    scroller.addEventListener('lostpointercapture', finishDrag);
    scroller.addEventListener('click', event => {
        if (!suppressClick) return;
        event.preventDefault();
        event.stopImmediatePropagation();
    }, true);

    // Convert vertical mouse-wheel scroll into horizontal scroll so users on
    // a standard wheel mouse (without a trackpad) can also browse the chips.
    scroller.addEventListener('wheel', event => {
        if (event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
        const maxScroll = scroller.scrollWidth - scroller.clientWidth;
        if (maxScroll <= 0) return;
        const current = scroller.scrollLeft;
        // Stop scroll bleed-through to the page only when we'll actually move.
        const headroom = event.deltaY > 0 ? maxScroll - current : current;
        if (headroom <= 0) return;
        event.preventDefault();
        scroller.scrollLeft = current + event.deltaY;
        onScroll?.(scroller.scrollLeft);
    }, { passive: false });
}

function enableWorldTourVideoPan(root = document) {
    root.querySelectorAll?.('.world-tour-video').forEach(container => {
        if (container.dataset.worldTourPanBound === '1') return;
        // Embed players (YouTube, provider iframes) own their pointer events.
        // Cropping/panning them would set pointer-events:none on the player and
        // swallow every tap on 건너뛰기 / 재생 / controls, so only native
        // <video> heroes are pan-enabled.
        if (container.classList.contains('world-tour-iframe-container')) return;
        container.dataset.worldTourPanBound = '1';

        let pointerId = null;
        let startX = 0;
        let startY = 0;
        let startPan = 0;
        let panX = Number(container.dataset.worldTourPanX || 0);
        let maxPan = 0;
        let didPan = false;
        const dragThreshold = 5;

        const applyPan = nextPan => {
            panX = Math.max(-maxPan, Math.min(maxPan, nextPan));
            container.dataset.worldTourPanX = String(panX);
            container.style.setProperty('--world-tour-pan-x', `${panX}px`);
            const position = maxPan > 0
                ? Math.max(0, Math.min(100, 50 - (panX / maxPan) * 50))
                : 50;
            container.style.setProperty('--world-tour-object-position', `${position}% center`);
        };

        const refreshMetrics = () => {
            const rect = container.getBoundingClientRect();
            container.style.setProperty('--world-tour-frame-height', `${Math.max(0, rect.height)}px`);
            // Only a direct <video> is cover-cropped; iframe containers fit the
            // player exactly and never become pannable (see CSS comment).
            const isEmbed = container.classList.contains('world-tour-iframe-container');
            maxPan = isEmbed ? 0 : Math.max(0, ((rect.height * 16 / 9) - rect.width) / 2);
            container.classList.toggle('is-pannable', maxPan > 8);
            applyPan(panX);
        };

        const finishPan = event => {
            if (pointerId === null || (event?.pointerId != null && event.pointerId !== pointerId)) return;
            container.classList.remove('is-panning');
            try {
                container.releasePointerCapture?.(pointerId);
            } catch (error) {
                // Pointer capture may already be released by the browser.
            }
            pointerId = null;
            didPan = false;
        };

        container.addEventListener('pointerdown', event => {
            if (event.target.closest('.world-tour-alternative-suggestions')) return;
            if (event.button !== 0 && event.pointerType !== 'touch') return;
            refreshMetrics();
            if (maxPan <= 8) return;
            pointerId = event.pointerId;
            startX = event.clientX;
            startY = event.clientY;
            startPan = panX;
            didPan = false;
            try {
                container.setPointerCapture?.(pointerId);
            } catch (error) {
                // Non-fatal: dragging still works while the pointer remains in bounds.
            }
        });

        container.addEventListener('pointermove', event => {
            if (pointerId === null || event.pointerId !== pointerId) return;
            const deltaX = event.clientX - startX;
            const deltaY = event.clientY - startY;
            if (!didPan && Math.abs(deltaX) > dragThreshold && Math.abs(deltaX) >= Math.abs(deltaY)) {
                didPan = true;
                container.classList.add('is-panning');
            }
            if (!didPan) return;
            event.preventDefault();
            applyPan(startPan + deltaX);
        });

        container.addEventListener('pointerup', finishPan);
        container.addEventListener('pointercancel', finishPan);
        container.addEventListener('lostpointercapture', finishPan);
        window.addEventListener('resize', refreshMetrics, { passive: true });
        requestAnimationFrame(refreshMetrics);
    });
}

function cleanupWorldTourVideoPlayers(root = document) {
    root.querySelectorAll?.('.world-tour-direct-video').forEach(video => {
        if (video.hls) {
            video.hls.destroy();
            video.hls = null;
        }
        video.pause();
        video.removeAttribute('src');
        video.load();
    });
}

function getNearbyDistanceText(cam1, cam2) {
    if (!cam1 || !cam2 || !cam1.lat || !cam1.lng || !cam2.lat || !cam2.lng) return '인근';
    const R = 6371; // Earth radius in km
    const dLat = (cam2.lat - cam1.lat) * Math.PI / 180;
    const dLng = (cam2.lng - cam1.lng) * Math.PI / 180;
    const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
              Math.cos(cam1.lat * Math.PI / 180) * Math.cos(cam2.lat * Math.PI / 180) *
              Math.sin(dLng/2) * Math.sin(dLng/2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    const d = R * c;
    return d < 1 ? `${Math.round(d * 1000)}m` : `${d.toFixed(1)}km`;
}

function getProbeTimeoutForCam(cam) {
    if (!cam) return 2000;
    const region = cam.region || '';
    switch (region) {
        case 'Asia': return 1500;
        case 'Europe': return 2500;
        case 'North America': return 2000;
        case 'South America': return 3000;
        case 'Oceania': return 2500;
        case 'Africa': return 3500;
        default: return 2000;
    }
}

const _worldTourProbeCache = new Map();
const PROBE_CACHE_TTL_MS = 5 * 60 * 1000;

async function probeWorldTourStreamLive(cam, timeoutMs = null) {
    if (!cam || !cam.id) return false;
    const cached = _worldTourProbeCache.get(cam.id);
    if (cached && (Date.now() - cached.ts < PROBE_CACHE_TTL_MS)) {
        return cached.result;
    }
    const result = await _probeWorldTourStreamLiveInternal(cam, timeoutMs);
    _worldTourProbeCache.set(cam.id, { result, ts: Date.now() });
    return result;
}

async function _probeWorldTourStreamLiveInternal(cam, timeoutMs = null) {
    const finalTimeout = (timeoutMs === null || timeoutMs === 1000) ? getProbeTimeoutForCam(cam) : timeoutMs;
    const embedUrl = getWorldTourEmbedUrl(cam);
    let streamUrl = isWorldTourHlsUrl(embedUrl) || isWorldTourDirectVideoUrl(embedUrl) ? embedUrl : (cam.playUrl || embedUrl);

    if (!streamUrl) return false;

    // A cross-origin fetch of a YouTube iframe with `no-cors` only proves that
    // the host answered. It cannot tell us whether the video is private,
    // deleted, region restricted, or embed-disabled. The real player check is
    // performed by the IFrame API after the iframe is mounted.
    if (cam.videoId || /(?:youtube\.com|youtu\.be)/i.test(streamUrl)) return true;

    // Special case: scrape dynamic corolive stream URLs
    if (streamUrl.includes('corolive.nz')) {
        try {
            const proxiedEmbed = proxyWithOracle(streamUrl);
            const res = await fetch(proxiedEmbed);
            const text = await res.text();
            const match = text.match(/source:\s*['"](https?:\/\/[^'"]+\.m3u8)['"]/i);
            if (match && match[1]) {
                streamUrl = match[1];
            } else {
                return false;
            }
        } catch (e) {
            return false;
        }
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), finalTimeout);

    try {
        if (cam.videoId) {
            try {
                const oembedTarget = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${cam.videoId}&format=json`;
                const proxied = `https://158.179.194.163.sslip.io/proxy?url=${encodeURIComponent(oembedTarget)}`;
                const response = await fetch(proxied, { signal: controller.signal });
                clearTimeout(timeoutId);
                return response.ok;
            } catch (_) {
                clearTimeout(timeoutId);
                // A failed probe must not be promoted as a recovery option.
                // The normal iframe can still be loaded by the user, but the
                // outage picker should only offer positively verified streams.
                return false;
            }
        } else if (streamUrl.includes('.m3u8') || streamUrl.includes('.mp4')) {
            // Use oracle proxy for reliable client-side probing without CORS blocks
            const proxiedStream = proxyWithOracle(streamUrl);
            const response = await fetch(proxiedStream, {
                method: 'GET',
                headers: {
                    'Accept': 'video/*,application/vnd.apple.mpegurl,application/octet-stream,*/*',
                    'Range': 'bytes=0-4095'
                },
                signal: controller.signal
            });
            clearTimeout(timeoutId);
            return response.ok;
        } else {
            // General website / YouTube embeds - use no-cors to test host responsiveness
            await fetch(streamUrl, {
                method: 'GET',
                mode: 'no-cors',
                signal: controller.signal
            });
            clearTimeout(timeoutId);
            return true;
        }
    } catch (err) {
        clearTimeout(timeoutId);
        return false;
    }
}

async function showOutageAlternativeSuggestions(container, selectedCam) {
    if (!container || !selectedCam) return;

    // If container is a video element, use its parent wrapper. Otherwise, use it directly.
    const wrapper = container.tagName === 'VIDEO' ? container.parentElement : container;
    if (!wrapper || wrapper.querySelector('.world-tour-alternative-suggestions')) return;

    const cams = (state.worldTourCams && state.worldTourCams.items)
        || (Array.isArray(state.worldTourCams) ? state.worldTourCams : []);
    if (!cams.length) return;

    let candidates = cams.filter(c =>
        c.id !== selectedCam.id &&
        c.playbackStatus === 'verified' &&
        !c.sourceOnly &&
        !c.sourceOnlyReason
    );
    if (!candidates.length) return;

    // Fetch nearest 6 candidates to probe in parallel for maximum speed
    const nearestCandidates = getWorldTourNearbyCams(selectedCam, candidates, 6);
    if (!nearestCandidates.length) return;

    const probePromises = nearestCandidates.map(async (cam) => {
        const ok = await probeWorldTourStreamLive(cam);
        return { cam, ok };
    });

    const probeResults = await Promise.all(probePromises);
    let verifiedNearby = probeResults.filter(r => r.ok).map(r => r.cam).slice(0, 3);

    // Never present an unprobed URL as a recovery option. A shorter, empty
    // suggestion list is safer than sending the user to another dead stream.
    if (!verifiedNearby.length) return;

    const suggestionsBox = document.createElement('div');
    suggestionsBox.className = 'world-tour-alternative-suggestions';

    let html = `
        <div class="world-tour-suggestion-header">근처의 추천 라이브 카메라</div>
        <div class="world-tour-suggestion-list">
    `;

    verifiedNearby.forEach(cam => {
        const title = escapeWorldTourHtml(cam.title);
        const distText = getNearbyDistanceText(selectedCam, cam);
        html += `
            <button type="button" class="world-tour-suggestion-btn" data-suggestion-id="${escapeWorldTourHtml(cam.id)}">
                <span class="suggestion-title">${title}</span>
                <span class="suggestion-dist">${distText}</span>
            </button>
        `;
    });

    html += `</div>`;
    suggestionsBox.innerHTML = html;

    suggestionsBox.querySelectorAll('.world-tour-suggestion-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const targetId = btn.dataset.suggestionId;
            const targetCam = cams.find(c => c.id === targetId);
            if (targetCam) {
                // Clear any active search query and set region so the recommended cam is visible in results
                state.worldTourListSearch = '';
                state.worldTourRegion = targetCam.region || 'All';
                state.worldTourListCountry = 'All';

                renderWorldTourCams(targetId, {
                    viewMode: 'video',
                    focusSelected: true,
                    listScrollToSelected: true
                });
            }
        });
    });

    // Reset error loading state label if it exists
    const loading = wrapper.querySelector('.world-tour-video-loading');
    if (loading) {
        loading.innerHTML = '영상을 재생할 수 없습니다.<br>아래 추천 카메라로 이동해 보세요.';
    }

    wrapper.appendChild(suggestionsBox);
}

let _youtubeMessageListenerAttached = false;
function attachYouTubePlayerMessageListener() {
    if (_youtubeMessageListenerAttached || typeof window === 'undefined') return;
    _youtubeMessageListenerAttached = true;

    window.addEventListener('message', event => {
        if (!event.origin || (!event.origin.includes('youtube.com') && !event.origin.includes('youtube-nocookie.com'))) return;
        try {
            const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
            const isError = data?.event === 'onError' || (data?.info && typeof data.info === 'number' && [2, 5, 100, 101, 150].includes(data.info));
            if (isError) {
                const iframe = document.querySelector('.world-tour-iframe-container iframe');
                const selected = state.worldTourCams?.find(c => c.id === state.selectedWorldTourId);
                if (iframe && selected) {
                    console.warn(`[WorldTour] YouTube player reported onError ${data?.info} for ${selected.title}`);
                    const parent = iframe.parentElement;
                    if (parent && !parent.classList.contains('world-tour-outage-hero')) {
                        parent.innerHTML = `
                            <div class="world-tour-outage-content">
                                <div class="world-tour-outage-title">⚠️ 원본 영상 재생 불가</div>
                                <div class="world-tour-outage-text">해당 유튜브 라이브 영상이 비공개 처리되었거나 일시적으로 송출이 중단되었습니다.<br>아래 추천 카메라 또는 원본 사이트에서 확인하실 수 있습니다.</div>
                                <a class="world-tour-action-btn" href="${escapeWorldTourHtml(selected.sourceUrl || '#')}" target="_blank" rel="noopener">원본 사이트 확인</a>
                            </div>
                        `;
                        parent.classList.add('world-tour-outage-hero');
                        showOutageAlternativeSuggestions(parent, selected);
                    }
                }
            }
        } catch (_) {}
    });
}

function initWorldTourVideoPlayback() {
    attachYouTubePlayerMessageListener();
    const iframe = document.querySelector('.world-tour-iframe-container iframe');
    if (iframe) {
        const loading = iframe.parentElement.querySelector('.world-tour-video-loading');
        iframe.addEventListener('load', () => {
            loading?.classList.add('hidden');
        });

        const videoId = iframe.dataset.worldTourYoutube;
        if (videoId) {
            attachWorldTourYouTubePlayer(iframe, videoId);
        }

        // Provider embeds keep their own player inside the iframe. The old
        // no-cors "probe" replaced a perfectly working player with the
        // "임시 점검 중" screen whenever the host took longer than 2.5s (or
        // refused a cross-origin fetch) — the single biggest reason global
        // cameras looked dead. Let the provider render its own state; the
        // catalog's deep audit already removes embeds that cannot play.
        // YouTube errors are surfaced by the IFrame API handler above.

        // 8 seconds absolute timeout fallback in case of load event issues
        setTimeout(() => {
            loading?.classList.add('hidden');
        }, 8000);
    }

    const video = document.querySelector('.world-tour-direct-video');
    if (!video) return;

    const streamUrl = video.dataset.worldTourStream;
    if (!streamUrl) return;

    const selected = state.worldTourCams?.find(c => c.id === state.selectedWorldTourId);
    const loading = video.parentElement?.querySelector('.world-tour-video-loading');

    if (selected) {
        initVideoQualityTelemetry(null, selected, video);
    }

    const markReady = () => {
        video.classList.add('is-ready');
        loading?.classList.add('hidden');
        if (selected) recordVideoQualitySuccess(video, selected);
    };
    const playSafely = () => video.play().then(markReady).catch(() => markReady());

    const triggerOutageSuggestions = (reason = 'playback_error') => {
        if (loading) {
            loading.classList.add('is-error');
            loading.innerHTML = '영상을 재생할 수 없습니다.<br>근처의 정상 송출 추천 카메라를 검색 중...';
        }
        if (selected) recordVideoQualityFailure(video, selected, reason);
        showOutageAlternativeSuggestions(video, selected);
    };

    video.addEventListener('error', () => triggerOutageSuggestions('video_element_error'));

    if (isWorldTourHlsUrl(streamUrl)) {
        const startWorldTourHls = () => {
            const Hls = window.Hls;
            const hls = new Hls({
                enableWorker: true,
                lowLatencyMode: true,
                capLevelToPlayerSize: true,
                maxBufferLength: 20,
                maxMaxBufferLength: 45,
                maxBufferSize: 20 * 1000 * 1000,
                backBufferLength: 0,
                manifestLoadingTimeOut: 12000,
                levelLoadingTimeOut: 12000,
                fragLoadingTimeOut: 16000,
                manifestLoadingMaxRetry: 3,
                levelLoadingMaxRetry: 3,
                fragLoadingMaxRetry: 3,
                fragLoadingRetryDelay: 700,
                fragLoadingMaxRetryTimeout: 6000,
                abrEwmaDefaultEstimate: _lastKnownBandwidth || 1500000,
            });
            hls.on(Hls.Events.FRAG_LOADED, function () {
                if (hls.bandwidthEstimate > 0) {
                    _lastKnownBandwidth = hls.bandwidthEstimate;
                }
            });
            hls.on(Hls.Events.MANIFEST_PARSED, playSafely);
            hls.on(Hls.Events.ERROR, (event, data) => {
                if (!data?.fatal) return;
                if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                    switchActiveOracle();
                }
                triggerOutageSuggestions(data.details || 'hls_fatal_error');
                if (data.type === Hls.ErrorTypes.MEDIA_ERROR && typeof hls.recoverMediaError === 'function') {
                    hls.recoverMediaError();
                    return;
                }
                hls.destroy();
            });
            hls.attachMedia(video);
            hls.loadSource(streamUrl);
            video.hls = hls;
        };
        const playNativeHls = () => {
            video.src = streamUrl;
            video.addEventListener('loadedmetadata', playSafely, { once: true });
        };
        if (window.Hls && window.Hls.isSupported()) {
            startWorldTourHls();
            return;
        }
        // hls.js 는 첫 화면에서 빼고, 이 재생이 실제로 시작될 때만 불러온다(app.js 의 ensureHls).
        if (video.canPlayType('application/vnd.apple.mpegurl')) {
            playNativeHls();
            return;
        }
        if (typeof window.__cctvEnsureHls === 'function') {
            window.__cctvEnsureHls()
                .then(() => {
                    if (!video.isConnected) return;
                    if (window.Hls && window.Hls.isSupported()) startWorldTourHls();
                    else playNativeHls();
                })
                .catch(playNativeHls);
            return;
        }
    }

    video.src = streamUrl;
    video.addEventListener('loadedmetadata', playSafely, { once: true });
}

function loadWorldTourYouTubeApi() {
    if (window.YT?.Player) return Promise.resolve(window.YT);
    if (youtubeApiPromise) return youtubeApiPromise;
    youtubeApiPromise = new Promise((resolve, reject) => {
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
    return youtubeApiPromise;
}

function showWorldTourYouTubeError(iframe, videoId, errorCode) {
    const selected = state.worldTourCams?.find(cam => cam.id === state.selectedWorldTourId);
    if (!selected || selected.videoId !== videoId || !iframe.isConnected) return;
    const parent = iframe.parentElement;
    if (!parent || parent.classList.contains('world-tour-outage-hero')) return;
    const reason = {
        2: '영상 주소가 올바르지 않습니다.',
        5: '브라우저에서 HTML5 재생을 지원하지 않습니다.',
        100: '영상이 삭제되었거나 비공개입니다.',
        101: '제공자가 외부 사이트 재생을 허용하지 않았습니다.',
        150: '제공자가 외부 사이트 재생을 허용하지 않았습니다.',
        153: 'YouTube가 이 환경의 재생 요청을 거부했습니다.'
    }[Number(errorCode)] || 'YouTube 플레이어에서 재생할 수 없습니다.';
    parent.innerHTML = `
        <div class="world-tour-outage-content">
            <div class="world-tour-outage-title">⚠️ YouTube 재생 불가</div>
            <div class="world-tour-outage-text">${escapeWorldTourHtml(reason)}<br>주변의 다른 영상을 바로 추천합니다.</div>
            ${selected.sourceUrl ? `<a class="world-tour-action-btn" href="${escapeWorldTourHtml(selected.sourceUrl)}" target="_blank" rel="noopener">YouTube에서 보기</a>` : ''}
        </div>`;
    parent.classList.add('world-tour-outage-hero');
    showOutageAlternativeSuggestions(parent, selected);
}

function attachWorldTourYouTubePlayer(iframe, videoId) {
    loadWorldTourYouTubeApi().then(YT => {
        if (!iframe.isConnected || !YT?.Player) return;
        new YT.Player(iframe, {
            events: {
                onError: event => showWorldTourYouTubeError(iframe, videoId, event.data)
            }
        });
    }).catch(() => {
        // API load failure is not proof that the video is unavailable. Keep
        // the iframe visible and let YouTube's own player surface the error.
    });
}


function bindWorldTourListPanel(root, cams, selected) {
    const overlay = root.querySelector('[data-world-tour-list-overlay]');
    const panel = root.querySelector('.world-tour-list-panel');
    if (!overlay || !panel) return;

    const shell = root.querySelector('.world-tour-shell');

    // Whenever the list panel is mounted, drop the overlay blur/dim and
    // hide the bottom menu so the user sees the live map/video on the
    // left while exploring results. The class disappears with the
    // panel on the next re-render.
    overlay.classList.add('is-searching');
    if (shell) shell.classList.add('is-searching');
    if (typeof worldTourLeafletMap !== 'undefined' && worldTourLeafletMap?.invalidateSize) {
        requestAnimationFrame(() => {
            try { worldTourLeafletMap.invalidateSize(false); } catch (e) { /* map gone */ }
        });
    }

    const rerenderWithList = (selectedId = state.selectedWorldTourId, extraOptions = {}) => {
        const cardRail = root.querySelector('.world-tour-card-rail');
        const regionTabs = root.querySelector('.world-tour-region-tabs');
        renderWorldTourCams(selectedId, {
            viewMode: state.worldTourViewMode,
            cardScrollLeft: cardRail?.scrollLeft ?? state.worldTourCardScrollLeft,
            regionScrollLeft: regionTabs?.scrollLeft ?? state.worldTourRegionScrollLeft,
            ...extraOptions
        });
    };

    const refreshResults = () => {
        const results = panel.querySelector('[data-world-tour-list-results]');
        const count = panel.querySelector('[data-world-tour-list-count]');
        const filtered = getWorldTourListFilteredCams(cams);
        if (count) {
            count.textContent = `${filtered.length}개 영상 · 선택 ${selected.title}`;
        }
        if (results) {
            results.innerHTML = renderWorldTourListItems(filtered, state.selectedWorldTourId);
            requestAnimationFrame(() => scrollWorldTourListToSelected(results, state.selectedWorldTourId, { center: false }));
        }
    };

    // Sync the active state of the region chips (Favorite / All / region)
    // without a full re-render — needed when search auto-switches to 'All'.
    const refreshRegionChips = () => {
        panel.querySelectorAll('[data-world-tour-list-region]').forEach(chip => {
            const region = chip.dataset.worldTourListRegion || 'All';
            chip.classList.toggle('active', region === state.worldTourListRegion);
        });
    };

    // Intentionally NOT closing the panel on overlay click — the overlay
    // covers the entire viewport, and the user wants the left side (map +
    // markers + card rail) to stay fully interactive while the right
    // panel is open. To dismiss the panel use the × close button in the
    // panel header (or the list-toggle button in the bottom menu).
    // Pointer-events: none on the overlay (set in CSS for is-searching)
    // means clicks pass through to the underlying map / cards anyway.

    const searchInput = panel.querySelector('[data-world-tour-list-search]');
    searchInput?.addEventListener('input', event => {
        state.worldTourListSearch = event.target.value;
        // Any active typing should force results to come from the full
        // dataset so users aren't accidentally filtered out by a region
        // tab they forgot was active. We don't full-rerender to avoid
        // losing the input focus / cursor position.
        if (state.worldTourListSearch && state.worldTourListRegion !== 'All') {
            state.worldTourListRegion = 'All';
            refreshRegionChips();
        }
        refreshResults();
    });

    panel.querySelector('[data-world-tour-list-country]')?.addEventListener('change', event => {
        state.worldTourListCountry = event.target.value;
        state.worldTourRegion = state.worldTourListRegion || state.worldTourRegion || 'All';
        rerenderWithList();
    });

    panel.querySelector('[data-world-tour-list-external-toggle]')?.addEventListener('click', event => {
        event.preventDefault();
        state.worldTourListExcludeExternal = !state.worldTourListExcludeExternal;
        rerenderWithList();
    });

    const listChipRow = panel.querySelector('.world-tour-list-chip-row');
    enableHorizontalDragScroll(listChipRow);

    panel.addEventListener('click', event => {
        const closeButton = event.target.closest('[data-world-tour-list-close]');
        if (closeButton) {
            state.worldTourListOpen = false;
            rerenderWithList(state.selectedWorldTourId, { focusSelected: true });
            return;
        }

        const regionButton = event.target.closest('[data-world-tour-list-region]');
        if (regionButton) {
            state.worldTourListRegion = regionButton.dataset.worldTourListRegion || 'All';
            state.worldTourListCountry = 'All';
            state.worldTourListSource = 'All';
            // A region click is an explicit user action — clear any
            // active search so the user sees the new region's results.
            state.worldTourListSearch = '';
            rerenderWithList(state.selectedWorldTourId, { keepSelected: false });
            return;
        }

        const favoriteButton = event.target.closest('.world-tour-favorite-btn');
        if (favoriteButton) {
            event.preventDefault();
            event.stopPropagation();
            /* LDS §32-1 별 터뜨리기(버튼 아이콘과 같은 모양) — 새로 담을 때만 1회 */
            if (favoriteButton.getAttribute('aria-pressed') !== 'true') whenMotion(m => m.heartBurst(favoriteButton, { size: 96 }));
            toggleWorldTourFavorite(favoriteButton.dataset.worldTourFavorite);
            rerenderWithList();
            return;
        }

        const videoButton = event.target.closest('[data-world-tour-list-video]');
        if (videoButton) {
            event.preventDefault();
            event.stopPropagation();
            state.worldTourListScrollTop = panel.querySelector('[data-world-tour-list-results]')?.scrollTop ?? state.worldTourListScrollTop;
            renderWorldTourCams(videoButton.dataset.worldTourListVideo, {
                viewMode: 'video',
                focusSelected: true,
                listScrollToSelected: true
            });
            return;
        }

        const mapButton = event.target.closest('[data-world-tour-list-map]');
        if (mapButton) {
            event.preventDefault();
            event.stopPropagation();
            state.worldTourListScrollTop = panel.querySelector('[data-world-tour-list-results]')?.scrollTop ?? state.worldTourListScrollTop;
            if (state.worldTourViewMode === 'map' && worldTourLeafletMap) {
                selectWorldTourCam(mapButton.dataset.worldTourListMap, 'card');
            } else {
                renderWorldTourCams(mapButton.dataset.worldTourListMap, {
                    viewMode: 'map',
                    focusSelected: true,
                    listScrollToSelected: true
                });
            }
            return;
        }

        const shareButton = event.target.closest('[data-world-tour-list-share]');
        if (shareButton) {
            event.preventDefault();
            event.stopPropagation();
            copyWorldTourShareLinkById(shareButton.dataset.worldTourListShare);
            return;
        }

        const item = event.target.closest('[data-world-tour-list-item]');
        if (item) {
            state.worldTourListScrollTop = panel.querySelector('[data-world-tour-list-results]')?.scrollTop ?? state.worldTourListScrollTop;
            if (state.worldTourViewMode === 'map' && worldTourLeafletMap) {
                selectWorldTourCam(item.dataset.worldTourListItem, 'card');
            } else {
                renderWorldTourCams(item.dataset.worldTourListItem, {
                    viewMode: state.worldTourViewMode,
                    focusSelected: true,
                    listScrollToSelected: true
                });
            }
        }
    });

    panel.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const item = event.target.closest('[data-world-tour-list-item]');
        if (!item) return;
        event.preventDefault();
        if (state.worldTourViewMode === 'map' && worldTourLeafletMap) {
            selectWorldTourCam(item.dataset.worldTourListItem, 'card');
        } else {
            renderWorldTourCams(item.dataset.worldTourListItem, {
                viewMode: state.worldTourViewMode,
                focusSelected: true,
                listScrollToSelected: true
            });
        }
    });

    const results = panel.querySelector('[data-world-tour-list-results]');
    if (results) {
        requestAnimationFrame(() => {
            if (state.worldTourListScrollTop && !state.selectedWorldTourId) {
                results.scrollTop = state.worldTourListScrollTop;
            }
            scrollWorldTourListToSelected(results, state.selectedWorldTourId, {
                center: !!state.worldTourListScrollTop
            });
            state.worldTourListScrollTop = results.scrollTop;
        });
        results.addEventListener('scroll', () => {
            state.worldTourListScrollTop = results.scrollTop;
        }, { passive: true });
    }
}

function getWorldTourCardElement(scroller, id) {
    if (!scroller || !id) return null;
    return Array.from(scroller.querySelectorAll('.world-tour-card'))
        .find(card => card.dataset.id === id) || null;
}

function scrollWorldTourCardToSelected(scroller, id, options = {}) {
    const card = getWorldTourCardElement(scroller, id);
    if (!scroller || !card) return false;
    const padding = Number(options.padding ?? 18);
    const currentLeft = scroller.scrollLeft;
    const currentRight = currentLeft + scroller.clientWidth;
    const cardLeft = card.offsetLeft;
    const cardRight = cardLeft + card.offsetWidth;
    const fullyVisible = cardLeft >= currentLeft + padding && cardRight <= currentRight - padding;
    if (fullyVisible && !options.forceCenter) return true;

    const target = Math.max(
        0,
        cardLeft - Math.max(0, (scroller.clientWidth - card.offsetWidth) / 2)
    );
    if (options.behavior === 'smooth') {
        scroller.scrollTo({ left: target, behavior: 'smooth' });
    } else {
        scroller.scrollLeft = target;
    }
    state.worldTourCardScrollLeft = target;
    return true;
}

function scrollWorldTourListToSelected(results, id, options = {}) {
    if (!results || !id) return false;
    const item = Array.from(results.querySelectorAll('[data-world-tour-list-item]'))
        .find(el => el.dataset.worldTourListItem === id);
    if (!item) return false;

    const padding = Number(options.padding ?? 12);
    const currentTop = results.scrollTop;
    const currentBottom = currentTop + results.clientHeight;
    const itemTop = item.offsetTop;
    const itemBottom = itemTop + item.offsetHeight;
    const fullyVisible = itemTop >= currentTop + padding && itemBottom <= currentBottom - padding;
    if (fullyVisible && !options.center) return true;

    const target = options.center
        ? itemTop - Math.max(0, (results.clientHeight - item.offsetHeight) / 2)
        : itemTop - padding;
    results.scrollTop = Math.max(0, target);
    state.worldTourListScrollTop = results.scrollTop;
    return true;
}

// === 세계 관광 라이브 페이지 (#world-view) ================================
// 날씨 팝업 안에 억지로 얹혀 있던 세계 보기를 독립 페이지로 옮기면서,
// 목록(카드 그리드)·지도·영상 세 가지 보기를 같은 페이지 안에서 전환한다.
// 데이터·재생·즐겨찾기·공유 로직은 기존 것을 그대로 쓴다.

const WORLD_PAGE_PAGE_SIZE = 120;
const WORLD_PAGE_REGION_ORDER = ['Asia', 'Europe', 'North America', 'Oceania', 'South America', 'Africa'];

const WORLD_COUNTRY_ZONE = {
    'South Korea': 'Asia/Seoul',
    'Japan': 'Asia/Tokyo',
    'United Arab Emirates': 'Asia/Dubai',
    'Israel': 'Asia/Jerusalem',
    'Malaysia': 'Asia/Kuala_Lumpur',
    'United Kingdom': 'Europe/London',
    'Ireland': 'Europe/Dublin',
    'Switzerland': 'Europe/Zurich',
    'Austria': 'Europe/Vienna',
    'Germany': 'Europe/Berlin',
    'Italy': 'Europe/Rome',
    'Spain': 'Europe/Madrid',
    'France': 'Europe/Paris',
    'Sweden': 'Europe/Stockholm',
    'Poland': 'Europe/Warsaw',
    'Croatia': 'Europe/Zagreb',
    'Slovenia': 'Europe/Ljubljana',
    'Slovakia': 'Europe/Bratislava',
    'Czech Republic': 'Europe/Prague',
    'Iceland': 'Atlantic/Reykjavik',
    'Bulgaria': 'Europe/Sofia',
    'Greece': 'Europe/Athens',
    'Andorra': 'Europe/Andorra',
    'Norway': 'Europe/Oslo',
    'Romania': 'Europe/Bucharest',
    'San Marino': 'Europe/Rome',
    'Malta': 'Europe/Malta',
    'Brazil': 'America/Sao_Paulo',
    'Mexico': 'America/Mexico_City',
    'Bahamas': 'America/Nassau',
    'Curaçao': 'America/Curacao',
    'Turks and Caicos Islands': 'America/Grand_Turk',
    'New Zealand': 'Pacific/Auckland'
};

const WORLD_COUNTRY_FLAG = {
    'United States': '🇺🇸', 'Switzerland': '🇨🇭', 'Austria': '🇦🇹', 'Germany': '🇩🇪',
    'Italy': '🇮🇹', 'Canada': '🇨🇦', 'Slovakia': '🇸🇰', 'Czech Republic': '🇨🇿',
    'United Kingdom': '🇬🇧', 'South Korea': '🇰🇷', 'Spain': '🇪🇸', 'Sweden': '🇸🇪',
    'Poland': '🇵🇱', 'Croatia': '🇭🇷', 'Slovenia': '🇸🇮', 'Iceland': '🇮🇸',
    'Bulgaria': '🇧🇬', 'Brazil': '🇧🇷', 'Greece': '🇬🇷', 'France': '🇫🇷',
    'New Zealand': '🇳🇿', 'Israel': '🇮🇱', 'Turks and Caicos Islands': '🇹🇨', 'Ireland': '🇮🇪',
    'Andorra': '🇦🇩', 'Norway': '🇳🇴', 'Romania': '🇷🇴', 'Japan': '🇯🇵',
    'San Marino': '🇸🇲', 'Bahamas': '🇧🇸', 'Curaçao': '🇨🇼', 'Malta': '🇲🇹',
    'United Arab Emirates': '🇦🇪', 'Mexico': '🇲🇽', 'Malaysia': '🇲🇾'
};

function getWorldTourCountryLabel(country) {
    const key = String(country || '').trim();
    return (WORLD_TOUR_COUNTRY_LABELS && WORLD_TOUR_COUNTRY_LABELS[key]) || key;
}

function getWorldTourCountryFlag(country) {
    return WORLD_COUNTRY_FLAG[String(country || '').trim()] || '🌐';
}

// 현지 시각: 나라별 대표 IANA 시간대를 쓰고, 여러 시간대가 섮인 미국·캐나다는
// 경도로 시간대를 고른다. (DST는 브라우저 Intl이 알아서 처리한다.)
function getWorldTourTimeZone(cam) {
    const country = String(cam?.country || '').trim();
    if (country === 'United States') {
        const lng = Number(cam?.lng);
        if (!Number.isFinite(lng)) return 'America/New_York';
        if (lng < -140) return 'Pacific/Honolulu';
        if (lng < -115) return 'America/Los_Angeles';
        if (lng < -100) return 'America/Denver';
        if (lng < -85) return 'America/Chicago';
        return 'America/New_York';
    }
    if (country === 'Canada') {
        const lng = Number(cam?.lng);
        if (!Number.isFinite(lng)) return 'America/Toronto';
        if (lng < -120) return 'America/Vancouver';
        if (lng < -95) return 'America/Winnipeg';
        if (lng < -70) return 'America/Toronto';
        return 'America/Halifax';
    }
    const zone = WORLD_COUNTRY_ZONE[country];
    if (zone) return zone;
    const lng = Number(cam?.lng);
    if (!Number.isFinite(lng)) return 'UTC';
    const offset = Math.max(-11, Math.min(12, Math.round(lng / 15)));
    return offset === 0 ? 'UTC' : (offset > 0 ? `Etc/GMT-${offset}` : `Etc/GMT+${Math.abs(offset)}`);
}

function formatWorldTourLocalTime(cam, now = new Date()) {
    try {
        return new Intl.DateTimeFormat('ko-KR', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
            timeZone: getWorldTourTimeZone(cam)
        }).format(now);
    } catch (_) {
        return '';
    }
}

function getWorldTourThumbUrl(cam) {
    let url = String(cam?.thumbnailUrl || '').trim();
    if (!url && cam?.videoId) url = `https://i.ytimg.com/vi/${encodeURIComponent(cam.videoId)}/hqdefault.jpg`;
    if (!url) return '';
    // Pages는 https라서 http 썸네일은 프록시를 거쳐야 mixed content로 막히지 않는다.
    if (/^http:\/\//i.test(url)) return proxyWithOracle(url);
    return url;
}

function renderWorldPageChips(cams) {
    const counts = getWorldTourRegionCounts(cams);
    const regions = [WORLD_TOUR_FAVORITE_REGION, ...WORLD_PAGE_REGION_ORDER]
        .filter(region => region === WORLD_TOUR_FAVORITE_REGION || counts[region] > 0);
    const chip = (region) => {
        const isFav = region === WORLD_TOUR_FAVORITE_REGION;
        const active = state.worldTourRegion === region;
        const label = isFav ? '즐겨찾기' : getWorldTourRegionLabel(region);
        return `
            <button type="button" class="wp-chip${active ? ' is-on' : ''}${isFav ? ' wp-chip-fav' : ''}"
                data-world-region="${escapeWorldTourHtml(region)}"
                aria-pressed="${active}">
                ${isFav ? `<span class="wp-chip-star">${WORLD_TOUR_STAR_SVG}</span>` : ''}
                <span class="wp-chip-label">${escapeWorldTourHtml(label)}</span>
                <span class="wp-chip-count">${counts[region] || 0}</span>
            </button>`;
    };
    return `
        <div class="wp-chips" role="tablist" aria-label="대륙·권역 필터">
            <button type="button" class="wp-chip${state.worldTourRegion === 'All' && state.worldTourTheme !== WORLD_TOUR_SKI_THEME ? ' is-on' : ''}"
                data-world-region="All" aria-pressed="${state.worldTourRegion === 'All' && state.worldTourTheme !== WORLD_TOUR_SKI_THEME}">
                <span class="wp-chip-label">전체</span><span class="wp-chip-count">${counts.All || 0}</span>
            </button>
            ${regions.map(chip).join('')}
            ${counts[WORLD_TOUR_SKI_THEME] > 0 ? `
            <button type="button" class="wp-chip${state.worldTourTheme === WORLD_TOUR_SKI_THEME ? ' is-on' : ''}"
                data-world-theme="${WORLD_TOUR_SKI_THEME}" aria-pressed="${state.worldTourTheme === WORLD_TOUR_SKI_THEME}">
                <span class="wp-chip-label">스키·레저</span><span class="wp-chip-count">${counts[WORLD_TOUR_SKI_THEME]}</span>
            </button>` : ''}
        </div>`;
}

function renderWorldPageCountrySelect(cams) {
    const entries = getWorldTourCountryEntries(cams, state.worldTourRegion || 'All');
    const selected = entries.some(([country]) => country === state.worldTourListCountry)
        ? state.worldTourListCountry
        : 'All';
    if (selected !== state.worldTourListCountry) state.worldTourListCountry = 'All';
    return `
        <select class="wp-country" data-world-tour-country-select aria-label="국가 필터" title="국가 필터">
            <option value="All"${selected === 'All' ? ' selected' : ''}>모든 국가</option>
            ${entries.map(([country, count]) => `
                <option value="${escapeWorldTourHtml(country)}"${selected === country ? ' selected' : ''}>
                    ${escapeWorldTourHtml(getWorldTourCountryLabel(country))} (${count})
                </option>`).join('')}
        </select>`;
}

function renderWorldPageModes() {
    const modes = [
        { key: 'list', label: '목록' },
        { key: 'map', label: '지도' },
        { key: 'video', label: '영상' }
    ];
    const current = normalizeWorldTourViewMode(state.worldTourViewMode);
    return `
        <div class="wp-modes" role="group" aria-label="세계 라이브 보기 방식">
            ${modes.map(mode => `
                <button type="button" class="wp-mode${current === mode.key ? ' is-on' : ''}"
                    data-world-view="${mode.key}" aria-pressed="${current === mode.key}">${mode.label}</button>`).join('')}
        </div>`;
}

function renderWorldPageCard(cam, selectedId) {
    const id = escapeWorldTourHtml(cam.id);
    const active = cam.id === selectedId;
    const playable = canPlayWorldTourInApp(cam);
    const thumb = getWorldTourThumbUrl(cam);
    const flag = getWorldTourCountryFlag(cam.country);
    const regionLabel = getWorldTourRegionLabel(cam.region);
    const favorite = isWorldTourFavorite(cam);
    const clock = formatWorldTourLocalTime(cam);
    return `
        <article class="wp-card${active ? ' is-active' : ''}${playable ? '' : ' is-external'}"
            data-world-page-card="${id}" tabindex="0" role="button"
            aria-label="${escapeWorldTourHtml(`${cam.title} ${playable ? '영상 보기' : '원본 사이트 열기'}`)}">
            <div class="wp-card-media">
                ${thumb
                    ? `<img class="wp-card-thumb" src="${escapeWorldTourHtml(thumb)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-lds-blur>`
                    : `<span class="wp-card-fallback" aria-hidden="true">${escapeWorldTourHtml(regionLabel)}</span>`}
                <span class="wp-card-live">${playable ? 'LIVE' : '원본'}</span>
                ${cam.inSeason === false ? '<span class="wp-card-offseason">비시즌</span>' : ''}
                <button type="button" class="wp-card-fav${favorite ? ' is-on' : ''}"
                    data-world-tour-favorite="${id}"
                    data-lds-heart="true" data-lds-burst-shape="star"
                    aria-pressed="${favorite}"
                    aria-label="${escapeWorldTourHtml(cam.title)} 즐겨찾기 ${favorite ? '해제' : '추가'}"
                    title="${favorite ? '즐겨찾기 해제' : '즐겨찾기 추가'}">${WORLD_TOUR_STAR_SVG}</button>
            </div>
            <div class="wp-card-body">
                <h3 class="wp-card-title">${escapeWorldTourHtml(cam.title)}</h3>
                <p class="wp-card-loc"><span class="wp-card-flag" aria-hidden="true">${flag}</span>${escapeWorldTourHtml(cam.city || '')}${cam.city && cam.country ? ' · ' : ''}${escapeWorldTourHtml(getWorldTourCountryLabel(cam.country))}</p>
                <div class="wp-card-foot">
                    <span class="wp-card-region">${escapeWorldTourHtml(cam.attribution ? `제공: ${cam.attribution}` : (cam.partnerCategory ? `제공: ${cam.channel}` : regionLabel))}</span>
                    <span class="wp-card-clock" data-world-clock="${escapeWorldTourHtml(getWorldTourTimeZone(cam))}">현지 ${clock}</span>
                </div>
            </div>
        </article>`;
}

function renderWorldPageSelected(selected) {
    if (!selected) return '';
    const id = escapeWorldTourHtml(selected.id);
    const favorite = isWorldTourFavorite(selected);
    const playable = canPlayWorldTourInApp(selected);
    const flag = getWorldTourCountryFlag(selected.country);
    return `
        <div class="wp-selected" data-world-selected>
            <span class="wp-selected-kicker">${escapeWorldTourHtml(getWorldTourRegionLabel(selected.region))} · ${flag} ${escapeWorldTourHtml(getWorldTourCountryLabel(selected.country))}</span>
            <div class="wp-selected-title-row">
                <h2 class="wp-selected-title">${escapeWorldTourHtml(selected.title)}</h2>
                <button type="button" class="wp-card-fav wp-selected-fav${favorite ? ' is-on' : ''}"
                    data-world-tour-favorite="${id}" data-lds-heart="true" data-lds-burst-shape="star" aria-pressed="${favorite}"
                    aria-label="즐겨찾기 ${favorite ? '해제' : '추가'}" title="즐겨찾기">${WORLD_TOUR_STAR_SVG}</button>
            </div>
            <p class="wp-selected-sub">${escapeWorldTourHtml(selected.subtitle || `${selected.city || ''} · ${getWorldTourCountryLabel(selected.country)}`)}</p>
            <div class="wp-selected-meta">
                <span class="wp-selected-clock" data-world-clock="${escapeWorldTourHtml(getWorldTourTimeZone(selected))}">현지 ${formatWorldTourLocalTime(selected)}</span>
                <span class="wp-selected-source">${escapeWorldTourHtml(getWorldTourSourceLabel(selected))}</span>
            </div>
            <div class="wp-selected-actions">
                <button type="button" class="wp-btn" data-world-share="${id}">공유</button>
                ${selected.sourceUrl ? `<a class="wp-btn" href="${escapeWorldTourHtml(selected.sourceUrl)}" target="_blank" rel="noopener">원본</a>` : ''}
                <button type="button" class="wp-btn wp-btn-ghost" data-world-neighbor="${escapeWorldTourHtml(selected.id)}" data-world-direction="-1">이전</button>
                <button type="button" class="wp-btn wp-btn-ghost" data-world-neighbor="${escapeWorldTourHtml(selected.id)}" data-world-direction="1">다음</button>
                ${playable ? '' : '<span class="wp-selected-note">원본 사이트에서만 재생</span>'}
            </div>
        </div>`;
}

function renderWorldPageStage(selected, visibleCams) {
    const mode = normalizeWorldTourViewMode(state.worldTourViewMode);
    if (mode === 'map') {
        return `
            <section class="wp-stage wp-stage-map" aria-label="세계 관광 라이브 지도">
                <div id="world-tour-map" class="world-tour-map wp-map"
                    aria-label="${escapeWorldTourHtml(selected.title)} 주변 관광 라이브 지도">
                    <div class="world-tour-map-loading">OpenStreetMap 지도를 불러오는 중...</div>
                </div>
            </section>`;
    }
    return `
        <section class="wp-stage wp-stage-video" aria-label="세계 관광 라이브 영상">
            ${renderWorldTourVideoHero(selected)}
        </section>`;
}

function renderWorldTourPage(selectedId, options = {}) {
    return renderWorldPage(options.keepSelected === false ? undefined : selectedId, options);
}

let worldPageRenderedMode = null;

function renderWorldPage(selectedId, options = {}) {
    const host = document.getElementById('world-list');
    if (!host) return Promise.resolve();

    const previousMode = worldPageRenderedMode;
    if (options.viewMode) state.worldTourViewMode = normalizeWorldTourViewMode(options.viewMode);
    if (options.region && isWorldTourRegionAvailable(options.region)) state.worldTourRegion = options.region;

    cleanupWorldTourVideoPlayers(host);
    if (!Array.isArray(state.worldTourCams)) {
        host.innerHTML = '<div class="wp-loading">세계 라이브 카메라를 불러오는 중…</div>';
    }

    return loadWorldTourCams().then(cams => {
        if (!host.isConnected) return;
        if (!cams.length) {
            host.innerHTML = '<div class="wp-empty">등록된 관광지 영상이 없습니다.</div>';
            return;
        }
        sanitizeWorldTourListFilters(cams);

        let visibleCams = getWorldTourVisibleCams(cams);
        if (!visibleCams.length && state.worldTourRegion !== WORLD_TOUR_FAVORITE_REGION) {
            state.worldTourRegion = 'All';
            state.worldTourListCountry = 'All';
            visibleCams = getWorldTourVisibleCams(cams);
            if (!visibleCams.length) visibleCams = cams;
        }

        // 고정 주소로 들어온 카메라 id가 목록에 없으면 다른 카메라를 그 카메라처럼
        // 보여 주지 않는다(앱이 안내 문구를 띄우고, 여기서는 목록만 보여 준다).
        const requestedMissing = !!selectedId
            && !visibleCams.some(cam => cam.id === selectedId)
            && !cams.some(cam => cam.id === selectedId);
        if (requestedMissing) state.worldTourViewMode = 'list';
        let selected = requestedMissing ? null : (visibleCams.find(cam => cam.id === selectedId)
            || cams.find(cam => cam.id === selectedId)
            || visibleCams[0]
            || cams[0]);
        if (requestedMissing) selected = { id: '', title: '' };
        if (selected && !visibleCams.includes(selected)) {
            // 공유 링크·검색으로 들어온 카메라가 현재 필터 밖이면 필터를 풀어 준다.
            state.worldTourListCountry = 'All';
            if (state.worldTourRegion !== 'All' && state.worldTourRegion !== WORLD_TOUR_FAVORITE_REGION) {
                state.worldTourRegion = selected.region || 'All';
            }
            visibleCams = getWorldTourVisibleCams(cams);
            if (!visibleCams.length) visibleCams = cams;
        }
        if (!selected && !requestedMissing) selected = visibleCams[0] || cams[0];
        if (!selected) selected = { id: '', title: '' };
        state.selectedWorldTourId = selected.id || null;

        const mode = normalizeWorldTourViewMode(state.worldTourViewMode);
        const favoriteActive = state.worldTourRegion === WORLD_TOUR_FAVORITE_REGION;
        state.worldPageLimit = Number(state.worldPageLimit) > 0 ? Number(state.worldPageLimit) : WORLD_PAGE_PAGE_SIZE;
        const listCams = visibleCams.slice(0, state.worldPageLimit);

        const countLabel = favoriteActive
            ? `즐겨찾기 ${visibleCams.length}곳`
            : `${getWorldTourRegionLabel(state.worldTourRegion)} ${visibleCams.length}곳`;
        const meta = document.getElementById('world-page-meta');
        if (meta) {
            meta.textContent = `실시간 재생 확인 ${countLabel} · 지금 현지 시각 기준`;
        }

        let bodyHtml = '';
        if (mode === 'list') {
            bodyHtml = `
                <div class="wp-grid-wrap">
                    <div class="wp-count-line">${escapeWorldTourHtml(countLabel)}${visibleCams.length > listCams.length ? ` · 상위 ${listCams.length}곳 표시` : ''}</div>
                    ${listCams.length
                        ? `<div class="wp-grid">${listCams.map(cam => renderWorldPageCard(cam, selected.id)).join('')}</div>`
                        : `<div class="wp-empty">${favoriteActive ? '아직 즐겨찾기한 세계 영상이 없습니다. 카드의 별을 눌러 모아보세요.' : '조건에 맞는 세계 라이브가 없습니다. 필터나 국가를 바꿔 보세요.'}</div>`}
                    ${visibleCams.length > listCams.length
                        ? `<button type="button" class="wp-more" data-world-more>더 보기 (${visibleCams.length - listCams.length}곳)</button>`
                        : ''}
                </div>`;
        } else {
            const sideCams = visibleCams
                .filter(cam => cam.id !== selected.id)
                .slice(0, 18);
            bodyHtml = `
                <div class="wp-body wp-body-${mode}">
                    ${renderWorldPageStage(selected, visibleCams)}
                    <aside class="wp-side">
                        ${renderWorldPageSelected(selected)}
                        <div class="wp-side-list" aria-label="다른 세계 라이브">
                            ${sideCams.map(cam => renderWorldPageCard(cam, selected.id)).join('')}
                        </div>
                    </aside>
                </div>`;
        }

        host.innerHTML = `
            <div class="wp-shell" data-world-view-mode="${mode}">
                <div class="wp-toolbar">
                    ${renderWorldPageChips(cams)}
                    <div class="wp-controls">
                        ${renderWorldPageCountrySelect(cams)}
                        ${renderWorldPageModes()}
                    </div>
                </div>
                ${bodyHtml}
            </div>`;

        bindWorldPage(host, cams, selected, visibleCams);
        syncWorldTourUrlState(selected, { viewMode: mode });
        updateWorldTourHeaderSwitch(selected);

        worldPageRenderedMode = mode;
        const pageEl = host.closest('.page');
        const modeChanged = previousMode !== null && previousMode !== mode;
        if (pageEl && (modeChanged || options.resetScroll) && options.keepScroll !== true) {
            pageEl.scrollTop = 0;
        }

        if (mode === 'map') {
            const mapCams = getWorldTourMapCams(visibleCams, selected.id);
            requestAnimationFrame(() => initWorldTourMap(selected, mapCams));
        } else if (mode === 'video') {
            requestAnimationFrame(() => {
                initWorldTourVideoPlayback();
                initWorldTourSnapshotRefresh();
                const outageHero = host.querySelector('.world-tour-outage-hero');
                if (outageHero) showOutageAlternativeSuggestions(outageHero, selected);
            });
        }
    }).catch(error => {
        console.error('[WorldTour] page render failed:', error);
        host.innerHTML = '<div class="wp-empty">세계 관광 라이브를 불러올 수 없습니다. 잠시 후 다시 시도해 주세요.</div>';
    });
}

function bindWorldPage(host, cams, selected, visibleCams) {
    const rerender = (extra = {}) => renderWorldCamsForPage(state.selectedWorldTourId, extra);

    host.querySelectorAll('[data-world-region]').forEach(chip => {
        chip.addEventListener('click', () => {
            state.worldTourTheme = '';
            state.worldTourRegion = chip.dataset.worldRegion || 'All';
            state.worldTourListRegion = state.worldTourRegion;
            state.worldTourListCountry = 'All';
            state.worldTourListSearch = '';
            state.worldPageLimit = WORLD_PAGE_PAGE_SIZE;
            rerender({ keepSelected: false });
        });
    });

    host.querySelectorAll('[data-world-theme]').forEach(chip => {
        chip.addEventListener('click', () => {
            state.worldTourTheme = state.worldTourTheme === chip.dataset.worldTheme ? '' : chip.dataset.worldTheme;
            state.worldTourRegion = 'All';
            state.worldTourListRegion = 'All';
            state.worldTourListCountry = 'All';
            state.worldTourListSearch = '';
            state.worldPageLimit = WORLD_PAGE_PAGE_SIZE;
            rerender({ keepSelected: false });
        });
    });

    host.querySelector('[data-world-tour-country-select]')?.addEventListener('change', event => {
        state.worldTourListCountry = event.target.value || 'All';
        state.worldPageLimit = WORLD_PAGE_PAGE_SIZE;
        rerender({ keepSelected: false });
    });

    host.querySelectorAll('[data-world-view]').forEach(button => {
        button.addEventListener('click', () => {
            const nextMode = normalizeWorldTourViewMode(button.dataset.worldView);
            if (nextMode === normalizeWorldTourViewMode(state.worldTourViewMode)) return;
            state.worldTourViewMode = nextMode;
            renderWorldTourCams(state.selectedWorldTourId, { viewMode: nextMode, resetScroll: true });
        });
    });

    host.querySelectorAll('[data-world-tour-favorite]').forEach(button => {
        button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            if (button.getAttribute('aria-pressed') !== 'true') whenMotion(m => m.heartBurst(button, { size: 96 }));
            toggleWorldTourFavorite(button.dataset.worldTourFavorite);
            rerender({ keepSelected: true });
        });
    });

    const openCard = card => {
        const id = card.dataset.worldPageCard;
        if (!id) return;
        const cam = cams.find(item => String(item.id) === String(id));
        if (!cam) return;
        if (!canPlayWorldTourInApp(cam)) {
            if (cam.sourceUrl) {
                const opened = window.open(cam.sourceUrl, '_blank', 'noopener,noreferrer');
                if (!opened) window.location.href = cam.sourceUrl;
            }
            return;
        }
        state.selectedWorldTourId = id;
        state.worldTourViewMode = 'video';
        renderWorldTourCams(id, { viewMode: 'video', resetScroll: true });
    };

    host.querySelectorAll('[data-world-page-card]').forEach(card => {
        card.addEventListener('click', event => {
            if (event.target.closest('[data-world-tour-favorite]')) return;
            openCard(card);
        });
        card.addEventListener('keydown', event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            openCard(card);
        });
    });

    host.querySelectorAll('[data-world-share]').forEach(button => {
        button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            const cam = cams.find(item => String(item.id) === String(button.dataset.worldShare)) || selected;
            copyWorldTourShareLink(cam, { viewMode: state.worldTourViewMode });
        });
    });

    host.querySelectorAll('[data-world-neighbor]').forEach(button => {
        button.addEventListener('click', () => {
            const currentId = button.dataset.worldNeighbor;
            const direction = Number(button.dataset.worldDirection || 1);
            const pool = visibleCams.length ? visibleCams : cams;
            const index = pool.findIndex(cam => String(cam.id) === String(currentId));
            if (index < 0) return;
            const next = pool[(index + direction + pool.length) % pool.length];
            if (!next || next.id === currentId) return;
            state.selectedWorldTourId = next.id;
            renderWorldCamsForPage(next.id, { keepSelected: true });
        });
    });

    host.querySelector('[data-world-more]')?.addEventListener('click', () => {
        state.worldPageLimit = Number(state.worldPageLimit || WORLD_PAGE_PAGE_SIZE) + WORLD_PAGE_PAGE_SIZE;
        rerender({ keepSelected: true });
    });
}

function renderWorldCamsForPage(selectedId, options = {}) {
    return renderWorldPage(
        options.keepSelected ? (selectedId || state.selectedWorldTourId) : undefined,
        { viewMode: state.worldTourViewMode, keepScroll: true }
    );
}

async function renderWorldTourCams(selectedId = state.selectedWorldTourId, options = {}) {
    const pageHost = document.getElementById('world-list');
    if (pageHost) {
        return renderWorldPage(options.keepSelected === false ? undefined : selectedId, options);
    }
    const list = getWorldTourHost();
    if (!list) return;
    cleanupWorldTourVideoPlayers(list);
    const previousCardRail = list.querySelector('.world-tour-card-rail');
    const previousRegionTabs = list.querySelector('.world-tour-region-tabs');
    const nextCardScrollLeft = Number.isFinite(Number(options.cardScrollLeft))
        ? Number(options.cardScrollLeft)
        : previousCardRail?.scrollLeft ?? state.worldTourCardScrollLeft ?? 0;
    const nextRegionScrollLeft = Number.isFinite(Number(options.regionScrollLeft))
        ? Number(options.regionScrollLeft)
        : previousRegionTabs?.scrollLeft ?? state.worldTourRegionScrollLeft ?? 0;
    list.innerHTML = '<div style="padding:20px;color:var(--text-secondary);">세계 관광 라이브를 불러오는 중...</div>';

    try {
        const cams = await loadWorldTourCams();
        if (!cams.length) {
            list.innerHTML = '<div style="padding:20px;">등록된 관광지 영상이 없습니다.</div>';
            return;
        }
        sanitizeWorldTourListFilters(cams);

        if (options.region && isWorldTourRegionAvailable(options.region)) {
            state.worldTourRegion = options.region;
        }
        if (options.viewMode) {
            state.worldTourViewMode = options.viewMode;
        }

        let visibleCams = getWorldTourVisibleCams(cams);
        if (!visibleCams.length && state.worldTourRegion !== WORLD_TOUR_FAVORITE_REGION) {
            state.worldTourRegion = 'All';
            state.worldTourListCountry = 'All';
            visibleCams = state.worldTourListExcludeExternal
                ? cams.filter(canPlayWorldTourInApp)
                : cams;
            // If the exclude-external filter happens to wipe out the
            // entire dataset, fall back to the full list so the page
            // doesn't render empty.
            if (!visibleCams.length) visibleCams = cams;
        }

        let selectedFromVisible = visibleCams.find(cam => cam.id === selectedId);
        const selectedFromAll = cams.find(cam => cam.id === selectedId);
        if (!selectedFromVisible && selectedFromAll && options.keepSelected !== false) {
            state.worldTourListCountry = 'All';
            if (state.worldTourRegion !== 'All' && state.worldTourRegion !== WORLD_TOUR_FAVORITE_REGION) {
                state.worldTourRegion = selectedFromAll.region || 'All';
            }
            visibleCams = getWorldTourVisibleCams(cams);
            selectedFromVisible = visibleCams.find(cam => cam.id === selectedId);
        }
        const selected = selectedFromVisible || (options.keepSelected === false ? visibleCams[0] : selectedFromAll) || visibleCams[0] || cams[0];
        state.selectedWorldTourId = selected.id;
        syncWorldTourUrlState(selected, { viewMode: state.worldTourViewMode });
        updateWorldTourHeaderSwitch(selected);
        destroyWorldTourMap();

        const isMapView = state.worldTourViewMode === 'map';
        list.innerHTML = `
            <div class="world-tour-shell ${isMapView ? 'world-tour-map-shell' : 'world-tour-video-shell'}">
                ${state.worldTourViewMode === 'map'
                    ? renderWorldTourMapHero(selected, visibleCams)
                    : renderWorldTourVideoHero(selected)}
                ${renderWorldTourBottomMenu(cams, visibleCams, selected)}
                ${state.worldTourListOpen ? renderWorldTourListPanel(cams, selected) : ''}
            </div>
        `;

        list.querySelector('[data-world-tour-list-toggle]')?.addEventListener('click', () => {
            state.worldTourListOpen = true;
            state.worldTourListRegion = state.worldTourRegion || 'All';
            const cardRail = list.querySelector('.world-tour-card-rail');
            const regionTabs = list.querySelector('.world-tour-region-tabs');
            renderWorldTourCams(state.selectedWorldTourId, {
                viewMode: state.worldTourViewMode,
                cardScrollLeft: cardRail?.scrollLeft ?? state.worldTourCardScrollLeft,
                regionScrollLeft: regionTabs?.scrollLeft ?? state.worldTourRegionScrollLeft,
                focusSelected: true,
                listScrollToSelected: true
            });
        });

        bindWorldTourListPanel(list, cams, selected);

        list.querySelectorAll('[data-world-tour-share]').forEach(button => {
            button.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                const cam = cams.find(item => String(item.id) === String(button.dataset.worldTourShare)) || selected;
                copyWorldTourShareLink(cam, { viewMode: state.worldTourViewMode || 'video' });
            });
        });

        list.querySelectorAll('.world-tour-card').forEach(card => {
            const selectCard = () => {
                if (state.worldTourViewMode === 'map' && worldTourLeafletMap) {
                    selectWorldTourCam(card.dataset.id, 'card');
                } else {
                    const cardRail = list.querySelector('.world-tour-card-rail');
                    const regionTabs = list.querySelector('.world-tour-region-tabs');
                    renderWorldTourCams(card.dataset.id, {
                        viewMode: state.worldTourViewMode,
                        cardScrollLeft: cardRail?.scrollLeft ?? state.worldTourCardScrollLeft,
                        regionScrollLeft: regionTabs?.scrollLeft ?? state.worldTourRegionScrollLeft,
                        focusSelected: true
                    });
                }
            };
            card.addEventListener('click', event => {
                if (event.target.closest('.world-tour-favorite-btn, .world-tour-share-card-btn')) return;
                selectCard();
            });
            card.addEventListener('keydown', event => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                selectCard();
            });
        });
        list.querySelectorAll('.world-tour-favorite-btn').forEach(button => {
            button.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                toggleWorldTourFavorite(button.dataset.worldTourFavorite);
                const cardRail = list.querySelector('.world-tour-card-rail');
                const regionTabs = list.querySelector('.world-tour-region-tabs');
                renderWorldTourCams(state.selectedWorldTourId, {
                    viewMode: state.worldTourViewMode,
                    cardScrollLeft: cardRail?.scrollLeft ?? state.worldTourCardScrollLeft,
                    regionScrollLeft: regionTabs?.scrollLeft ?? state.worldTourRegionScrollLeft
                });
            });
        });
        list.querySelectorAll('.world-tour-title-nav-btn').forEach(button => {
            button.addEventListener('click', () => {
                if (state.worldTourViewMode === 'map' && worldTourLeafletMap) {
                    selectWorldTourCam(button.dataset.worldTourNeighbor, 'card');
                } else {
                    const cardRail = list.querySelector('.world-tour-card-rail');
                    const regionTabs = list.querySelector('.world-tour-region-tabs');
                    renderWorldTourCams(button.dataset.worldTourNeighbor, {
                        viewMode: state.worldTourViewMode,
                        cardScrollLeft: cardRail?.scrollLeft ?? state.worldTourCardScrollLeft,
                        regionScrollLeft: regionTabs?.scrollLeft ?? state.worldTourRegionScrollLeft,
                        focusSelected: true
                    });
                }
            });
        });
        list.querySelectorAll('.world-tour-region-tab').forEach(tab => {
            tab.addEventListener('click', () => {
                const region = tab.dataset.worldRegion || 'All';
                state.worldTourListCountry = 'All';
                const nextVisibleCams = region === WORLD_TOUR_FAVORITE_REGION
                    ? cams.filter(cam => isWorldTourFavorite(cam))
                    : region === 'All'
                        ? cams
                        : cams.filter(cam => cam.region === region);
                const nextSelected = nextVisibleCams.find(cam => cam.id === state.selectedWorldTourId)
                    || nextVisibleCams[0]
                    || cams.find(cam => cam.id === state.selectedWorldTourId)
                    || cams[0];
                const regionTabs = list.querySelector('.world-tour-region-tabs');
                renderWorldTourCams(nextSelected.id, {
                    region,
                    viewMode: state.worldTourViewMode,
                    regionScrollLeft: regionTabs?.scrollLeft ?? state.worldTourRegionScrollLeft,
                    cardScrollLeft: 0,
                    focusSelected: true,
                    listScrollToSelected: true
                });
            });
        });
        list.querySelector('[data-world-tour-country-select]')?.addEventListener('change', event => {
            const cardRail = list.querySelector('.world-tour-card-rail');
            const regionTabs = list.querySelector('.world-tour-region-tabs');
            state.worldTourListCountry = event.target.value || 'All';
            state.worldTourListRegion = state.worldTourRegion || 'All';
            const nextVisibleCams = getWorldTourVisibleCams(cams);
            const nextSelected = nextVisibleCams.find(cam => cam.id === state.selectedWorldTourId)
                || nextVisibleCams[0]
                || cams.find(cam => cam.id === state.selectedWorldTourId)
                || cams[0];
            renderWorldTourCams(nextSelected?.id, {
                viewMode: state.worldTourViewMode,
                cardScrollLeft: cardRail?.scrollLeft ?? state.worldTourCardScrollLeft,
                regionScrollLeft: regionTabs?.scrollLeft ?? state.worldTourRegionScrollLeft,
                focusSelected: true,
                listScrollToSelected: true
            });
        });
        list.querySelectorAll('.world-tour-mode-option').forEach(button => {
            button.addEventListener('click', () => {
                switchWorldTourViewMode(button.dataset.worldTourView);
            });
        });
        list.querySelectorAll('.world-tour-nearby-item').forEach(item => {
            item.addEventListener('click', () => {
                if (state.worldTourViewMode === 'map' && worldTourLeafletMap) {
                    selectWorldTourCam(item.dataset.id, 'card');
                } else {
                    renderWorldTourCams(item.dataset.id, {
                        viewMode: state.worldTourViewMode || 'map',
                        focusSelected: true,
                        listScrollToSelected: true
                    });
                }
            });
        });

        const cardRail = list.querySelector('.world-tour-card-rail');
        const regionTabs = list.querySelector('.world-tour-region-tabs');
        if (cardRail) {
            requestAnimationFrame(() => {
                cardRail.scrollLeft = nextCardScrollLeft;
                if (options.focusSelected) {
                    scrollWorldTourCardToSelected(cardRail, state.selectedWorldTourId, {
                        forceCenter: options.forceCenterSelected !== false
                    });
                }
                state.worldTourCardScrollLeft = cardRail.scrollLeft;
            });
            cardRail.addEventListener('scroll', () => {
                state.worldTourCardScrollLeft = cardRail.scrollLeft;
            }, { passive: true });
            enableHorizontalDragScroll(cardRail, scrollLeft => {
                state.worldTourCardScrollLeft = scrollLeft;
            });
        }
        if (regionTabs) {
            requestAnimationFrame(() => {
                regionTabs.scrollLeft = nextRegionScrollLeft;
                state.worldTourRegionScrollLeft = regionTabs.scrollLeft;
            });
            regionTabs.addEventListener('scroll', () => {
                state.worldTourRegionScrollLeft = regionTabs.scrollLeft;
            }, { passive: true });
            enableHorizontalDragScroll(regionTabs, scrollLeft => {
                state.worldTourRegionScrollLeft = scrollLeft;
            });
        }

        if (state.worldTourViewMode === 'map') {
            const mapCams = getWorldTourMapCams(visibleCams, selected.id);
            requestAnimationFrame(() => initWorldTourMap(selected, mapCams));
        } else {
            requestAnimationFrame(() => {
                initWorldTourVideoPlayback();
                initWorldTourSnapshotRefresh();

                // Show verified nearby recommendations on the outage/source-only landing screen
                const outageHero = list.querySelector('.world-tour-outage-hero');
                if (outageHero) {
                    showOutageAlternativeSuggestions(outageHero, selected);
                }
            });
        }
    } catch (error) {
        console.error('[WorldTour] failed to load:', error);
        list.innerHTML = '<div style="padding:20px;">세계 관광 라이브를 불러올 수 없습니다.</div>';
    }
}

function focusWorldTourCamOnMap(cam) {
    if (!cam) return;
    state.worldTourRegion = cam.region || 'All';
    renderWorldTourCams(cam.id, {
        viewMode: 'map',
        focusSelected: true,
        listScrollToSelected: true
    });
}

function loadWorldTourMapLibrary() {
    if (window.L) return Promise.resolve(window.L);
    if (worldTourMapLibraryPromise) return worldTourMapLibraryPromise;

    worldTourMapLibraryPromise = new Promise((resolve, reject) => {
        if (!document.querySelector('link[data-world-tour-leaflet]')) {
            const style = document.createElement('link');
            style.rel = 'stylesheet';
            style.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
            style.dataset.worldTourLeaflet = 'true';
            document.head.appendChild(style);
        }

        const existingScript = document.querySelector('script[data-world-tour-leaflet]');
        if (existingScript) {
            existingScript.addEventListener('load', () => window.L ? resolve(window.L) : reject(new Error('Leaflet did not initialize')));
            existingScript.addEventListener('error', () => reject(new Error('Leaflet script failed to load')));
            return;
        }

        const script = document.createElement('script');
        script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
        script.async = true;
        script.dataset.worldTourLeaflet = 'true';
        script.onload = () => window.L ? resolve(window.L) : reject(new Error('Leaflet did not initialize'));
        script.onerror = () => reject(new Error('Leaflet script failed to load'));
        document.head.appendChild(script);
    }).catch(error => {
        worldTourMapLibraryPromise = null;
        throw error;
    });

    return worldTourMapLibraryPromise;
}

function destroyWorldTourMap() {
    worldTourLeafletMarkers.forEach(marker => marker?.remove?.());
    worldTourLeafletMarkers = [];

    if (worldTourLeafletMap) {
        worldTourLeafletMap.remove();
        worldTourLeafletMap = null;
    }
}

async function initWorldTourMap(selected, visibleCams) {
    const mapEl = $('#world-tour-map');
    if (!mapEl || !selected) return;

    try {
        const L = await loadWorldTourMapLibrary();
        if (!document.body.contains(mapEl)) return;

        destroyWorldTourMap();
        mapEl.innerHTML = '';

        worldTourLeafletMap = L.map(mapEl, {
            worldCopyJump: true,
            zoomControl: false,
            attributionControl: true,
            preferCanvas: true
        });

        L.control.zoom({ position: 'topright' }).addTo(worldTourLeafletMap);

        // Carto's formerly public raster endpoint now returns an "API key
        // required" image with HTTP 200. Leaflet treats that as a successful
        // tile, leaving the map permanently blank. Use a keyless provider and
        // swap to a second independent host if its tiles stop loading.
        const tileOptions = {
            maxZoom: 19,
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://wikimediafoundation.org/">Wikimedia Foundation</a>'
        };
        const fallbackTileOptions = {
            maxZoom: 18,
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        };
        let baseLayer = L.tileLayer('https://maps.wikimedia.org/osm-intl/{z}/{x}/{y}.png', tileOptions)
            .addTo(worldTourLeafletMap);
        let fallbackActivated = false;
        let tileErrors = 0;

        baseLayer.on('tileerror', () => {
            tileErrors += 1;
            // A single request can fail on a flaky mobile network. Only
            // replace the layer after multiple failures, and never loop.
            if (fallbackActivated || tileErrors < 3 || !worldTourLeafletMap) return;
            fallbackActivated = true;
            worldTourLeafletMap.removeLayer(baseLayer);
            baseLayer = L.tileLayer('https://tile.openstreetmap.de/{z}/{x}/{y}.png', fallbackTileOptions)
                .addTo(worldTourLeafletMap);
        });

        const mappableCams = visibleCams
            .filter(cam => canPlayWorldTourInApp(cam) && Number.isFinite(Number(cam.lat)) && Number.isFinite(Number(cam.lng)));
        const bounds = L.latLngBounds(mappableCams.map(cam => [Number(cam.lat), Number(cam.lng)]));
        if (state.worldTourRegion === 'All') {
            const mobileWorldZoom = window.innerWidth <= 600 ? 1 : 2;
            worldTourLeafletMap.setView([18, 8], mobileWorldZoom);
        } else if (bounds.isValid()) {
            worldTourLeafletMap.fitBounds(bounds.pad(0.18), {
                maxZoom: 6
            });
        } else {
            worldTourLeafletMap.setView([Number(selected.lat), Number(selected.lng)], 4);
        }

        visibleCams.forEach(cam => {
            if (!canPlayWorldTourInApp(cam)) return;
            const lat = Number(cam.lat);
            const lng = Number(cam.lng);
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

            const isSelected = cam.id === selected.id;
            const marker = L.circleMarker([lat, lng], getWorldTourMarkerStyle(cam, isSelected)).addTo(worldTourLeafletMap);

            marker.worldTourCamId = cam.id;
            marker.worldTourCam = cam;

            marker
                .bindPopup(createWorldTourMarkerPopup(cam), {
                    closeButton: false,
                    autoPan: true,
                    offset: [0, -6],
                    className: 'world-tour-leaflet-popup'
                })
                .on('click', () => {
                    marker.openPopup();
                    selectWorldTourCam(cam.id, 'map');
                });

            worldTourLeafletMarkers.push(marker);

            if (isSelected) {
                worldTourLeafletMap.setView([lat, lng], Math.max(worldTourLeafletMap.getZoom(), state.worldTourRegion === 'All' ? 4 : 5), {
                    animate: false
                });
                setTimeout(() => {
                    if (worldTourLeafletMap && marker) {
                        marker.openPopup();
                        marker.bringToFront?.();
                    }
                }, 100);
            }
        });

        setTimeout(() => worldTourLeafletMap?.invalidateSize(), 80);
        setTimeout(() => worldTourLeafletMap?.invalidateSize(), 320);
    } catch (error) {
        console.error('[WorldTour] map failed:', error);
        if (mapEl) {
            mapEl.innerHTML = '<div class="world-tour-map-loading">지도를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.</div>';
        }
    }
}

function selectWorldTourCam(camId, source = 'card') {
    if (state.selectedWorldTourId === camId) return;
    const oldId = state.selectedWorldTourId;
    state.selectedWorldTourId = camId;

    const list = getWorldTourHost();
    if (!list) return;

    // 페이지 카드(목록·지도·영상 공통)도 같은 선택 상태를 따른다.
    list.querySelectorAll('[data-world-page-card]').forEach(card => {
        card.classList.toggle('is-active', card.dataset.worldPageCard === camId);
    });

    // 1. Update card active classes in the bottom rail
    const cards = list.querySelectorAll('.world-tour-card');
    cards.forEach(card => {
        if (card.dataset.id === camId) {
            card.classList.add('active');
        } else {
            card.classList.remove('active');
        }
    });

    const cardRail = list.querySelector('.world-tour-card-rail');
    if (cardRail) {
        scrollWorldTourCardToSelected(cardRail, camId, { forceCenter: true, behavior: 'smooth' });
    }

    // Update active class in the search list panel
    const results = list.querySelector('[data-world-tour-list-results]');
    if (results) {
        const listItems = results.querySelectorAll('.world-tour-list-item');
        listItems.forEach(item => {
            if (item.dataset.worldTourListItem === camId) {
                item.classList.add('active');
            } else {
                item.classList.remove('active');
            }
        });
        scrollWorldTourListToSelected(results, camId, { center: false });
    }

    // 2. Find camera data
    const cams = (state.worldTourCams && state.worldTourCams.items)
        || (Array.isArray(state.worldTourCams) ? state.worldTourCams : []);
    const selectedCam = cams.find(cam => cam.id === camId);

    // 3. Update marker styles and map viewport
    let targetMarker = null;
    worldTourLeafletMarkers.forEach(marker => {
        if (marker.worldTourCamId === camId) {
            marker.setStyle(getWorldTourMarkerStyle(marker.worldTourCam, true));
            marker.bringToFront?.();
            targetMarker = marker;
        } else if (marker.worldTourCamId === oldId) {
            marker.setStyle(getWorldTourMarkerStyle(marker.worldTourCam, false));
        }
    });

    if (worldTourLeafletMap && selectedCam) {
        const lat = Number(selectedCam.lat);
        const lng = Number(selectedCam.lng);
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
            if (source === 'card') {
                worldTourLeafletMap.setView([lat, lng], Math.max(worldTourLeafletMap.getZoom(), state.worldTourRegion === 'All' ? 4 : 5), {
                    animate: true,
                    duration: 0.25
                });
                if (targetMarker) {
                    targetMarker.openPopup();
                }
            }
        }
    }

    // 4. Update the left details panel / header switch if needed
    if (selectedCam) {
        updateWorldTourHeaderSwitch(selectedCam);
        syncWorldTourUrlState(selectedCam, { viewMode: state.worldTourViewMode });
        const summary = list.querySelector('[data-world-selected]');
        if (summary) {
            summary.outerHTML = renderWorldPageSelected(selectedCam);
            list.querySelector('[data-world-selected] [data-world-share]')?.addEventListener('click', event => {
                event.preventDefault();
                copyWorldTourShareLink(selectedCam, { viewMode: state.worldTourViewMode });
            });
            list.querySelector('[data-world-selected] [data-world-tour-favorite]')?.addEventListener('click', event => {
                event.preventDefault();
                toggleWorldTourFavorite(selectedCam.id);
                renderWorldCamsForPage(selectedCam.id, { keepSelected: true });
            });
        }
    }
}

    return {
        cleanupWorldTourVideoPlayers,
        destroyWorldTourMap,
        updateWorldTourHeaderSwitch,
        renderWorldTourCams,
        switchWorldTourViewMode,
        focusWorldTourCamOnMap,
        selectWorldTourCam
    };
}
