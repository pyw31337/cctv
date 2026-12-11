"""Pre-verification probe for resolved playback URLs (PLAN.md §3.2/§4.1).

Before ``/resolve`` returns a URL, the server proves the URL is alive:
fetch the playlist, then HEAD the first media segment. A URL that fails
the probe is reported as a typed failure instead of being handed to the
client to fail on.

Scope rules (kept deliberately narrow):

* Only URLs the server itself resolved (provider resolvers) or read from
  the server-side catalog are probed. Client-supplied ``url`` hint values
  are never fetched here (they are only echoed as ``fallback.direct_url``
  when they came from the catalog).
* SSRF guard mirrors ``server/app.py`` ``_is_safe_network_target``:
  http/https only, no credentials in the URL, no localhost/private/
  link-local/multicast/reserved targets, and every resolved IP of a
  hostname must be public.
* Timeouts are always bounded by the caller's ``Deadline`` (PLAN §4.1:
  the probe lives inside the 8s resolve budget).
* Results are cached briefly (default 180s) so a grid of 4 cameras that
  resolves the same stream twice does not re-probe upstream twice.

Only ``requests`` is required besides the stdlib, matching ``server/app.py``.
"""

from __future__ import annotations

import ipaddress
import socket
import threading
import time
from urllib.parse import urlparse

import requests

# Per-hop caps inside the resolve deadline (seconds). The playlist is the
# expensive hop; the segment check is a cheap HEAD (or 1-byte ranged GET
# when the upstream refuses HEAD, which some segment hosts do).
PLAYLIST_CONNECT_TIMEOUT_S = 2.0
PLAYLIST_READ_TIMEOUT_S = 3.0
SEGMENT_CONNECT_TIMEOUT_S = 2.0
SEGMENT_READ_TIMEOUT_S = 2.0

MAX_PLAYLIST_BYTES = 2 * 1024 * 1024  # a playlist is small text; anything larger is not one

DEFAULT_PROBE_CACHE_TTL_S = 180
DEFAULT_PROBE_CACHE_MAX_ENTRIES = 256

_BROWSER_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)


class ProbeResult:
    """Outcome of one pre-verification probe."""

    def __init__(self, ok: bool, kind: str, detail: str, checked_at: float | None = None):
        self.ok = ok
        self.kind = kind  # 'hls' | 'mp4' | 'other'
        self.detail = detail
        self.checked_at = checked_at if checked_at is not None else time.time()

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"ProbeResult(ok={self.ok!r}, kind={self.kind!r}, detail={self.detail!r})"


def _ip_is_public(ip_text: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip_text)
    except ValueError:
        return False
    return not (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    )


def is_safe_probe_target(target_url: str) -> bool:
    """Public-address guard mirroring ``app.py`` ``_is_safe_network_target``.

    Returns False for anything that is not a public http(s) target.
    """
    try:
        parsed = urlparse(target_url)
    except Exception:
        return False
    if parsed.scheme not in {"http", "https"}:
        return False
    if not parsed.hostname or parsed.username or parsed.password:
        return False
    hostname = parsed.hostname.strip().lower()
    if hostname in {"localhost", "localhost.localdomain"}:
        return False
    if hostname.endswith((".local", ".internal", ".lan", ".home", ".test")):
        return False
    try:
        parsed_ip = ipaddress.ip_address(hostname)
    except ValueError:
        parsed_ip = None
    if parsed_ip is not None:
        return _ip_is_public(hostname)
    try:
        infos = socket.getaddrinfo(hostname, None, proto=socket.IPPROTO_TCP)
    except socket.gaierror:
        return False
    ips = {info[4][0] for info in infos if info[4]}
    if not ips:
        return False
    return all(_ip_is_public(ip) for ip in ips)


def _first_segment_url(playlist_text: str, playlist_url: str) -> str | None:
    """First non-directive, non-empty line of an m3u8 playlist, absolutized."""
    from urllib.parse import urljoin

    for line in playlist_text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        return urljoin(playlist_url, line)
    return None


def _head_or_ranged_get(url: str, timeout: tuple[float, float]):
    """HEAD first; fall back to a 1-byte ranged GET (some hosts reject HEAD)."""
    try:
        resp = requests.head(url, timeout=timeout, allow_redirects=True,
                             headers={"User-Agent": _BROWSER_UA})
        if resp.status_code < 400:
            return resp
        resp.close()
    except requests.RequestException:
        pass
    return requests.get(url, timeout=timeout, allow_redirects=True, stream=True,
                        headers={"User-Agent": _BROWSER_UA, "Range": "bytes=0-1"})


