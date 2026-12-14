# 스키장·리조트·민간 제휴 웹캠 (partner)

세계 탭(`data/world_tour_cams.json`)에 `sourceType: "partner"` 로 들어가는 스키장·리조트·민간 웹캠 체계.
도로 CCTV(`cctv_data.json`)와 섞지 않는다 — 골든 카메라·보존 가드와 무관하다.

## 데이터 흐름

`data/partner_cams.json` (사람이 관리) → `collectors/partner.py` (검증·변환) →
`scripts/build_world_tour_cams.py` 의 `partner` 단계 → `world_tour_cams.json` → 세계 탭 **스키·레저** 칩.

## 권한 등급 (`permission.status`)

| 등급 | 의미 | 허용 재생 |
| --- | --- | --- |
| `public_link_only` | 공식 공개 페이지만 확인 | 링크 아웃 |
| `requested` | 제휴 문의 발송 | 링크 아웃 |
| `official_embed` | 업체가 임베드 허용(YouTube 등) | youtube / iframe |
| `granted` | 서면(이메일) 허락 + `granted_at` + `attribution` | hls / snapshot / iframe |

- 모든 항목은 `permission.note`(근거) 필수. 없으면 CI(`test_partner_cams.py`)가 실패한다.
- 권한이 모자란 직접 재생은 삭제하지 않고 **링크 아웃으로 강등**한다.
- `category: "business"`(상가·공장 등 일반 민간)는 `granted` 만 허용. 개인정보보호법상 동의 없는 수집 금지.
- 로그인·토큰·Referer 검사를 우회하는 수집은 하지 않는다. 페이지에 노출된 스트림 주소를 `play_url` 에 넣는 것은 허락 후에만.
- 비시즌(`seasonal.months` 밖)은 카드에 '비시즌' 배지만 달고 **강등·삭제하지 않는다**(AGENT_HANDOFF 불변 원칙 ②).

## 항목 추가 방법

1. 업체 공식 공개 페이지를 확인하고 `partner_cams.json` 에 `link` 로 추가(`public_link_only`).
2. 제휴 문의(`docs/partner-outreach.md`) → 허락을 받으면 `permission` 을 `granted` 로 올리고 `embed_type`/`play_url` 지정.
3. `python -m unittest test_partner_cams` 통과 확인 후, `python scripts/build_world_tour_cams.py` 또는 해당 항목만 `world_tour_cams.json` 에 병합.

## Windy 한국 웹캠 (2단계)

`WINDY_WEBCAMS_API_KEY` 와 `WORLD_TOUR_WINDY_KR_LIMIT`(기본 0=꺼짐)을 설정하면 `windy_kr` 단계가 `countries=KR` 로 수집한다.
제목에 스키·슬로프·리조트가 있으면 `ski` 태그. Windy 이미지는 미리보기라 영상 증거가 아니며 출처 표기가 필요하다.
키는 GitHub Secrets/환경변수로만 관리하고 커밋하지 않는다.

## 스냅샷 재생

`embed_type: "snapshot"`(+`refresh_ms`)은 기존 `initWorldTourSnapshotRefresh` 가 주기 갱신한다. 제휴(partner) 항목만 '정지 이미지 제외' 정책의 예외다.
