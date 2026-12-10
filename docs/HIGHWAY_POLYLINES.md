# 고속도로 노선 실제 선형 (highway_polylines)

고속도로 카드 왼쪽의 56×59 미니 지도에 **실제 도로 선형**을 그린다.

## 왜
예전 카드는 `data/cctv_core.json`의 CCTV 좌표만 이어 그렸다. 카메라가 1~2대뿐인 노선
(중앙선지선·평택시흥선·평택화성선 등)은 점 하나로, 짧은 수도권 노선(경인선·제2경인선)은
전국 축척(1px≈7km)에서 1~2px짜리 점으로 보였다.

## 지금 방식
1. `scripts/build_highway_polylines.py`가 OSM 대한민국 추출본(Geofabrik PBF)에서
   `network=KR:expressway` 노선 관계(relation) 50개와 그 구성 way 좌표를 뽑는다.
2. way를 끝점으로 이어 붙여(stitch) 노선 폴리라인을 만들고, 카드가 쓰는 노선 이름 63개로 정규화한다.
   - 이름이 다른 레거시 구간 명칭(구리포천선·부산울산선·당진대전선·청주영덕선·익산포항선 등)은
     상위 관계에서 해당 노선 CCTV 위치 주변만 잘라 쓴다(`clip`).
   - OSM에 관계가 없는 노선은 이름이 같은 way 묶음으로 만든다(서부내륙선=익산평택고속도로,
     함양울산선 — 관계 선형에 창녕~밀양 개통 구간이 빠져 있다).
3. Douglas-Peucker 단순화 후 1/10000도 정수로 반올림해 `data/highway_polylines.json`(약 90KB)에 쓴다.
4. 카드(`js/app.js: renderHighwayRouteThumb`)는 노선 바운딩박스의 viewBox 폭이
   `HW_THUMB_ZOOM_SPAN`(16, 약 112km)보다 짧으면 **권역으로 확대**해 그리고,
   오른쪽 위에 전국 미니맵과 현재 권역 사각형을 함께 보여준다. 확대 카드 배경에는
   `data/korea_outline.json`의 시·도 경계(`provinces`)를 깐다.

## 재생성
    pip install osmium
    python3 scripts/build_highway_polylines.py            # PBF가 없으면 내려받는다(약 280MB, .cache/osm/)
    python3 scripts/build_highway_polylines.py --pbf 경로  # 이미 받은 PBF 사용
    python3 scripts/build_highway_polylines.py --check    # 기존 JSON과 CCTV 정합성만 검사

시·도 경계가 들어간 윤곽은 `python3 scripts/build_korea_outline.py`로 다시 만든다.

## 검증
- `python3 scripts/validate_static_data.py` — 좌표 범위(위도 33~39.5, 경도 124~132), 노선 수, bbox
- `python3 -m unittest test_highway_route_thumbnails` — 63개 노선 선형 존재, 카메라 1~2대 노선의
  실제 길이, 단거리 노선의 확대 기준·상호 구분, 미니맵 마크업
- 생성 스크립트가 노선별로 CCTV 위치와의 거리(중앙값)를 출력한다. 1km를 넘으면 경고 — 지금은 0개.

## 데이터 출처·라이선스
© OpenStreetMap 기여자, ODbL 1.0 (https://www.openstreetmap.org/copyright).
`data/highway_polylines.json`은 이 라이선스를 따라 배포한다.