def verify_playable_url(url: str, deadline, session: requests.Session | None = None) -> ProbeResult:
    """Probe ``url`` inside ``deadline`` (a ``resolve_contract.Deadline``).

    * ``.m3u8`` (or a playlist-looking response): fetch the playlist, then
      HEAD the first segment. Both hops must succeed.
    * ``.mp4``: HEAD / 1-byte ranged GET must return 200/206.
    * Anything else: not probed (e.g. YouTube watch pages); ``ok`` is False
      with detail ``not-probed`` so callers can distinguish "failed" from
      "not applicable" — the resolver decides whether to return it anyway.

    Never raises for upstream failures; those become ``ok=False`` results.
    Only a caller-side programming error (bad URL type) raises ValueError.
    """
    if not isinstance(url, str) or not url:
        raise ValueError("probe needs a non-empty URL string")
    path = urlparse(url).path.lower()
    is_playlist = path.endswith(".m3u8")
    is_mp4 = path.endswith(".mp4")
    kind = "hls" if is_playlist else ("mp4" if is_mp4 else "other")

    if not is_safe_probe_target(url):
        return ProbeResult(False, kind, "unsafe-target")

    fetch = session or requests
    try:
        if is_playlist:
            timeout = (
                min(PLAYLIST_CONNECT_TIMEOUT_S, deadline.timeout_for(PLAYLIST_CONNECT_TIMEOUT_S)),
                min(PLAYLIST_READ_TIMEOUT_S, deadline.timeout_for(PLAYLIST_READ_TIMEOUT_S)),
            )
            if timeout[0] <= 0 or timeout[1] <= 0:
                return ProbeResult(False, kind, "deadline-exceeded")
            resp = fetch.get(url, timeout=timeout, headers={"User-Agent": _BROWSER_UA},
                             allow_redirects=True, stream=True)
            try:
                if resp.status_code >= 400:
                    return ProbeResult(False, kind, f"playlist-http-{resp.status_code}")
                content_type = (resp.headers.get("Content-Type") or "").lower()
                body = resp.raw.read(MAX_PLAYLIST_BYTES + 1, decode_content=True) \
                    if hasattr(resp, "raw") else resp.content[: MAX_PLAYLIST_BYTES + 1]
                if len(body) > MAX_PLAYLIST_BYTES:
                    return ProbeResult(False, kind, "playlist-too-large")
                text = body.decode("utf-8", "replace")
                if "#EXTM3U" not in text and "mpegurl" not in content_type \
                        and ".ts" not in text and ".m3u8" not in text:
                    return ProbeResult(False, kind, "not-a-playlist")
                segment_url = _first_segment_url(text, resp.url)
                if not segment_url:
                    return ProbeResult(False, kind, "playlist-empty")
            finally:
                resp.close()
            if not is_safe_probe_target(segment_url):
                return ProbeResult(False, kind, "unsafe-segment-target")
            seg_timeout = (
                min(SEGMENT_CONNECT_TIMEOUT_S, deadline.timeout_for(SEGMENT_CONNECT_TIMEOUT_S)),
                min(SEGMENT_READ_TIMEOUT_S, deadline.timeout_for(SEGMENT_READ_TIMEOUT_S)),
            )
            if seg_timeout[0] <= 0 or seg_timeout[1] <= 0:
                return ProbeResult(False, kind, "deadline-exceeded")
            seg = _head_or_ranged_get(segment_url, seg_timeout)
            try:
                if seg.status_code >= 400:
                    return ProbeResult(False, kind, f"segment-http-{seg.status_code}")
            finally:
                seg.close()
            return ProbeResult(True, kind, "playlist+segment-ok")

        if is_mp4:
            timeout = (
                min(SEGMENT_CONNECT_TIMEOUT_S, deadline.timeout_for(SEGMENT_CONNECT_TIMEOUT_S)),
                min(SEGMENT_READ_TIMEOUT_S, deadline.timeout_for(SEGMENT_READ_TIMEOUT_S)),
            )
            if timeout[0] <= 0 or timeout[1] <= 0:
                return ProbeResult(False, kind, "deadline-exceeded")
            resp = _head_or_ranged_get(url, timeout)
            try:
                if resp.status_code >= 400:
                    return ProbeResult(False, kind, f"mp4-http-{resp.status_code}")
            finally:
                resp.close()
            return ProbeResult(True, kind, "mp4-ok")

        return ProbeResult(False, kind, "not-probed")
    except (requests.RequestException, socket.gaierror, TimeoutError) as exc:
        return ProbeResult(False, kind, f"probe-error:{type(exc).__name__}")


class ProbeCache:
    """Tiny TTL cache for probe results (thread-safe)."""

    def __init__(self, ttl_s: float = DEFAULT_PROBE_CACHE_TTL_S,
                 max_entries: int = DEFAULT_PROBE_CACHE_MAX_ENTRIES):
        self._ttl = float(ttl_s)
        self._max = int(max_entries)
        self._lock = threading.Lock()
        self._entries: dict[str, tuple[ProbeResult, float]] = {}

    def get(self, url: str) -> ProbeResult | None:
        now = time.time()
        with self._lock:
            entry = self._entries.get(url)
            if entry is None:
                return None
            result, expires_at = entry
            if now >= expires_at:
                self._entries.pop(url, None)
                return None
            return result

    def put(self, url: str, result: ProbeResult) -> None:
        with self._lock:
            if len(self._entries) >= self._max:
                now = time.time()
                stale = [k for k, (_, exp) in self._entries.items() if exp <= now]
                for key in stale:
                    self._entries.pop(key, None)
                if len(self._entries) >= self._max:
                    self._entries.clear()
            self._entries[url] = (result, time.time() + self._ttl)

    def verify(self, url: str, deadline, session: requests.Session | None = None) -> ProbeResult:
        """Cached ``verify_playable_url``. Failures are cached too (briefly),
        so a dead upstream is not hammered by every grid slot."""
        cached = self.get(url)
        if cached is not None:
            return cached
        result = verify_playable_url(url, deadline, session=session)
        self.put(url, result)
        return result
