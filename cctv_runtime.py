"""Shared runtime configuration and camera identity helpers.

Keep environment lookups, proxy base URLs, and normalized camera identity
logic in one place so the collectors, proxy server, and utility scripts do not
duplicate the same constants.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unicodedata
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, quote, urlencode, urlparse, urlunparse

DEFAULT_PUBLIC_PROXY_BASE = "https://158.179.194.163.sslip.io"
DEFAULT_GITS_PROXY_BASE = "https://cctv-proxy-hoon-001.fly.dev"
DEFAULT_WORKER_PROXY_BASE = "https://cctv-proxy.pyw213.workers.dev"
# The cctv-quality telemetry Worker is not deployed (checked 2026-11-22), so the
# default quality endpoints are empty: quality views read the static snapshots and
# nothing posts telemetry. Set these (or the CCTV_QUALITY_* env vars) when it returns.
DEFAULT_QUALITY_TELEMETRY_ENDPOINT = ""
DEFAULT_QUALITY_SUMMARY_URL = ""
STREAM_MAPPING_REGISTRY_FILE = Path(__file__).resolve().parent / "data" / "stream_mappings.json"

# Verified Namyangju UTIC mapping. These IDs are deliberately keyed by the
# stable catalog camera ID, not by a mutable display name.
_DEFAULT_GOLDEN_STREAMS: dict[str, tuple[str, str]] = {
    "L180074": ("록원교회(웹)", "L180188"),
    "L180075": ("마석사거리(웹)", "L180111"),
    "L180076": ("마석윗3", "L180009"),
    "L180195": ("창현A앞4 (1)", "L180007"),
    "L180196": ("창현A앞4 (2)", "L180065"),
    "L180205": ("퇴계원사거리", "L180013"),
    "L180206": ("퇴계원사거리(웹)", "L180077"),
    "L180140": ("양정4 (1)", "L180076"),
    "L180141": ("양정4 (2)", "L180045"),
    "L180115": ("샛터3 (1)", "L180021"),
    "L180116": ("샛터3 (2)", "L180075"),
}

def load_locked_stream_mappings(path: Path = STREAM_MAPPING_REGISTRY_FILE) -> dict[str, tuple[str, str]]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        mappings = payload.get("mappings") if isinstance(payload, dict) else []
        result = {str(item["camera_id"]).upper(): (str(item["name"]), str(item["stream_id"]).upper())
                  for item in mappings if isinstance(item, dict) and item.get("locked") is True and item.get("status") == "verified"
                  and item.get("camera_id") and item.get("name") and item.get("stream_id")}
        return result or dict(_DEFAULT_GOLDEN_STREAMS)
    except (FileNotFoundError, json.JSONDecodeError, OSError, TypeError, KeyError):
        return dict(_DEFAULT_GOLDEN_STREAMS)

NAMYANGJU_GOLDEN_STREAMS: dict[str, tuple[str, str]] = load_locked_stream_mappings()
KNOWN_CAMERA_ID_ALIASES: dict[str, str] = {
    # Historical typo: the verified UTIC record is L933067.
    "L933066": "L933067",
    "L180077": "L180075",
    "L180213": "L180206",
}


def first_env(*names: str, default: Any = None) -> Any:
    for name in names:
        value = os.environ.get(name)
        if value is None:
            continue
        value = value.strip()
        if value:
            return value
    if os.environ.get("CCTV_DISABLE_KEYCHAIN") in {"1", "true", "yes", "on"}:
        return default
    # Local macOS collectors may keep provider credentials in Keychain instead
    # of a plaintext .env file. GitHub Actions/Linux never enters this path.
    keychain_service = None
    if any(name in {"UTIC_API_KEY", "UTIC_KEY"} for name in names):
        keychain_service = "cctv-UTIC_API_KEY"
    elif "ITS_API_KEY" in names:
        keychain_service = "cctv-ITS_API_KEY"
    if sys.platform == "darwin" and keychain_service:
        try:
            result = subprocess.run(
                ["/usr/bin/security", "find-generic-password", "-s", keychain_service, "-w"],
                check=False,
                capture_output=True,
                text=True,
                timeout=2,
            )
            key = result.stdout.strip()
            if result.returncode == 0 and key:
                return key
        except (OSError, subprocess.SubprocessError):
            pass
    return default


def require_env(*names: str) -> str:
    value = first_env(*names)
    if value is None:
        joined = ", ".join(names)
        raise RuntimeError(f"Missing required environment variable: {joined}")
    return value


def env_int(name: str, default: int) -> int:
    raw = first_env(name)
    if raw is None:
        return default
    try:
        return int(raw)
    except (TypeError, ValueError):
        return default


def env_float(name: str, default: float) -> float:
    raw = first_env(name)
    if raw is None:
        return default
    try:
        return float(raw)
    except (TypeError, ValueError):
        return default


def env_bool(name: str, default: bool = False) -> bool:
    raw = first_env(name)
    if raw is None:
        return default
    return raw.lower() in {"1", "true", "yes", "on", "y"}


def _normalize_base(value: Any) -> str:
    return str(value or "").strip().rstrip("/")


def public_proxy_base() -> str:
    return _normalize_base(
        first_env("CCTV_PUBLIC_PROXY_BASE", "PUBLIC_PROXY_BASE_URL", default=DEFAULT_PUBLIC_PROXY_BASE)
    ) or DEFAULT_PUBLIC_PROXY_BASE


def gits_proxy_base() -> str:
    return _normalize_base(
        first_env("CCTV_GITS_PROXY_BASE", "GITS_PROXY_BASE_URL", default=DEFAULT_GITS_PROXY_BASE)
    ) or DEFAULT_GITS_PROXY_BASE


def worker_proxy_base() -> str:
    return _normalize_base(
        first_env("CCTV_WORKER_PROXY_BASE", "WORKER_PROXY_BASE_URL", default=DEFAULT_WORKER_PROXY_BASE)
    ) or DEFAULT_WORKER_PROXY_BASE


def proxy_bases() -> list[str]:
    raw = first_env("CCTV_PROXY_BASES")
    if raw:
        bases = [_normalize_base(part) for part in raw.split(",")]
        bases = [base for base in bases if base]
    else:
        bases = [public_proxy_base(), worker_proxy_base()]

    seen = set()
    unique = []
    for base in bases:
        if base in seen:
            continue
        seen.add(base)
        unique.append(base)
    return unique


def proxy_prefix(base: str | None = None, route: str = "proxy") -> str:
    normalized_base = _normalize_base(base or public_proxy_base())
    return f"{normalized_base}/{route}?url="


def public_proxy_prefix(route: str = "proxy") -> str:
    return proxy_prefix(route=route)


def worker_proxy_prefix(route: str = "proxy") -> str:
    return proxy_prefix(worker_proxy_base(), route=route)


def quality_telemetry_endpoint() -> str:
    return first_env(
        "CCTV_QUALITY_TELEMETRY_ENDPOINT",
        default=DEFAULT_QUALITY_TELEMETRY_ENDPOINT,
    )


def quality_summary_url() -> str:
    return first_env("CCTV_QUALITY_SUMMARY_URL", default=DEFAULT_QUALITY_SUMMARY_URL)


def canary_status_url() -> str:
    return first_env("CCTV_CANARY_STATUS_URL", default=f"{public_proxy_base()}/canary-status")


def slugify(value: Any, fallback: str = "camera") -> str:
    normalized = unicodedata.normalize("NFKD", str(value or ""))
    ascii_only = normalized.encode("ascii", "ignore").decode("ascii")
    slug = re.sub(r"[^a-zA-Z0-9]+", "-", ascii_only).strip("-").lower()
    return slug or fallback


def _coerce_text(value: Any) -> str:
    if value is None:
        return ""
    return str(value).strip()


def _is_number(value: Any) -> bool:
    try:
        float(value)
        return True
    except (TypeError, ValueError):
        return False


def camera_source_id(item: dict[str, Any]) -> str:
    for key in ("original_id", "source_id", "id", "cctvid", "cctvId", "DEVICE_ID", "CCTVID"):
        value = _coerce_text(item.get(key))
        if value:
            return value
    return ""


def camera_identity(item: dict[str, Any]) -> str:
    source = _coerce_text(item.get("source")).upper() or "UNKNOWN"
    source_id = camera_source_id(item)
    if source_id:
        return f"{source}:{source_id}"

    name = slugify(
        item.get("name")
        or item.get("cctvName")
        or item.get("CCTVNAME")
        or item.get("title")
        or item.get("label"),
        fallback="camera",
    )
    lat = item.get("lat")
    lng = item.get("lng")
    if _is_number(lat) and _is_number(lng):
        return f"{source}:{name}:{float(lat):.6f}:{float(lng):.6f}"
    return f"{source}:{name}"


def stream_id_from_url(url: Any) -> str:
    """Extract a provider stream ID from a direct media or UTIC URL."""
    value = str(url or "")
    media_match = re.search(r"/media/(L\d+)(?:/|$)", value, re.IGNORECASE)
    if media_match:
        return media_match.group(1).upper()
    try:
        from urllib.parse import parse_qs, urlparse

        query_id = parse_qs(urlparse(value).query).get("id", [""])[0]
        match = re.fullmatch(r"(L\d+)", query_id.strip(), re.IGNORECASE)
        return match.group(1).upper() if match else ""
    except (TypeError, ValueError):
        return ""


def url_camera_id(url: Any) -> str:
    """Extract a stable camera ID from a UTIC URL when it is present."""
    try:
        from urllib.parse import parse_qs, urlparse

        value = parse_qs(urlparse(str(url or "")).query).get("cctvid", [""])[0].strip()
        return value.upper()
    except (TypeError, ValueError):
        return ""


def apply_camera_id_aliases(items: list[dict[str, Any]]) -> int:
    """Normalize known catalog ID typos before overrides and validation run."""
    changed = 0
    ids = {str(item.get("id") or "").upper() for item in items}
    for item in items:
        current = str(item.get("id") or "").upper()
        canonical = KNOWN_CAMERA_ID_ALIASES.get(current)
        if not canonical or canonical in ids:
            continue
        item["id"] = canonical
        source = str(item.get("source") or "").upper()
        if item.get("canonical_id") in {current, f"{source}:{current}"}:
            item["canonical_id"] = f"{source}:{canonical}" if source else canonical
        if item.get("original_id") == current:
            item["original_id"] = canonical
        if item.get("source_id") == current:
            item["source_id"] = canonical
        changed += 1
        ids.add(canonical)
    return changed


def validate_stream_identity(items: list[dict[str, Any]]) -> list[str]:
    """Reject records whose URL disagrees with declared camera/stream identity."""
    errors: list[str] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        camera_id = str(item.get("id") or "").strip().upper()
        source = str(item.get("source") or "").strip().upper()
        url = item.get("url") or item.get("directUrl")
        embedded_id = url_camera_id(url)
        if source == "UTIC" and embedded_id and embedded_id != camera_id:
            errors.append(f"{camera_id}: URL cctvid={embedded_id}")
        declared = str(item.get("stream_id") or item.get("golden_stream_id") or "").upper()
        actual = stream_id_from_url(url)
        if declared and actual and declared != actual:
            errors.append(f"{camera_id}: declared stream={declared}, URL stream={actual}")
    return errors


def apply_namyangju_golden_mappings(items: list[dict[str, Any]]) -> int:
    """Apply verified Namyangju stream IDs without changing other providers."""
    changed = 0
    for item in items:
        camera_id = str(item.get("id") or "").strip().upper()
        mapping = NAMYANGJU_GOLDEN_STREAMS.get(camera_id)
        if not mapping or str(item.get("source") or "").upper() != "UTIC":
            continue

        expected_name, stream_id = mapping
        expected_url = f"https://211.57.45.101/media/{stream_id}/chunklist.m3u8"
        if item.get("name") != expected_name:
            item["name"] = expected_name
            changed += 1
        if item.get("url") != expected_url or item.get("directUrl") != expected_url:
            item["url"] = expected_url
            item["directUrl"] = expected_url
            changed += 1

        tags = list(item.get("tags") or [])
        for tag in ("direct_source", "locked_mapping", "golden_namyangju"):
            if tag not in tags:
                tags.append(tag)
        item["tags"] = tags
        item["stream_id"] = stream_id
        item["mapping_locked"] = True
        item["mapping_status"] = "verified"
        item["golden_stream_id"] = stream_id
    return changed


DEFAULT_OVERRIDES_FILE = Path(__file__).resolve().parent / "cctv_overrides.json"

# 노선 CCTV 실좌표 보정표. UTIC는 cctv id를 수시로 재부여하므로(2026-12-09 실측:
# 하루 사이 id↔이름 8,254건 변경) 좌표는 id가 아니라 카메라 이름으로 고정한다.
DEFAULT_ROUTE_COORD_FIXES_FILE = Path(__file__).resolve().parent / "data" / "route_coord_fixes.json"
_ROUTE_FIX_NAME_SUFFIX = re.compile(r"\s*\(\d+\)\s*$")


def _normalize_route_fix_name(value: Any) -> str:
    text = str(value or "").strip()
    # rename_multiview_cameras가 붙이는 '이름 (2)' 접미사는 같은 지점 카메라라 같은 보정을 쓴다.
    return _ROUTE_FIX_NAME_SUFFIX.sub("", text)


def load_route_coord_fixes(path: str | Path = DEFAULT_ROUTE_COORD_FIXES_FILE) -> dict[str, tuple[float, float]]:
    """이름 -> (lat, lng). 파일이 없거나 형식이 깨졌으면 빈 표를 돌려준다."""
    try:
        with open(path, "r", encoding="utf-8") as handle:
            document = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return {}
    fixes = document.get("fixes") if isinstance(document, dict) else None
    if not isinstance(fixes, dict):
        return {}
    table: dict[str, tuple[float, float]] = {}
    for name, spec in fixes.items():
        if not isinstance(spec, dict):
            continue
        try:
            lat = float(spec["lat"])
            lng = float(spec["lng"])
        except (KeyError, TypeError, ValueError):
            continue
        if not (-90 <= lat <= 90 and -180 <= lng <= 180):
            continue
        table[_normalize_route_fix_name(name)] = (lat, lng)
    return table


def apply_route_coord_fixes(
    items: list[dict[str, Any]],
    fix_file: str | Path = DEFAULT_ROUTE_COORD_FIXES_FILE,
) -> int:
    """검증된 실좌표가 있는 카메라만 이름으로 찾아 좌표를 바로잡는다. 바꾼 대수 반환."""
    table = load_route_coord_fixes(fix_file)
    if not table:
        return 0
    changed = 0
    for item in items:
        if not isinstance(item, dict):
            continue
        target = table.get(_normalize_route_fix_name(item.get("name")))
        if target is None:
            continue
        lat, lng = target
        try:
            if abs(float(item.get("lat")) - lat) < 1e-9 and abs(float(item.get("lng")) - lng) < 1e-9:
                continue
        except (TypeError, ValueError):
            pass
        item["lat"] = lat
        item["lng"] = lng
        changed += 1
    return changed


def load_route_tag_fixes(path: str | Path = DEFAULT_ROUTE_COORD_FIXES_FILE) -> dict[str, str]:
    """이름 -> 바로잡을 노선명. route_coord_fixes.json 의 route_tags 절을 읽는다.

    원천이 구간 이름(예: 구리포천선)으로 내려주지만 실제 도로는 다른 노선
    (수도권제2순환선)인 카메라를 바로잡는다. 좌표 보정과 달리 이름표만 바꾼다.
    """
    try:
        with open(path, "r", encoding="utf-8") as handle:
            document = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return {}
    tags = document.get("route_tags") if isinstance(document, dict) else None
    if not isinstance(tags, dict):
        return {}
    table: dict[str, str] = {}
    for name, spec in tags.items():
        if isinstance(spec, str):
            route = spec
        elif isinstance(spec, dict):
            route = str(spec.get("route") or "")
        else:
            continue
        route = route.replace(" ", "").strip()
        if not route:
            continue
        table[_normalize_route_fix_name(name)] = route
    return table


_ROUTE_TAG_PREFIX = re.compile(r"^\s*\[([^\]]+)\]")


def apply_route_tag_fixes(
    items: list[dict[str, Any]],
    fix_file: str | Path = DEFAULT_ROUTE_COORD_FIXES_FILE,
) -> int:
    """이름표의 `[노선]`을 검증된 노선으로 바꿔 준다. 바꾼 대수 반환."""
    table = load_route_tag_fixes(fix_file)
    if not table:
        return 0
    changed = 0
    for item in items:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "")
        target = table.get(_normalize_route_fix_name(name))
        if not target:
            continue
        match = _ROUTE_TAG_PREFIX.match(name)
        if not match:
            continue
        if re.sub(r"\([^)]*\)", "", match.group(1)).replace(" ", "").strip() == target:
            continue
        item["name"] = name[:match.start()] + "[" + target + "]" + name[match.end():]
        changed += 1
    return changed


def apply_golden_overrides(
    items: list[dict[str, Any]],
    override_file: str | Path = DEFAULT_OVERRIDES_FILE,
) -> int:
    override_path = Path(override_file)
    if not override_path.is_file():
        return 0

    try:
        with open(override_path, "r", encoding="utf-8") as f:
            overrides = json.load(f)
        override_map = {item["id"]: item for item in overrides if isinstance(item, dict) and item.get("id")}

        override_count = 0
        for item in items:
            if not isinstance(item, dict):
                continue
            item_id = str(item.get("id") or "").strip()
            if item_id not in override_map:
                continue
            ovr = override_map[item_id]
            for key in (
                "url",
                "directUrl",
                "name",
                "aspectRatio",
                "status",
                "lat",
                "lng",
                "address",
                "canonical_id",
                "original_id",
                "source_id",
                "stream_id",
                "golden_stream_id",
                "health_reason",
                "health_checked_at",
            ):
                if key in ovr:
                    item[key] = ovr[key]
            override_count += 1
        return override_count
    except Exception as exc:
        print(f"Warning: Failed to apply golden overrides: {exc}")
        return 0


def validate_namyangju_golden_mappings(
    items: list[dict[str, Any]], *, require_all: bool = False
) -> list[str]:
    """Return data-integrity errors for known Namyangju camera mappings."""
    by_id = {
        str(item.get("id") or "").strip().upper(): item
        for item in items
        if isinstance(item, dict)
    }
    errors: list[str] = []
    for camera_id, (expected_name, expected_stream) in NAMYANGJU_GOLDEN_STREAMS.items():
        item = by_id.get(camera_id)
        if item is None:
            if require_all:
                errors.append(f"{camera_id}: missing golden camera")
            continue
        if str(item.get("source") or "").upper() != "UTIC":
            errors.append(f"{camera_id}: unexpected source={item.get('source')!r}")
        if item.get("name") != expected_name:
            errors.append(f"{camera_id}: name={item.get('name')!r}, expected={expected_name!r}")
        actual_stream = stream_id_from_url(item.get("directUrl") or item.get("url"))
        if actual_stream != expected_stream:
            errors.append(f"{camera_id}: stream={actual_stream or '<missing>'}, expected={expected_stream}")
        declared = str(item.get("stream_id") or item.get("golden_stream_id") or "").upper()
        if declared and declared != expected_stream:
            errors.append(f"{camera_id}: declared stream={declared}, expected={expected_stream}")
    return errors

def stream_playback_key(url: Any) -> str:
    value = str(url or "").strip()
    stream_id = stream_id_from_url(value)
    if stream_id:
        return f"{(urlparse(value).hostname or '').lower()}:{stream_id}"
    parsed = urlparse(value)
    return urlunparse((parsed.scheme.lower(), parsed.netloc.lower(), parsed.path, "", "")) if parsed.scheme and parsed.netloc else ""

def validate_stream_mapping_registry(items: list[dict[str, Any]] | None, path: Path = STREAM_MAPPING_REGISTRY_FILE) -> list[str]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        mappings = payload.get("mappings") if isinstance(payload, dict) else None
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return [f"missing or invalid mapping registry: {path}"]
    if not isinstance(mappings, list): return ["mapping registry must contain a mappings list"]
    by_id = {str(item.get("id") or "").upper(): item for item in (items or []) if isinstance(item, dict)}
    errors, seen = [], {}
    for entry in mappings:
        if not isinstance(entry, dict): errors.append("mapping registry contains a non-object entry"); continue
        cid, sid = str(entry.get("camera_id") or "").upper(), str(entry.get("stream_id") or "").upper()
        if not cid or not sid or entry.get("locked") is not True or entry.get("status") != "verified": errors.append(f"{cid or '<missing>'}: mapping must be locked and verified"); continue
        if sid in seen and seen[sid] != cid: errors.append(f"{cid}: stream {sid} is already mapped to {seen[sid]}")
        seen[sid] = cid
        item = by_id.get(cid)
        if items is None: continue
        if not item: errors.append(f"{cid}: missing mapped camera"); continue
        if str(item.get("source") or "").upper() != str(entry.get("source") or "").upper(): errors.append(f"{cid}: source mismatch")
        if item.get("name") != entry.get("name"): errors.append(f"{cid}: name mismatch")
        if stream_id_from_url(item.get("directUrl") or item.get("url")) != sid: errors.append(f"{cid}: stream mismatch")
        for coordinate in ("lat", "lng"):
            try:
                if abs(float(item.get(coordinate)) - float(entry.get(coordinate))) > 0.001: errors.append(f"{cid}: {coordinate} mismatch")
            except (TypeError, ValueError): errors.append(f"{cid}: missing {coordinate}")
    return errors

def validate_unique_playback_streams(items: list[dict[str, Any]]) -> list[str]:
    seen, errors = {}, []
    for item in items:
        key, cid = stream_playback_key(item.get("directUrl") or item.get("url")), str(item.get("id") or "<missing>")
        if key and key in seen and seen[key] != cid: errors.append(f"duplicate playback stream {key}: {seen[key]} and {cid}")
        if key: seen[key] = cid
    return errors


def build_proxy_url(base: str, target_url: str, route: str = "proxy") -> str:
    normalized_base = _normalize_base(base or public_proxy_base())
    return f"{normalized_base}/{route}?url={quote(str(target_url), safe='')}"


def append_query_parameter(url: str, name: str, value: Any) -> str:
    """Return a URL with one query parameter appended when it is absent."""
    parsed = urlparse(str(url))
    query = parse_qsl(parsed.query, keep_blank_values=True)
    if any(existing_name.lower() == name.lower() for existing_name, _ in query):
        return str(url)
    query.append((name, str(value)))
    return urlunparse(parsed._replace(query=urlencode(query, doseq=True)))


def remove_query_parameter(url: str, name: str) -> str:
    parsed = urlparse(str(url))
    query = [
        (existing_name, existing_value)
        for existing_name, existing_value in parse_qsl(parsed.query, keep_blank_values=True)
        if existing_name.lower() != name.lower()
    ]
    return urlunparse(parsed._replace(query=urlencode(query, doseq=True)))


def sanitize_utic_payload(value: Any) -> Any:
    """Remove UTIC credentials recursively before a payload is persisted."""
    if isinstance(value, dict):
        return {key: sanitize_utic_payload(item) for key, item in value.items()}
    if isinstance(value, list):
        return [sanitize_utic_payload(item) for item in value]
    if isinstance(value, str) and value.startswith(('http://', 'https://')):
        try:
            if urlparse(value).hostname == 'www.utic.go.kr':
                return remove_query_parameter(value, 'key')
        except ValueError:
            pass
    return value


def atomic_write_text(path: Any, content: str) -> None:
    """Write a complete file before replacing the destination atomically."""
    destination = os.fspath(path)
    parent = os.path.dirname(destination) or "."
    os.makedirs(parent, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=f".{os.path.basename(destination)}.", suffix=".tmp", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, destination)
    except Exception:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise


def atomic_write_json(path: Any, payload: Any, *, sort_keys: bool = True) -> None:
    atomic_write_text(
        path,
        json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=sort_keys) + "\n",
    )
