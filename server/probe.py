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

Variant playlists (probe-fix, 2026-12-11): a master playlist's first
entry is usually *another playlist* (variant), not a media segment.
HEADing a variant fails on session-bound hosts (Nimble: 403/404), so the
probe follows variant playlists with GET on the SAME session the
resolver used (at most ``MAX_VARIANT_FOLLOWS`` hops) and only HEADs the
first real ``.ts`` segment. ``/proxy`` sends ``Referer: its.go.kr`` to
cctvsec, and the probe does the same now that it fetches the raw URL
directly (see ``_referer_for``).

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
MAX_VARIANT_FOLLOWS = 2  # master -> variant -> media; deeper nesting is a failure

DEFAULT_PROBE_CACHE_TTL_S = 180
DEFAULT_PROBE_CACHE_MAX_ENTRIES = 256

_BROWSER_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)

# Hosts that need a Referer to serve the playlist (mirrors /proxy's
# per-host headers in server/app.py). Only hosts listed here get one;
# everything else is probed with a bare User-Agent as before.
_REFERER_BY_HOST = {
    "cctvsec.ktict.co.kr": "https://its.go.kr/",
}


def _referer_for(url: str) -> str | None:
    """Referer to send when probing ``url``, or None for a bare request."""
    try:
        host = (urlparse(url).hostname or "").strip().lower()
    except Exception:
        return None
    return _REFERER_BY_HOST.get(host)


def _probe_headers(url: str) -> dict:
    headers = {"User-Agent": _BROWSER_UA}
    referer = _referer_for(url)
    if referer:
        headers["Referer"] = referer
    return headers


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


def _playlist_timeout(deadline):
    """(connect, read) playlist timeout bounded by ``deadline``; None if spent."""
    timeout = (
        min(PLAYLIST_CONNECT_TIMEOUT_S, deadline.timeout_for(PLAYLIST_CONNECT_TIMEOUT_S)),
        min(PLAYLIST_READ_TIMEOUT_S, deadline.timeout_for(PLAYLIST_READ_TIMEOUT_S)),
    )
    if timeout[0] <= 0 or timeout[1] <= 0:
        return None
    return timeout


def _read_playlist_body(resp):
    """(text, error_detail) for a playlist response; error None on success."""
    content_type = (resp.headers.get("Content-Type") or "").lower()
    raw = getattr(resp, "raw", None)
    if raw is not None:
        body = raw.read(MAX_PLAYLIST_BYTES + 1, decode_content=True)
    else:
        body = resp.content[: MAX_PLAYLIST_BYTES + 1]
    if len(body) > MAX_PLAYLIST_BYTES:
        return None, "playlist-too-large"
    text = body.decode("utf-8", "replace")
    if "#EXTM3U" not in text and "mpegurl" not in content_type \
            and ".ts" not in text and ".m3u8" not in text:
        return None, "not-a-playlist"
    return text, None


def _head_or_ranged_get(url: str, timeout: tuple[float, float],
                        fetch=None, referer: str | None = None):
    """HEAD first; fall back to a 1-byte ranged GET (some hosts reject HEAD).

    ``fetch`` is a ``requests.Session`` (shared with the resolver) or the
    ``requests`` module; sharing the session keeps the connection the
    master playlist was fetched on.
    """
    caller = fetch or requests
    headers = {"User-Agent": _BROWSER_UA}
    if referer:
        headers["Referer"] = referer
    try:
        resp = caller.head(url, timeout=timeout, allow_redirects=True,
                           headers=headers)
        if resp.status_code < 400:
            return resp
        resp.close()
    except requests.RequestException:
        pass
    return caller.get(url, timeout=timeout, allow_redirects=True, stream=True,
                      headers={**headers, "Range": "bytes=0-1"})


def verify_playable_url(url: str, deadline, session: requests.Session | None = None) -> ProbeResult:
    """Probe ``url`` inside ``deadline`` (a ``resolve_contract.Deadline``).

    * ``.m3u8`` (or a playlist-looking response): fetch the playlist,
      follow variant playlists with GET (at most ``MAX_VARIANT_FOLLOWS``
      hops, same session), then HEAD the first real ``.ts`` segment. All
      hops must succeed.
    * ``.mp4``: HEAD / 1-byte ranged GET must return 200/206.
    * Anything else: not probed (e.g. YouTube watch pages); ``ok`` is False
      with detail ``not-probed`` so callers can distinguish "failed" from
      "not applicable" — the resolver decides whether to return it anyway.

    ``session`` (a per-call ``requests.Session`` shared with the resolver)
    keeps the connection the signed playlist was fetched on; without it
    each hop is a fresh connection and session-bound hosts refuse the
    variant fetch. Never raises for upstream failures; those become
    ``ok=False`` results. Only a caller-side programming error (bad URL
    type) raises ValueError.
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
            timeout = _playlist_timeout(deadline)
            if timeout is None:
                return ProbeResult(False, kind, "deadline-exceeded")
            resp = fetch.get(url, timeout=timeout, headers=_probe_headers(url),
                             allow_redirects=True, stream=True)
            try:
                if resp.status_code >= 400:
                    return ProbeResult(False, kind, f"playlist-http-{resp.status_code}")
                text, err = _read_playlist_body(resp)
                if err:
                    return ProbeResult(False, kind, err)
                current_url, current_text = resp.url, text
            finally:
                resp.close()
            # Follow variant playlists with GET on the same session.
            # A variant is a playlist, not a segment: HEADing it fails on
            # session-bound hosts, and a fresh connection fails too.
            segment_url = None
            for _ in range(MAX_VARIANT_FOLLOWS):
                first = _first_segment_url(current_text, current_url)
                if not first:
                    return ProbeResult(False, kind, "playlist-empty")
                if not urlparse(first).path.lower().endswith(".m3u8"):
                    segment_url = first
                    break
                if not is_safe_probe_target(first):
                    return ProbeResult(False, kind, "unsafe-variant-target")
                v_timeout = _playlist_timeout(deadline)
                if v_timeout is None:
                    return ProbeResult(False, kind, "deadline-exceeded")
                try:
                    vresp = fetch.get(first, timeout=v_timeout,
                                      headers=_probe_headers(first),
                                      allow_redirects=True, stream=True)
                except (requests.RequestException, socket.gaierror, TimeoutError) as exc:
                    return ProbeResult(False, kind, f"variant-error:{type(exc).__name__}")
                try:
                    if vresp.status_code >= 400:
                        return ProbeResult(False, kind, f"variant-http-{vresp.status_code}")
                    vtext, err = _read_playlist_body(vresp)
                    if err:
                        return ProbeResult(False, kind, err)
                    current_url, current_text = vresp.url, vtext
                finally:
                    vresp.close()
            else:
                return ProbeResult(False, kind, "variant-too-deep")
            if not is_safe_probe_target(segment_url):
                return ProbeResult(False, kind, "unsafe-segment-target")
            seg_timeout = (
                min(SEGMENT_CONNECT_TIMEOUT_S, deadline.timeout_for(SEGMENT_CONNECT_TIMEOUT_S)),
                min(SEGMENT_READ_TIMEOUT_S, deadline.timeout_for(SEGMENT_READ_TIMEOUT_S)),
            )
            if seg_timeout[0] <= 0 or seg_timeout[1] <= 0:
                return ProbeResult(False, kind, "deadline-exceeded")
            seg = _head_or_ranged_get(segment_url, seg_timeout, fetch=fetch,
                                      referer=_referer_for(segment_url))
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
            resp = _head_or_ranged_get(url, timeout, fetch=fetch,
                                       referer=_referer_for(url))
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
