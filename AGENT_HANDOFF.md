# CCTV Project - Agent Handoff & Architecture Guide
> **필독 (MUST READ)**: 이 프로젝트에서 작업을 수행하는 모든 AI 에이전트(Claude, Codex, Antigravity, Cursor 등)는 작업 시작 전 반드시 이 문서를 숙지해야 합니다. 본 저장소의 모든 코드는 서비스 연속성과 데이터 보존을 최우선으로 설계되어 있습니다.

---

## 1. 프로젝트 개요 및 아키텍처

- **목적**: 전국 공공 교통 CCTV(경찰청 UTIC, 경기도 GITS, 한국도로공사, 지자체, KBS 등)를 지도/검색 기반 4분할 격자 및 단일 뷰어로 실시간 스트리밍 제공
- **프론트엔드**: Vanilla JS ([js/app.js](file:///Users/pyw31337/Developer/cctv/js/app.js)), HLS.js, Kakao Maps API, PWA Service Worker ([sw.js](file:///Users/pyw31337/Developer/cctv/sw.js))
- **데이터 파이프라인**:
  - [cctv_data.json](file:///Users/pyw31337/Developer/cctv/cctv_data.json): 전체 18,000+ CCTV 메타데이터
  - [data/cctv_core.json](file:///Users/pyw31337/Developer/cctv/data/cctv_core.json): 브라우저 초기 로딩 최적화용 경량 데이터셋
  - [data/cctv_extended.json](file:///Users/pyw31337/Developer/cctv/data/cctv_extended.json): 부가 상세 데이터
- **스트림 프록시 아키텍처**:
  - 경기도 GITS: `https://cctv-proxy-hoon-001.fly.dev/gits?cctvip=<originalId>`
    - GITS 스트림은 2시간 만료 토큰(`validminutes=120`)을 사용하므로, 클라이언트가 시청 시 동적 프록시를 통해 즉시 발급받아 스트리밍합니다.
  - 경찰청 UTIC / 기타: `https://cctv-proxy.pyw213.workers.dev`

---

## 1-1. 화면 구조 — 하단 5탭은 모두 같은 페이지 계층 (2026-12-09 개편, 오후 메뉴 재정리)

로그인 없이 동작하며, 하단 5탭(`주변 영상 · 지도 · 고속도로 · 세계 · 저장`)이 유일한 모드 전환이다.
다섯 탭은 모두 `<main id="main">` 안의 **동등한 `<section class="view">` 페이지**이고, 탭을 눌러도 팝업을 띄우지 않는다.

| 탭 | 섹션 | 내용 |
| --- | --- | --- |
| 주변 영상 (`video`) | `#video-view` | 4개 HLS 패널(4분할 동시 재생은 소유자 결정으로 유지), 추천 기준 칩 |
| 지도 | `#map-view` | Kakao 지도, 우측 확대·축소·주간 날씨, 좌측 '날씨 레이어'(누르면 레이더 → 목록에서 위성·바람·태풍) |
| 고속도로 | `#highway-view` | 노선 카드 목록 → 같은 페이지 안 노선 상세(구간 소통·지점·지도/4분할) |
| 세계 | `#world-view` | 대륙 칩 + 보기 전환(목록·지도·영상), 카드에 썸네일·현지 시각 |
| 저장 (`saved`) | `#saved-view` | 즐겨찾기(장소·국내 CCTV·세계 라이브)와 최근 검색. `renderSavedPage()`, 클릭은 검색 패널과 같은 처리기(`handleSearchResultsClick`) 재사용 |

- **상단 바는 두지 않는다**(2026-12-22 소유자 지시, LDS §14.1). **로그인·마이페이지·알림 벨을 두지 않는다**(사용자 규칙, 재도입 금지). lets-auth를 로드하지 않으며, 저장 기능은 로그인 없이 로컬 저장으로 동작한다.
- 모양·밀도는 LDS §33을 따른다: 320px 검색줄 한 줄, ⓘ는 항상 원, 안쪽 반경 = 바깥 − 여백, 버튼은 얇고 넓게(모바일 36px). `test_mobile_shape_density.py`가 지킨다.
- 고속도로 정체 구간 수·출처·기준 시각은 제목 옆 ⓘ 툴팁 안에만 둔다.
- 모드 전환: `switchMode(mode)` 하나로 처리하고 `setActiveModeTab` 으로 탭 표시를 맞춘다. URL은 `?mode=...` + 해시 `#video/#map/#highway/#world/#saved`를 함께 유지하며, 탭 이동은 `pushState`로 히스토리에 남긴다.
- 하단 검색창은 장소 탭(주변 영상·지도)과 세계 탭에서만 보인다(`body[data-mode]`, `syncSearchBoxToMode`). 고속도로·저장 탭은 페이지 안에 자체 검색·목록이 있어 숨긴다. 세계 탭에 들어가면 장소 이름을 비워 안내 문구가 보이게 한다.
- 정렬(가까운순·시내우선·교통우선·안정우선)은 주변 영상 화면 상단 칩 한 곳에서만 고른다. 검색 패널의 중복 선택 상자는 뺐다.
- 날씨 팝업(`#weather-layer`)은 날씨 전용이다. 세계 보기는 더 이상 이 팝업을 빌려 쓰지 않는다(`js/world-tour.js`의 `renderWorldPage`, 호스트 `#world-list`).
- 고속도로 노선 데이터는 `data/highway_route_extra.json`(29개 노선 편입)과 `scripts/build_highway_route_extra.py`가 그대로 원천이다. 노선 스와이프 재생은 `state.highwayRouteCctvs` 순서를 쓴다.

---

## 2. 핵심 불변 원칙 (Core Rules & Invariants)

어느 에이전트가 어떤 작업을 하더라도 **다음 원칙을 절대로 위반해서는 안 됩니다**:

### ① 깃 충돌 및 에러 방지 규칙
- 로컬 깃 설정은 항상 `pull.rebase true` 및 `rebase.autoStash true`를 유지합니다.
- 동적 JSON 데이터 파일([cctv_data.json](file:///Users/pyw31337/Developer/cctv/cctv_data.json), `status.json` 등)의 노이즈 diff 방지를 위해 [.gitattributes](file:///Users/pyw31337/Developer/cctv/.gitattributes) 병합 정책을 존중합니다.
- 파이프라인 데이터 변경 시 반드시 [scripts/guard_data_preservation.py](file:///Users/pyw31337/Developer/cctv/scripts/guard_data_preservation.py)를 실행하여 골든 카메라, 별칭(alias), split 동기화를 검증합니다.

### ② 데이터 보존 및 골든 카메라 규칙
- 어떠한 상황에서도 기존 정상 카메라를 무차별 삭제하거나 `manual_check`/`disabled`로 대량 강등시키지 않습니다.
- 골든 카메라(`L180075`, `L180206`, `E600016` 등)는 테스트 및 서비스의 기준점이므로 임의 변경을 금지합니다.
- 점검 중(`manual_check`)인 카메라도 지도 마커에서는 유지되어야 합니다.
- 지도 탭은 `nearestCctvs`(근처 100대)가 아니라 **전국 카메라 전체**를 그린다(2026-12-23). `clusterMapPoints`가 전국 고정 격자로 묶고(묶음=둥근 네모, 카메라=원), `renderMapMarkers`는 화면 안의 것만 DOM에 올린다. 재생 주소가 없는 카메라와 같은 이름·150m 이내 중복 장면은 빼므로 지도 숫자는 목록 전체 수보다 작다. 마커 수를 고정 개수로 자르지 않는다.

### ②-1 상태 판정은 `camera_health_policy.py` 한 곳에서만 (2026-12-22)
- 수집·감사·점검이 각자 `status`를 덮어써 서로 되돌리던 것이 "고쳐도 품질이 안 오르는" 원인이었다. 새 판정 규칙은 이 파일에만 추가한다.
- **원천 목록 누락, 타임아웃, 프록시 5xx 는 고장의 증거가 아니다.** UTIC 목록은 회차에 따라 12,440~17,202건으로 흔들린다. 누락은 `source_missing_since` 로만 기록하고 `status` 는 바꾸지 않는다.
- 순환 점검(`data/status.json` 의 `camera_checks`)에서 재생 응답이 확인되면 `guard_data_preservation.py --fix-statuses` 가 자동 복구한다. 전체 갱신은 `--carry-audit-flags` 로 감사의 404 판정을 이어받는다.
- UTIC 감사는 워커 404 를 Oracle 로 재확인한 뒤에만 강등한다(앱의 재생 경로와 동일).
- 점검 결과는 부트 인덱스 `row[9]`(1 재생 확인, 2 연속 실패)로 앱에 전달된다. `camera_failures` 는 최근 500건만 담으므로 이것에만 의존하지 않는다.
- `/proxy` 재생목록의 하위 주소는 **응답한 서버 자신**을 가리켜야 한다(`build_same_host_proxy_url`). 스트림 세션이 서버 IP 에 묶여 있어 다른 서버로 보내면 403 이 난다.
- 대전 MP4 는 점검 서버에서 접속이 안 돼 `unverified` 로 기록한다. 정상도 고장도 아니다.
- 대전 영상의 폴더·이름은 `daejeon_streams.py` 가 정한다. 번호로 추측하면 20대가 엉뚱한 주소가 된다(CCTV84 → `02/CTV0080`). 대전은 재생 증거를 얻을 수 없으므로 '목록 누락'·'UTIC 404' 사유의 `manual_check` 는 증거 없이 푼다.
- 대전 영상 파일은 정각 분에 불규칙하게(1~10분 이상 간격) 생기고 서버는 최근 2~3개만 남긴다. 앱은 45분 전까지 찾는다. 줄이면 404 로 끝나는 카메라가 다시 생긴다.
- 세계 카메라의 유튜브 검사가 `not a bot` 으로 막힌 것은 '확인 못 함'(CHECK_ERROR·unchecked)이지 재생 불가가 아니다. 삭제·임베드 금지는 oEmbed 로만 확정하고, 막힌 검사로 카메라를 숨기거나 버리거나 퇴출하지 않는다.
- 대전시 주소 API(`getCctvVideoUrl`)는 다른 사이트의 Referer 를 403 으로 거절한다. 앱이나 프록시에서 우회해 부르지 않는다.

### ③ 재생 안정성 및 장애 대체(Auto-Failover) 규칙
- **제자리 재연결 우선 (In-place Retry)**:
  - 영상 재생 에러 또는 버퍼링 발생 시, 즉시 다른 카메라로 갈아타지 않고 **현재 카메라에서 최소 2회 재연결**을 먼저 시도해야 합니다 (`handleStreamFailover`).
- **버퍼링 타이머 민감도 (Stall Timeout)**:
  - 라이브 HLS 스트림의 정상 청크 수신 지연을 장애로 오판하지 않도록 감시 타이머는 최소 **8.0초 이상** 대기해야 합니다 (`armVideoPlaybackWatchdog`).
- **검색 장소 중심 반경 제한 (Geofence Anchor)**:
  - 카메라 자동 대체(`findFailoverCandidate`) 시, 직전 카메라가 아닌 **사용자가 보고 있는 장소(`state.center`)**를 기준으로 거리를 계산하며, 최대 허용 반경(`MAX_GEODISTANCE_KM = 4.5km`)을 벗어나 타 시/도로 넘어가지 않도록 제한합니다.
- **슬롯 중복 금지**:
  - 4분할 화면 내에 동일한 카메라나 동일한 씬이 중복 표시되지 않도록 배타적 점유(`ReservationKeys`)를 유지합니다.

### ④ 경기도 GITS 수집 규칙
- [collectors/gits.py](file:///Users/pyw31337/Developer/cctv/collectors/gits.py)에서 GITS 공식 목록(`webLoadCCTVData.do`)에 존재하는 카메라는 일시적 팝업 스크래핑 실패 여부와 무관하게 카탈로그에 보존되어야 합니다.
- 임시 응답 지연으로 인해 수천 대의 정상 GITS 카메라가 `manual_check`(`stream_missing_latest_gits_ingest`)로 강등되는 일이 없어야 합니다.

### ⑤ 노선 지도 좌표(폴리라인) 규칙
- UTIC 원천에는 노선 태그 CCTV의 좌표가 수백 km 튀는 값이 섞여 들어옵니다(예: `[경인선]부천`이 전남 장성 좌표). 지도는 노선 카메라를 최근접 이웃 순서로 이어 그리므로 한 점만 튀어도 인천~광주 같은 일직선이 생깁니다.
- [scripts/route_geometry_guard.py](file:///Users/pyw31337/Developer/cctv/scripts/route_geometry_guard.py)가 `data/route_coord_outliers.json`(격리 목록)을 만들고, `split_cctv_data.py` → `build_highway_route_extra.py` 순서로 자동 재생성합니다. 노선 편입·체인·노선 목록·폴리라인은 이 목록을 따라 격리합니다.
- 노선 지도의 속도 선은 `data/highway_sections.json`(구간별 도로 모양, `scripts/build_highway_sections.py`)에 실시간 속도를 `conzoneId`로 붙여 그린다. CCTV 노선명과 도로공사 노선명이 다르면 `HIGHWAY_ROUTE_ALIASES`(app.js)와 `ROUTE_ALIASES`(스크립트)를 함께 고친다. 속도가 없는 구간은 회색이며 원활(초록)로 칠하지 않는다.
- `#kakao-map svg`의 `max-width: none`을 지우면 공통 스타일(`max-width: 100%`) 때문에 노선 선이 전부 사라진다.
- 앱은 노선 폴리라인을 그릴 때 35km를 넘는 구간을 잇지 않고 끊어 그립니다(`splitHighwayRoutePath`). 이 방어를 되돌리면 안 됩니다.
- Quality Gate의 `scripts/validate_static_data.py`가 "그려지는 노선 폴리라인 최대 세그먼트 < 40km"를 검사합니다. 격리 목록이 원천과 어긋나면 실패하므로, 데이터를 교체한 뒤에는 guard를 다시 돌리세요.
- 실제로 끊긴 구간이 있는 노선(중부선 통영 구간, 세종포천선 안성 구간, 수도권제2순환선 파주·팔탄 구간)은 `data/route_geometry_allow.json`에 근거와 함께 예외로 적혀 있습니다. 근거 없이 늘리지 마세요.

---

## 3. 최근 완료된 개선 작업 내역 (2026-11)

1. **GitHub Actions CI/CD 안정화**:
   - 골든 카메라 매핑 누락(`L180075`, `L180206`) 및 오버라이드 충돌 해결.
   - [scripts/guard_data_preservation.py](file:///Users/pyw31337/Developer/cctv/scripts/guard_data_preservation.py)에 별칭 자동 치유, 골든 레코드 오버라이드 자동 복구 기능 내장.
   - Quality Gate 및 Deploy Pages 워크플로우 100% 정상 통과 체계 확립.
2. **Git 충돌 고질병 해결**:
   - `pull.rebase true` 및 `rebase.autoStash true` 적용으로 원격 동기화 자동화.
   - [.gitattributes](file:///Users/pyw31337/Developer/cctv/.gitattributes)를 통한 대용량 동적 JSON 파일 병합 충돌 방지.
3. **오프라인 캐싱 및 듀얼 폴백(Dual-Layer Fallback)**:
   - [js/app.js](file:///Users/pyw31337/Developer/cctv/js/app.js) 초기 로딩 시 `cctv_core.json` 실패 시 `cctv_data.json`으로 자동 폴백.
   - [sw.js](file:///Users/pyw31337/Developer/cctv/sw.js) Service Worker 정적 캐시 대상에 코어 데이터 추가.
4. **구리 수택동('제이헤어') 및 주변 카메라 복구**:
   - 제이헤어 20m 거리 최인접 카메라인 **'수택동4'(`GITS_6739`)**를 1순위로 지정.
   - 인근 핵심 카메라 4대('수택동4', '돌다리사거리', '세무서4', '왕숙교입구')가 4분할에 안정적으로 뜨도록 `applyLocalPlacePriority` 개편.
5. **영상 재생 중 화면 널뛰기/바뀜 방지 (전체 카메라 적용)**:
   - 버퍼링 시 즉시 카메라가 바뀌던 문제를 2회 제자리 재연결 후 전환으로 안정화.
   - 감시 타이머 3.5초 조기 판정을 8.0초로 완화.
   - 검색 중심점 기준 4.5km 지오펜스 엄격 적용으로 타 시/도로 튕겨 나가는 현상 원천 차단.
6. **부당하게 점검 중으로 분류된 경기도 GITS 카메라 889대 전량 복구**:
   - `stream_missing_latest_gits_ingest` 사유로 묶여 있던 889대를 `active`로 일괄 복구 완료.
   - [collectors/gits.py](file:///Users/pyw31337/Developer/cctv/collectors/gits.py) 수집 로직 보강.

---

## 4. 완료된 로드맵 및 향후 권장 작업 (Roadmap Progress)

### ✅ 완료된 로드맵 작업 (2026-11 구현 완료)
1. **[UX] 즐겨찾기 장소 카메라 고정 핀(Pin) 기능 완료**:
   - 4개 패널 상단에 `.panel-pin-btn` 핀 버튼 추가.
   - 클릭 시 `cctv_pinned_slots_v1` 로컬 스토리지에 저장되어, 새로고침 및 재방문 시에도 사용자가 원하는 카메라가 슬롯에 고정됨. 고정된 카메라는 Auto-Failover 시 임의 교체되지 않도록 보호.
2. **[성능] 모바일 공간 인덱스(GeoCell) 검색 최적화 완료**:
   - `getNearbyCandidates` 조회 시 18,174개 전체 배열 폴백 제거 및 LRU 캐시(`_geoCandidatesCache`) 도입으로 연산량 95% 이상 절감, 모바일 드래그/검색 프레임 드랍 원천 제거.
3. **[모니터링] GITS 프록시 헬스체크 고도화 완료**:
   - Sentinel 모니터링 배치([scripts/sentinel.py](file:///Users/pyw31337/Developer/cctv/scripts/sentinel.py))에서 GITS 카메라 검사 시 [cctv_runtime.py](file:///Users/pyw31337/Developer/cctv/cctv_runtime.py)의 `gits_proxy_base()`(Fly.dev 프록시)를 경유하여 실시간 검증하도록 고도화.
4. **[스트림] 구형 UTIC 플래시/ActiveX 잔재 제거 및 HLS 전환 완료**:
   - 구형 ActiveX/플래시 플러그인(`kind` K, 1, H, J, C)을 `isUnsupportedBrowserStream`에서 필터링하고 모던 HLS 우선 배정 체계 확립.

### ✅ 스키장·민간 제휴 웹캠 (2026-12-14)
- 매니페스트 `data/partner_cams.json` → `collectors/partner.py` → 세계 탭 `sourceType: "partner"`, '스키·레저' 칩(`state.worldTourTheme`). 도로 CCTV(`cctv_data.json`)와는 분리.
- 권한 없는 직접 재생은 링크 아웃으로 강등, `permission.note` 필수, 비시즌은 배지만(강등 금지). 자세한 규칙은 [docs/partner-cams.md](docs/partner-cams.md), 제휴 문안은 [docs/partner-outreach.md](docs/partner-outreach.md).
- Windy 한국 웹캠은 `WINDY_WEBCAMS_API_KEY` + `WORLD_TOUR_WINDY_KR_LIMIT` 로 켠다(기본 꺼짐).

### ✅ 세계 탭 재생 실패 판정: 일시적 vs 영구적 (2026-12-17)
- [scripts/failure_classifier.py](scripts/failure_classifier.py)가 숨겨진(재생 불가) 항목마다 증거로 판정한다. YouTube oEmbed 200 = 라이브만 꺼짐(일시적, 매일 재확인) · 401/403 = 임베드 금지(영구) · 404 = 삭제(영구) · 원본 페이지 404 = 사라짐(영구) · 원본 페이지는 정상인데 스트림만 404 = 카메라 꺼짐(일시적). 네트워크 오류·429·5xx 는 증거가 아니라 실패 횟수에 넣지 않는다.
- 썸네일은 '파일이 열린다'가 아니라 **해시가 바뀌는지**를 `data/world_tour_playability_history.json` 의 `thumb` 에 주기 수집해, 7일 이상 같으면 '멈춘 화면'으로 본다.
- 일시적 실패는 목록에 숨긴 채(`failureKind`/`failureCause`/`hiddenSince`/`nextReviewAt`) 남겨 매 감사마다 재검사하고, 다시 재생되면 표시를 지워 **자동 복구**한다. 영구 판정은 5회 연속 실패 후, 원인 불명은 14일, 일시적은 60일 넘게 계속될 때만 `retired` 로 옮기며 `retired` 도 증거 기반으로 재검토·복구한다.

- 수집기 보강(2026-12-20): 스카이라인은 플레이어 없는 목록 페이지('Live Cams in …')를 카메라로 받지 않고(`is_skyline_camera_page`), 예전에 들어온 목록 항목은 병합 단계에서 제거(`is_non_camera_item`). webcamhopper 는 페이지가 `/@핸들/live` 로 명시 링크한 YouTube 채널을 공식 Data API(`forHandle` → `search eventType=live`)로 풀어 라이브 videoId 를 얻는다(`resolve_youtube_handle_live`, 키 없으면 건너뜀, 실행당 `WORLD_TOUR_HANDLE_LIVE_LIMIT`=6개, 약 600 쿼터). 방송이 없으면 `youtubeChannelHandle` 만 남겨 판정기가 일시적으로 분류하고 매일 재시도한다. 스카이라인 Referer 우회(`enrich_world_tour_cams_v3.py`)는 확장하지 않는다.

### 🔮 향후 고려 가능한 확장 아이디어
- 지자체 신규 CCTV 오픈 시 다이렉트 HLS 매핑 확대.
- 야간 모드 및 다크 테마 사용자 정의 팔레트 확장.

---

## 5. 작업 완료 시 필수 검증 체크리스트 (Verification Checklist)

코드나 데이터를 수정한 에이전트는 커밋 전 아래 명령어를 순서대로 실행하여 무결성을 확인해야 합니다:

```bash
# 1. 자바스크립트 문법 검사
node --check js/app.js
node --check js/world-tour.js
node --check sw.js

# 2. 정적 데이터 및 워크플로우 무결성 검증
python scripts/validate_static_data.py
python scripts/validate_workflows.py

# 3. 시스템 무결성 5대 테스트 (지오펜스, 제이헤어/크라운모텔 핀포인트 등)
python scripts/verify_system_integrity.py

# 4. 데이터셋 보존 및 코어/확장 동기화 검증
python scripts/guard_data_preservation.py

# 5. 전체 단위 테스트 스위트 (144개 테스트 통과 필수)
python -m unittest discover -p 'test_*.py'
```

---

## 5-1. UTIC·Oracle 서버 운영 지식 (2026-12-22 조사)

- **Oracle 서버(`158.179.194.163`)는 git 저장소가 아니다.** `/home/ubuntu/cctv/server/app.py` 는 직접 복사된 파일이며 저장소 버전과 크기·내용이 크게 다르다. 서버 코드 변경은 파일을 덮어쓰지 말고 `ops/patch_utic_*.py` 같은 **멱등 패치 스크립트**로 적용한다(`ssh -i ~/.ssh/cctv_oracle ubuntu@... "python3 - /home/ubuntu/cctv/server/app.py" < 스크립트`). 적용 후 `sudo systemctl restart cctv`. 서비스 이름은 `cctv`, 실행은 gunicorn.
- `deploy-server.yml` 은 **Fly 앱만** 배포한다(수동 실행). Oracle 에는 반영되지 않는다. GitHub 시크릿 `UTIC_API_KEY` 도 Oracle 프로세스로 자동 전달되지 않는다. Oracle 의 키는 `/etc/cctv.env` + `/etc/systemd/system/cctv.service.d/env.conf` 로 주입한다(값은 채팅·Git 에 남기지 않는다).
- **UTIC JSP(`openDataCctvStream.jsp`) 추출**: 지자체별로 `var videoSrc = '...m3u8';` 또는 여수식 `videoSrc = '접두' + cctvId + '접미'`(cctvch 조건 분기)로 주소를 넣는다. `extract_utic_stream_url`(server/app.py)이 처리한다. 키 없이 더미 키로도 템플릿은 받을 수 있어 분석에 쓸 수 있다. 약 14종류(`I2`·`BB`·`Z9`·`ch` 등)는 JSP 에 재생 분기가 없고, 청주(`x`)는 상류가 "지원되지 않는 프로토콜" 오류를 낸다 — 이 경로로는 복구 불가.
- **측정 위치(vantage)에 주의**: GitHub 실행기는 해외 IP 라서 국내 서버(울산 `:7083`, NTIC 등)를 timeout 으로 오판한다. 국내 서버는 Oracle 프록시를 경유해 측정한다(`scripts/sentinel.py` 의 `NOWJEJU`·`TRENDWORLD`·`ULSAN`). 실패율을 믿기 전에 Oracle/국내 IP 에서 재현해 본다(`ops/probe_oracle_vantage.py`, `ops/probe_jeju_api.py`).
- **Oracle IP 를 막는 호스트**: 순천(`its.sc.go.kr:4443`, CORS `*`)은 `UTIC_DIRECT_HOSTS` 로 브라우저가 원본에서 직접 받게 리다이렉트한다. 제주 ITS(`jejuits.go.kr`)는 Oracle·Fly IP 를 차단하고 `media*.jejuits.go.kr:7001` 에도 Oracle 은 접속하지 못한다(국내 가정망은 통과). **제주는 원천 차단이 아니다** — 브라우저가 사이트에서 직접 재생한다. 아래 "제주 중계"로 해결했다.
- **제주 중계(2026-12-23)**: 가정망 Mac(24시간 켜진 기기)에서 `ops/jeju_relay/relay.py`(127.0.0.1:8765)가 제주 사이트 세션·토큰을 받아 재생목록·조각을 전달하고, SSH 역터널(`-R 127.0.0.1:8765`)로 Oracle 과 이어진다. Oracle `/jeju?id=` 는 `/jeju-relay/pl` 로 리다이렉트한다(`JEJU_RELAY_URL` 은 `/etc/cctv.env`). 설치는 `ops/jeju_relay/install_mac.sh`(LaunchAgent 2개), Oracle 은 `ops/patch_jeju_relay.py`(신규·업그레이드 멱등). 짧은 ID(`C92`, `W681`)는 사이트 현재 목록(`/list`)으로 해석하고 `jeju_id_map.json` 은 예비다. **중계가 꺼지면 제주 전체가 끊긴다** — 두 번째 기기를 같은 방식으로 설치하면 터널 포트 충돌(`ExitOnForwardFailure`)로 대기하다 자동 인수한다. 제주 사이트는 상업적 수집·재배포를 금지하므로 토큰을 대량으로 받지 않는다(토큰 45초 캐시, 검증은 동시 3개).
- **제주 요청 헤더**: `streamUrl.do` 는 브라우저와 같은 헤더(Origin, `Accept: application/json, text/javascript, */*; q=0.01`, charset 없는 `application/x-www-form-urlencoded`, `X-Requested-With`, Referer=`/jido/mainView.do?DEVICE_KIND=CCTV`)가 아니면 문자열 `error` 만 준다. 예전 "제주는 원천 문제" 판단은 이 헤더 누락에서 비롯된 오진이었다.
- **앱과 같은 경로로 점검한다**: 앱은 UTIC `kind=K` 제주 카메라를 `/jeju?id=<id>` 로 재생한다. 감사·되살리기(`audit_utic_broken.py`, `resurrect_utic.py`)도 같은 경로로 확인한다. `/utic` 로만 확인하면 멀쩡한 제주 274대가 `utic_audit_http_404` 가 된다. 되살리기는 Worker 가 아니라 **Oracle** 로 검증한다(Worker 는 새 추출기가 없어 404).
- **프로빙 주의**: 주소 점검에는 `cctv_data.json`(서비스 중 카탈로그)을 쓴다. `data/cctv_core.json` 은 오래된 스냅샷이라 KBS 토큰이 만료돼 있다(독도 403 오진의 원인). `manual_check` 카메라도 목록·지도에는 "점검 필요"로 **계속 보이며** 대체 영상 후보에서만 빠진다.
- **`/proxy` 502 가 간헐적이면 원본이 본문 전송 중 연결을 끊은 것이다**(`cctvsec.ktict.co.kr`, 2026-12-22 조각 실패율 Fly 18%, Oracle 3%). `fetch_upstream_buffered` 가 본문까지 3회 재시도한다. 502 의 `X-Proxy-Error` 헤더로 예외 종류를 확인한다. Oracle 에는 `ops/patch_proxy_body_retry.py` 로 적용한다.
- **GITS 404 는 두 종류다**(2026-12-22). ① koroad 등은 HLS 없이 팝업의 `<video src="gitsview...">` 로 30초 MP4(약 2분마다 교체)만 준다. 서버 `/gits` 와 앱(`playGitsClip`)이 이를 처리하며, LIVE 배지는 붙이지 않는다. ② `cctvsec` 재생목록은 스트림이 재시작할 때 약 1초간 404 를 낸다. `/proxy` 가 재시도한다. 팝업에 `<video>` 도 `!hls` 도 없으면 원본이 없는 카메라다.
- 순환 점검은 프록시 요청 제한(분당 120회)보다 빠르면 429 로 버려진다. GITS 는 `wait_for_gits_slot` 으로 속도를 맞춘다. 점검 로그의 `sampled cameras were not checked` 수를 확인한다.
- **도로공사 소통(`/highway-traffic`)이 멈추면 응답 코드부터 본다.** 2026-12-23 09:18 부터 정상 본문이 200 이 아니라 202 로 와서 서버가 전부 버렸다. 2xx 를 모두 받는다. Oracle 에는 `ops/patch_highway_traffic_2xx.py` 로 적용한다. 앱은 Oracle 값이 90분 넘게 낡으면 Fly 의 `/highway-traffic` 을 쓴다.
- Oracle 적용 순서: `ops/patch_proxy_body_retry.py` → `ops/patch_gits_mp4_and_404.py`.
- Z3(국도) 실패 기록 중 약 2/3 는 낡은 기록이다(캐시에 현재 주소가 있음). 나머지 1/3 은 KTICT 목록에서 제거된 카메라다.

---

## 6. 배포 및 Handoff 준수 사항

- 워크플로우나 스케줄러 변경 시 [WORKFLOW_HANDOFF.md](file:///Users/pyw31337/Developer/cctv/WORKFLOW_HANDOFF.md)와 캐노니컬 저장소(`https://github.com/pyw31337/macmini-workflow-handoff`)의 규칙을 반드시 준수합니다.
- 토큰, 시크릿 키, `.env` 파일은 절대로 커밋하지 않습니다.
- 작업 완료 후 명확한 커밋 메시지를 작성하고 `main` 브랜치에 안전하게 동기화합니다.
