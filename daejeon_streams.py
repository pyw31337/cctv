"""대전 교통센터 카메라 번호(CCTVnn) → 영상 서버의 폴더·이름.

영상 주소는 https://tportal.daejeon.go.kr:37084/{폴더}/media/{이름}/{이름}_{시각}.000.mp4 다.
대부분 번호와 이름이 같고 50 이하는 01, 그 위는 02 폴더지만 아래 20대는 다르다.
출처: 대전시 목록 API 의 cctvUrl(192.168.12.101 = 01, .102 = 02)을 국내망에서 확인(2026-12-22).
UTIC 의 cctvip(118/119)·cctvpasswd 도 용문역(_SVR)을 빼고 모두 같은 값이다.
"""
from __future__ import annotations

import re

MEDIA_ROOT = "https://tportal.daejeon.go.kr:37084"
EXCEPTIONS = {
    **{n: ("02", f"CTV{n:04d}") for n in range(41, 51)},
    47: ("02", "CTV0047_SVR"),
    **{n: ("01", f"CTV{n - 37:04d}") for n in range(78, 82)},
    **{n: ("02", f"CTV{n - 4:04d}") for n in range(82, 88)},
}
_HOST_FOLDERS = {"192.168.12.101": "01", "192.168.12.102": "02"}
_LIST_URL = re.compile(r"//([\d.]+)/media/(CTV\w+)/")
_MEDIA_URL = re.compile(r"/(0[12])/media/CTV\w+/CTV\w+?_(\d{8}\.\d{6})")


def stream_for(matrix_id: str, list_url: str = "") -> tuple[str, str] | None:
    """(폴더, 이름). 목록 API 가 준 주소가 있으면 그것을, 없으면 확인된 표를 쓴다."""
    match = _LIST_URL.search(list_url or "")
    if match and match[1] in _HOST_FOLDERS:
        return _HOST_FOLDERS[match[1]], match[2]
    number = re.fullmatch(r"CCTV(\d+)", str(matrix_id or "").strip(), re.I)
    if not number:
        return None
    n = int(number[1])
    return EXCEPTIONS.get(n) or ("01" if n < 51 else "02", f"CTV{n:04d}")


def build_url(folder: str, name: str, stamp: str) -> str:
    return f"{MEDIA_ROOT}/{folder}/media/{name}/{name}_{stamp}.000.mp4"


def is_daejeon_camera(item: dict) -> bool:
    """브라우저가 대전 영상 서버에서 직접 재생하는 카메라인가. 점검 서버는 접속할 수 없다."""
    if item.get("source") == "DAEJEON_ITS":
        return True
    return (
        item.get("source") == "UTIC"
        and str(item.get("id") or "").startswith("E07")
        and "kind=E&" in str(item.get("url") or "") + "&"
    )


def apply_stream_names(items: list[dict]) -> int:
    """저장된 주소의 폴더·이름을 실제 값으로 맞춘다. 시각은 앱이 재생할 때 다시 만든다."""
    changed = 0
    for item in items:
        url = str(item.get("url") or "")
        if item.get("source") == "DAEJEON_ITS":
            stream, match = stream_for(item.get("original_id")), _MEDIA_URL.search(url)
            fixed = build_url(*stream, match[2]) if stream and match else url
        elif is_daejeon_camera(item) and "cctvip=119&" in url:
            fixed = re.sub(r"(cctvpasswd=CTV0047)(?=&|$)", r"\1_SVR", url)
        else:
            continue
        if fixed != url:
            item["url"] = fixed
            changed += 1
    return changed
