import os
import time
import signal
import subprocess
import shutil
import logging
import threading
import ipaddress
import socket
import hashlib
import json
import re
import base64
import gzip
import copy
from datetime import datetime, timedelta, timezone
from urllib.parse import quote, urlencode, urljoin, unquote, urlparse, parse_qsl
import flask
from flask import Flask, request, Response, send_from_directory, abort
import requests
from cctv_runtime import build_proxy_url, env_float, env_int, first_env, public_proxy_base, worker_proxy_base
from highway_traffic import (
    EXDATA_DEMO_KEY,
    KeyProblemError,
    UpstreamError,
    build_exdata_traffic_url,
    build_traffic_snapshot,
    check_exdata_payload,
    resolve_api_key,
)

TRANSIENT_UPSTREAM_STATUSES = {502, 503, 504}

# Configuration
HLS_DIR = os.environ.get('HLS_DIR', '/tmp/hls')
IDLE_TIMEOUT = env_int('IDLE_TIMEOUT', 30)  # Seconds to keep stream alive without viewers
MAX_STREAMS = env_int('MAX_STREAMS', 2)    # Hard limit on concurrent FFmpeg processes (CPU safety)
STREAM_START_TIMEOUT = env_float('STREAM_START_TIMEOUT', 3.0)
MAX_PROXY_RESPONSE_BYTES = env_int('MAX_PROXY_RESPONSE_BYTES', 16 * 1024 * 1024)
RATE_LIMIT_WINDOW_SECONDS = env_int('RATE_LIMIT_WINDOW_SECONDS', 60)
RATE_LIMIT_MAX_REQUESTS = env_int('RATE_LIMIT_MAX_REQUESTS', 120)
# /proxy carries every manifest reload and segment of proxied HLS playback
# (~60/min per 2s-segment stream, ~240/min for a 4-panel grid), so it needs
# far more headroom than the token resolvers.
RATE_LIMIT_PROXY_MAX_REQUESTS = env_int('RATE_LIMIT_PROXY_MAX_REQUESTS', 600)
ROOT_DIR = os.environ.get(
    'CCTV_ROOT_DIR',
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
)
STATIC_ROOT = os.environ.get('STATIC_ROOT', ROOT_DIR)
HEALTH_STATUS_FILE = os.environ.get('HEALTH_STATUS_FILE', os.path.join(ROOT_DIR, 'data', 'status.json'))
CANARY_STATUS_FILE = os.environ.get('CANARY_STATUS_FILE', os.path.join(ROOT_DIR, 'data', 'canary_status.json'))
OPS_STATUS_FILE = os.environ.get('OPS_STATUS_FILE', os.path.join(ROOT_DIR, 'data', 'ops_status.json'))
CANARY_HISTORY_FILE = os.environ.get('CANARY_HISTORY_FILE', os.path.join(ROOT_DIR, 'data', 'canary_history.json'))
PUBLIC_PROXY_BASE = public_proxy_base()
WORKER_PROXY_BASE = worker_proxy_base()
UTIC_API_KEY = first_env('UTIC_API_KEY', 'UTIC_KEY')
STARTUP_JOBS_ENABLED = os.environ.get('CCTV_DISABLE_STARTUP_JOBS', '0') != '1'

# App initialized below with static folder config
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# --- /resolve + /healthz (PLAN.md §4.1, phase 1a) ---
# The new modules live in server/ next to app.py. On Oracle the app runs as
# the `server` package (~/cctv on sys.path); on Fly app.py is copied flat
# into /app. Inserting this file's directory keeps `from resolve_contract
# import ...` working in both layouts (Fly also needs the Dockerfile COPY
# lines from the phase-1a README). If a module is absent, the server keeps
# serving every existing route and only /resolve + /healthz stay
# unregistered.
import sys as _sys
_sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    from resolve_contract import (
        Deadline,
        failure_payload,
        infer_url_kind,
        success_payload,
        utc_iso_now,
    )
    from probe import ProbeCache
    from catalog import Catalog

    _RESOLVE_MODULES_OK = True
except ImportError as _resolve_import_error:  # pragma: no cover - deploy-time guard
    print(f"Resolve modules unavailable: {_resolve_import_error}", flush=True)
    _RESOLVE_MODULES_OK = False

# Global state
streams = {}  # { stream_id: { 'process': Popen, 'last_access': time, 'url': url } }
lock = threading.Lock()
status_snapshot_lock = threading.Lock()
status_snapshot_cache = {}
rate_limit_lock = threading.Lock()
rate_limit_buckets = {}

from functools import wraps
def timed_cache(seconds: int = 60, maxsize: int = 128):
    cache = {}
    cache_lock = threading.Lock()
    def decorator(func):
        @wraps(func)
        def wrapper(*args, **kwargs):
            key = (args, frozenset(kwargs.items()))
            now = time.time()
            with cache_lock:
                if key in cache:
                    val, expire = cache[key]
                    if now < expire:
                        return val
            val = func(*args, **kwargs)
            if val is not None:
                with cache_lock:
                    if len(cache) >= maxsize:
                        cache.clear()
                    cache[key] = (val, now + seconds)
            return val
        return wrapper
    return decorator


def get_utic_api_key():
    return first_env('UTIC_API_KEY', 'UTIC_KEY')


def build_public_proxy_url(target_url, route='proxy'):
    return build_proxy_url(PUBLIC_PROXY_BASE, target_url, route=route)


def build_same_host_proxy_url(target_url):
    """Playlist children must be fetched through the server that resolved them.

    Upstream sessions (cctvsec nimblesessionid etc.) are bound to the resolving
    server's IP. Rewriting them to the public Oracle host made every playlist
    served by the Fly standby fail with 403 on its first child request.
    """
    return f"/proxy?url={quote(str(target_url), safe='')}"


SENSITIVE_QUERY_NAMES = {'key', 'api_key', 'apikey', 'token', 'access_token', 'signature'}
SENSITIVE_QUERY_PATTERN = re.compile(
    r'(?i)\b(' + '|'.join(sorted(SENSITIVE_QUERY_NAMES)) + r')=[^&\s\'"]+'
)
UTIC_GUIDE_REFERER = 'https://www.utic.go.kr/guide/cctvOpenData.do'
BROWSER_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'


def redact_url_for_log(target_url):
    """Hide common credentials and tokens before a URL reaches logs."""
    try:
        parsed = urlparse(target_url)
        query = [
            (name, '[REDACTED]' if name.lower() in SENSITIVE_QUERY_NAMES else value)
            for name, value in parse_qsl(parsed.query, keep_blank_values=True)
        ]
        redacted_query = urlencode(query, doseq=True)
        return parsed._replace(query=redacted_query).geturl()
    except Exception:
        return '<invalid-url>'


def redact_text_for_log(text):
    """requests exceptions embed the full request URL, including injected keys."""
    return SENSITIVE_QUERY_PATTERN.sub(lambda m: f'{m.group(1)}=[REDACTED]', str(text))


def host_matches(hostname, domain):
    hostname = (hostname or '').lower().rstrip('.')
    return hostname == domain or hostname.endswith('.' + domain)


def url_host_matches(target_url, *domains):
    try:
        hostname = urlparse(target_url).hostname
    except ValueError:
        return False
    return any(host_matches(hostname, domain) for domain in domains)


# Upstream TLS: verify certificates by default (every upstream call used to
# pass verify=False). Some Korean public-sector streams serve incomplete chains
# or certificates for a bare IP, so a host that fails verification falls back
# to verify=False for the rest of this process, logged once. Anyone able to
# make verification fail could also trigger that fallback, so hosts listed in
# TLS_STRICT_HOSTS (e.g. utic.go.kr, whose requests carry the API key) never
# fall back. (Restored from c69abf2, plus the strict list.)
TLS_STRICT_HOSTS = tuple(
    host.strip().lower() for host in (os.environ.get('TLS_STRICT_HOSTS') or '').split(',') if host.strip()
)
_tls_fallback_hosts = set()
_tls_fallback_lock = threading.Lock()


def verified_request(method, url, session=None, **kwargs):
    """requests.<method> (or session.<method>) with certificate verification
    and a per-host insecure fallback for hosts with broken certificates."""
    kwargs.pop('verify', None)
    send = getattr(session or requests, method.lower())
    hostname = (urlparse(url).hostname or '').lower()
    with _tls_fallback_lock:
        insecure = hostname in _tls_fallback_hosts
    if insecure:
        return send(url, verify=False, **kwargs)
    try:
        return send(url, verify=True, **kwargs)
    except requests.exceptions.SSLError as exc:
        if any(host_matches(hostname, strict) for strict in TLS_STRICT_HOSTS):
            logger.error("TLS verification failed for strict host %s; not falling back: %s",
                         hostname, redact_text_for_log(exc))
            raise
        with _tls_fallback_lock:
            first_failure = hostname not in _tls_fallback_hosts
            _tls_fallback_hosts.add(hostname)
        if first_failure:
            logger.warning("TLS verification failed for %s; using verify=False for this host: %s",
                           hostname, redact_text_for_log(exc))
        return send(url, verify=False, **kwargs)


def build_proxy_headers(target_url):
    """Per-provider headers, chosen by the real hostname rather than a substring
    so a crafted URL cannot receive the key-bearing UTIC Referer."""
    if url_host_matches(target_url, 'utic.go.kr'):
        utic_key = get_utic_api_key()
        return {
            'Referer': f"{UTIC_GUIDE_REFERER}?key={utic_key}" if utic_key else UTIC_GUIDE_REFERER,
            'User-Agent': BROWSER_USER_AGENT,
        }
    if url_host_matches(target_url, 'jejuits.go.kr'):
        return {
            'User-Agent': BROWSER_USER_AGENT,
            'Referer': 'https://www.jejuits.go.kr/jido/mainView.do',
            'Accept': '*/*',
            'Connection': 'close',
        }
    if url_host_matches(target_url, 'cctvsec.ktict.co.kr'):
        return {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Referer': 'https://its.go.kr/',
        }
    if url_host_matches(target_url, 'kbsapi.loomex.net', 'kbscctv-cache.loomex.net'):
        return {
            'User-Agent': BROWSER_USER_AGENT,
            'Referer': UTIC_GUIDE_REFERER,
            'Accept': '*/*',
        }
    return {}


def headers_for_redirect_hop(headers, hop_url):
    """Keep the key-bearing UTIC Referer on utic.go.kr hops only."""
    referer = headers.get('Referer', '')
    if not referer.startswith(UTIC_GUIDE_REFERER + '?') or url_host_matches(hop_url, 'utic.go.kr'):
        return headers
    hop_headers = dict(headers)
    hop_headers['Referer'] = UTIC_GUIDE_REFERER
    return hop_headers


def add_utic_api_key(target_url):
    """Inject the server-side UTIC key without shipping it in static data."""
    key = get_utic_api_key()
    if not key:
        return target_url
    try:
        parsed = urlparse(target_url)
        if parsed.hostname != 'www.utic.go.kr':
            return target_url
        query = parse_qsl(parsed.query, keep_blank_values=True)
        if any(name.lower() == 'key' for name, _ in query):
            return target_url
        query.append(('key', key))
        return parsed._replace(query=urlencode(query, doseq=True)).geturl()
    except Exception:
        return target_url


def _ip_is_public(ip_text):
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


@timed_cache(seconds=300, maxsize=512)
def _resolve_host_ips(hostname):
    try:
        infos = socket.getaddrinfo(hostname, None, proto=socket.IPPROTO_TCP)
    except socket.gaierror:
        return ()

    ips = []
    seen = set()
    for info in infos:
        sockaddr = info[4]
        if not sockaddr:
            continue
        ip_text = sockaddr[0]
        if ip_text in seen:
            continue
        seen.add(ip_text)
        ips.append(ip_text)
    return tuple(ips)


def _is_safe_network_target(target_url, allowed_schemes):
    if not target_url:
        return False

    try:
        parsed = urlparse(target_url)
    except Exception:
        return False

    if parsed.scheme not in allowed_schemes:
        return False
    if not parsed.hostname:
        return False
    if parsed.username or parsed.password:
        return False

    hostname = parsed.hostname.strip().lower()
    if hostname in {'localhost', 'localhost.localdomain'}:
        return False
    if hostname.endswith(('.local', '.internal', '.lan', '.home', '.test')):
        return False

    try:
        parsed_ip = ipaddress.ip_address(hostname)
    except ValueError:
        parsed_ip = None

    if parsed_ip is not None:
        return _ip_is_public(hostname)

    resolved_ips = _resolve_host_ips(hostname)
    if not resolved_ips:
        return False
    return all(_ip_is_public(ip_text) for ip_text in resolved_ips)


def is_safe_proxy_target(target_url):
    return _is_safe_network_target(target_url, {'http', 'https'})


def is_safe_stream_target(target_url):
    # FFmpeg can open more than HTTP, but all remote stream schemes still need
    # the same public-address guard to prevent the endpoint becoming an SSRF.
    return _is_safe_network_target(target_url, {'http', 'https', 'rtsp', 'rtsps'})


SKYLINE_DOMAINS = ('skylinewebcams.com',)
WHATSUPCAM_DOMAINS = ('whatsupcams.com',)
ROUNDSHOT_DOMAINS = ('roundshot.com',)
SAFE_ID_PATTERN = re.compile(r'[A-Za-z0-9._-]{1,64}')


def is_allowed_provider_url(target_url, domains):
    return url_host_matches(target_url, *domains) and is_safe_proxy_target(target_url)


def fetch_provider_page(source_url, domains, headers, timeout, max_redirects=3):
    """Fetch a caller-supplied provider page without letting it (or its
    redirects) reach hosts outside that provider."""
    current_url = source_url
    for _ in range(max_redirects + 1):
        if not is_allowed_provider_url(current_url, domains):
            raise ValueError('Provider URL outside allowed domains')
        resp = requests.get(current_url, headers=headers, timeout=timeout, allow_redirects=False)
        if not resp.is_redirect:
            return resp
        resp.close()
        current_url = urljoin(current_url, resp.headers['Location'])
    raise ValueError('Too many provider redirects')

# === Z3 Stream Cache (its.go.kr CCTV appUrl map) ===
_z3_cache = {
    'data': None,       # dict: cctvip (str) -> appUrl (str)
    'fetched': None,    # datetime when this process loaded/refreshed the cache
    'data_fetched': None,  # datetime embedded in the cache payload
    'local_mtime': None,   # filesystem mtime for the local JSON that populated memory
    'source': None,     # local, github, its.go.kr, or stale fallback source
    'last_attempt': None,         # monotonic time of the last refresh-chain attempt
    'last_forced_attempt': None,  # monotonic time of the last forced its.go.kr refresh
    'lock': threading.Lock()
}
Z3_CACHE_TTL_MINUTES = env_int('Z3_CACHE_TTL_MINUTES', 15)
# A refresh chain that fails (its.go.kr geo-blocked, GitHub copy stale) is not
# retried more often than this, so failures cannot turn into a retry storm.
Z3_REFRESH_RETRY_SECONDS = env_int('Z3_REFRESH_RETRY_SECONDS', 300)
Z3_CACHE_STALE_HOURS = env_float('Z3_CACHE_STALE_HOURS', 0.75)  # Try its.go.kr after 45 minutes
Z3_GITHUB_RAW_URL = 'https://raw.githubusercontent.com/pyw31337/cctv/main/data/z3_cache.json'
Z3_LOCAL_CACHE_FILE = os.environ.get('Z3_LOCAL_CACHE_FILE', os.path.join(ROOT_DIR, 'data', 'z3_cache.json'))

JEJU_STREAM_CACHE_TTL_SECONDS = 120
jeju_session = requests.Session()
jeju_lock = threading.Lock()
jeju_stream_cache = {}


def load_jeju_id_map():
    """Load stable short-id to stream UUID mappings recovered from Jeju data."""
    root_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    candidates = [
        os.environ.get('JEJU_ID_MAP_PATH'),
        os.path.join(root_dir, 'data', 'jeju_id_map.json'),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), 'jeju_id_map.json'),
    ]
    for path in [candidate for candidate in candidates if candidate]:
        try:
            with open(path, 'r', encoding='utf-8') as f:
                data = json.load(f)
            if isinstance(data, dict):
                logger.info("Jeju: loaded %d short-id mappings from %s", len(data), path)
                return data
            logger.warning("Jeju: ID map at %s was not an object", path)
        except FileNotFoundError:
            continue
        except Exception as exc:
            logger.warning("Jeju: failed to load ID map from %s: %s", path, exc)
    logger.warning("Jeju: no local short-id map loaded")
    return {}


JEJU_ID_MAP = load_jeju_id_map()


def utc_now():
    # Keep internal timestamps naive for compatibility with existing snapshots.
    return datetime.now(timezone.utc).replace(tzinfo=None)


def parse_z3_fetched(value):
    if not value:
        return None
    try:
        return datetime.strptime(value, '%Y-%m-%dT%H:%M:%SZ')
    except Exception:
        return None


def z3_age_hours(fetched):
    if not fetched:
        return None
    return (utc_now() - fetched).total_seconds() / 3600


def get_z3_local_cache_mtime():
    try:
        return os.path.getmtime(Z3_LOCAL_CACHE_FILE)
    except OSError:
        return None


def z3_local_cache_updated():
    current_mtime = get_z3_local_cache_mtime()
    known_mtime = _z3_cache.get('local_mtime')
    return bool(current_mtime and known_mtime and current_mtime > known_mtime + 0.001)


def set_z3_cache_data(cctvip_map, source, data_fetched=None, local_mtime=None):
    _z3_cache['data'] = cctvip_map
    _z3_cache['fetched'] = utc_now()
    _z3_cache['data_fetched'] = data_fetched or utc_now()
    _z3_cache['local_mtime'] = local_mtime
    _z3_cache['source'] = source


def load_z3_cache_payload(path):
    try:
        with open(path, 'r', encoding='utf-8') as f:
            payload = json.load(f)
        cctvip_map = payload.get('data', {}) if isinstance(payload, dict) else {}
        data_fetched = parse_z3_fetched(payload.get('fetched')) if isinstance(payload, dict) else None
        if isinstance(cctvip_map, dict) and cctvip_map:
            return cctvip_map, data_fetched
    except FileNotFoundError:
        return None, None
    except Exception as exc:
        logger.warning("Z3: failed to load local cache %s: %s", path, exc)
    return None, None


def save_z3_local_cache(cctvip_map):
    try:
        os.makedirs(os.path.dirname(Z3_LOCAL_CACHE_FILE), exist_ok=True)
        payload = {
            'fetched': utc_now().strftime('%Y-%m-%dT%H:%M:%SZ'),
            'entries': len(cctvip_map),
            'data': cctvip_map,
        }
        tmp_path = f"{Z3_LOCAL_CACHE_FILE}.tmp"
        with open(tmp_path, 'w', encoding='utf-8') as f:
            json.dump(payload, f, ensure_ascii=False, separators=(',', ':'))
            f.write('\n')
        os.replace(tmp_path, Z3_LOCAL_CACHE_FILE)
    except Exception as exc:
        logger.warning("Z3: failed to persist local cache %s: %s", Z3_LOCAL_CACHE_FILE, exc)


JEJU_MAP_PAGE_URL = "https://www.jejuits.go.kr/jido/mainView.do?DEVICE_KIND=CCTV"


def get_jeju_headers():
    # Mirrors the browser's XHR on the CCTV map page. The site answers "error"
    # unless Origin/Accept match and the session is opened on the real map page
    # (mainView.do without DEVICE_KIND is a 404).
    return {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Referer": JEJU_MAP_PAGE_URL,
        "Origin": "https://www.jejuits.go.kr",
        "Accept": "application/json, text/javascript, */*; q=0.01",
        "Accept-Language": "ko-KR,ko;q=0.9",
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest",
    }


def redirect_cached_jeju_stream(target_id):
    with jeju_lock:
        cached = jeju_stream_cache.get(target_id)
    if not cached:
        return None

    age = time.time() - cached.get('created_at', 0)
    if age > JEJU_STREAM_CACHE_TTL_SECONDS:
        with jeju_lock:
            jeju_stream_cache.pop(target_id, None)
        return None

    return flask.redirect(cached['url'])


def _refresh_z3_from_its():
    """Fetch Z3 appUrl map directly from its.go.kr.
    Works when the server is in a region with access to Korean government sites (e.g. Tokyo).
    Caller must hold _z3_cache['lock']. Returns True if successful."""
    try:
        s = requests.Session()
        logger.info("Z3: Attempting direct its.go.kr refresh...")

        r = verified_request('GET', 'https://its.go.kr/', session=s, timeout=15,
                  headers={'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'})
        xsrf = s.cookies.get('XSRF-TOKEN', '')
        if not xsrf:
            logger.warning("Z3: No XSRF token from its.go.kr - server IP may be geo-blocked")
            return False

        headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
            'Referer': 'https://its.go.kr/',
            'Content-Type': 'application/json',
            'X-XSRF-TOKEN': xsrf,
            'Accept': 'application/json',
        }
        r2 = verified_request('POST', 'https://its.go.kr/map/getMarkers', session=s,
                    data=json.dumps({'body': {'data': {'type': 'CCTV'}}}),
                    headers=headers, timeout=120)

        if r2.status_code != 200:
            logger.error(f"Z3: its.go.kr getMarkers returned {r2.status_code}")
            return False

        features = r2.json().get('features', [])
        cctvip_map = {}
        for f in features:
            props = f.get('properties', {})
            info_str = props.get('INFO', '{}')
            try:
                info = json.loads(info_str) if isinstance(info_str, str) else info_str
            except Exception:
                continue
            app_url = info.get('appUrl', '')
            if app_url and 'cctvsec.ktict.co.kr' in app_url:
                parts = app_url.split('/')
                if len(parts) >= 4:
                    cctvip_map[parts[3]] = app_url

        if not cctvip_map:
            logger.error("Z3: No entries extracted from its.go.kr getMarkers")
            return False

        set_z3_cache_data(cctvip_map, 'its.go.kr', utc_now())
        save_z3_local_cache(cctvip_map)
        logger.info(f"Z3 cache refreshed from its.go.kr: {len(cctvip_map)} entries")
        return True
    except Exception as e:
        logger.error(f"Z3: Direct its.go.kr refresh failed: {e}")
        return False


def _refresh_z3_cache():
    """Fetch Z3 appUrl map. Tries GitHub cached file first; if stale, falls back to
    direct its.go.kr fetch. Caller must hold _z3_cache['lock']."""
    # Step 1: Prefer the local Oracle cache written by cron or previous refresh.
    local_mtime = get_z3_local_cache_mtime()
    local_map, local_fetched = load_z3_cache_payload(Z3_LOCAL_CACHE_FILE)
    local_age_hours = z3_age_hours(local_fetched)
    if local_map and (local_age_hours is None or local_age_hours < Z3_CACHE_STALE_HOURS):
        set_z3_cache_data(local_map, 'local', local_fetched, local_mtime)
        age_str = f"{local_age_hours:.1f}h" if local_age_hours is not None else "unknown age"
        logger.info(f"Z3 cache from local file: {len(local_map)} entries (data age: {age_str})")
        return

    # Step 2: Try GitHub raw URL as a static fallback.
    try:
        resp = requests.get(Z3_GITHUB_RAW_URL, timeout=30,
                            headers={'User-Agent': 'CCTV-Proxy/1.0',
                                     'Cache-Control': 'no-cache'})
        if resp.status_code == 200:
            cache_data = resp.json()
            cctvip_map = cache_data.get('data', {})
            fetched_str = cache_data.get('fetched', '')

            fetched_dt = parse_z3_fetched(fetched_str)
            cache_age_hours = z3_age_hours(fetched_dt)

            if cctvip_map and (cache_age_hours is None or cache_age_hours < Z3_CACHE_STALE_HOURS):
                set_z3_cache_data(cctvip_map, 'github', fetched_dt)
                age_str = f"{cache_age_hours:.1f}h" if cache_age_hours is not None else "unknown age"
                logger.info(f"Z3 cache from GitHub: {len(cctvip_map)} entries (data age: {age_str})")
                return
            else:
                age_str = f"{cache_age_hours:.1f}h" if cache_age_hours is not None else "unknown"
                logger.warning(f"Z3: GitHub cache is stale ({age_str} old) — trying its.go.kr directly")
                # Use stale data as temporary fallback while we try to refresh
                if cctvip_map and z3_is_newer_than_memory(fetched_dt):
                    set_z3_cache_data(cctvip_map, 'github-stale', fetched_dt)
        else:
            logger.error(f"Z3: GitHub raw fetch failed: {resp.status_code}")
    except Exception as e:
        logger.warning(f"Z3: GitHub cache fetch failed: {e}")

    # Step 3: Try direct its.go.kr (works if server IP is not geo-blocked)
    if not _refresh_z3_from_its():
        if local_map and z3_is_newer_than_memory(local_fetched):
            set_z3_cache_data(local_map, 'local-stale', local_fetched, local_mtime)
            logger.error("Z3: direct refresh failed — using stale local cache as emergency fallback")
            return
        # Only a later rewrite of the local file should trigger another refresh.
        _z3_cache['local_mtime'] = local_mtime
        logger.error("Z3: All refresh sources failed — using existing cached data if available")


def z3_is_newer_than_memory(candidate_fetched):
    """A stale fallback is still worth loading when it beats what memory holds."""
    if _z3_cache['data'] is None:
        return True
    current = _z3_cache.get('data_fetched')
    return bool(candidate_fetched and current and candidate_fetched > current)


def z3_cache_needs_refresh():
    fetched = _z3_cache['fetched']
    return (
        _z3_cache['data'] is None
        or fetched is None
        or utc_now() - fetched > timedelta(minutes=Z3_CACHE_TTL_MINUTES)
        or z3_local_cache_updated()
    )


def z3_retry_window_open(key):
    last = _z3_cache.get(key)
    return last is None or time.monotonic() - last >= Z3_REFRESH_RETRY_SECONDS


def ensure_z3_cache_fresh():
    """Refresh the appUrl map without letting a failing upstream stall requests.

    A failed refresh used to leave the cache marked stale, so every Z3 request
    re-ran the GitHub + its.go.kr chain (minutes of timeouts) while holding
    the lock, and all Z3 playback queued behind it.
    """
    def due():
        return z3_cache_needs_refresh() and (z3_local_cache_updated() or z3_retry_window_open('last_attempt'))

    if not due():
        return
    lock = _z3_cache['lock']
    # With data in hand, serve it instead of queueing behind an in-flight refresh.
    if not lock.acquire(blocking=_z3_cache['data'] is None):
        return
    try:
        if due():
            _z3_cache['last_attempt'] = time.monotonic()
            _refresh_z3_cache()
    finally:
        lock.release()


def get_z3_app_url(cctvip):
    """Return appUrl for given cctvip, refreshing cache if needed."""
    ensure_z3_cache_fresh()
    return (_z3_cache['data'] or {}).get(str(cctvip))


def fetch_z3_hls_url(app_url):
    return verified_request(
        'GET',
        app_url + '!hls',
        timeout=10,
        headers={
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
            'Referer': 'https://its.go.kr/'
        }
    )


def retry_z3_with_fresh_cache(cctvip, cctv_id, reason, failed_app_url=None):
    # Every expired-token camera used to force a full its.go.kr refresh (up to
    # ~135s) under the lock. Allow one forced refresh per retry window; other
    # requests reuse whatever a recent refresh put in the cache.
    refreshed = False
    lock = _z3_cache['lock']
    if z3_retry_window_open('last_forced_attempt') and lock.acquire(blocking=False):
        try:
            logger.warning("Z3: refreshing its.go.kr cache for cctvip=%s (%s) after %s", cctvip, cctv_id, reason)
            _z3_cache['last_forced_attempt'] = time.monotonic()
            refreshed = _refresh_z3_from_its()
        finally:
            lock.release()

    fresh_url = (_z3_cache['data'] or {}).get(str(cctvip))
    if not refreshed and fresh_url == failed_app_url:
        fresh_url = None  # nothing newer to try
    if not fresh_url:
        if refreshed:
            logger.error("Z3: cctvip=%s not found after forced refresh", cctvip)
        return None, refreshed
    return fetch_z3_hls_url(fresh_url), refreshed


def get_z3_cache_payload():
    ensure_z3_cache_fresh()
    data = _z3_cache.get('data') or {}
    fetched = _z3_cache.get('data_fetched') or _z3_cache.get('fetched')
    fetched_text = fetched.strftime('%Y-%m-%dT%H:%M:%SZ') if fetched else None
    age_minutes = None
    if fetched:
        age_minutes = round((utc_now() - fetched).total_seconds() / 60, 1)
    return {
        'fetched': fetched_text,
        'entries': len(data),
        'source': _z3_cache.get('source') or 'unknown',
        'age_minutes': age_minutes,
        'data': data,
    }

def _prewarm_z3():
    ensure_z3_cache_fresh()


if STARTUP_JOBS_ENABLED:
    threading.Thread(target=_prewarm_z3, daemon=True).start()


def get_stream_id(url):
    return hashlib.md5(url.encode()).hexdigest()

def kill_stream(stream_id):
    with lock:
        if stream_id in streams:
            logger.info(f"Killing idle stream: {stream_id}")
            proc = streams[stream_id]['process']
            try:
                proc.send_signal(signal.SIGTERM)
                proc.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                try:
                    proc.kill()
                    proc.wait(timeout=2)
                except (OSError, subprocess.TimeoutExpired):
                    logger.warning("Could not fully stop stream process: %s", stream_id)
            
            # Cleanup files
            stream_dir = os.path.join(HLS_DIR, stream_id)
            if os.path.exists(stream_dir):
                shutil.rmtree(stream_dir, ignore_errors=True)
            
            del streams[stream_id]

def cleanup_orphan_hls_dirs():
    """Remove stream directories left behind by a previous process."""
    if not os.path.isdir(HLS_DIR):
        return
    cutoff = time.time() - max(IDLE_TIMEOUT * 2, 120)
    try:
        entries = os.scandir(HLS_DIR)
    except OSError as exc:
        logger.warning("Could not scan HLS directory: %s", exc)
        return

    with entries:
        for entry in entries:
            if not entry.is_dir() or not re.fullmatch(r'[a-f0-9]{32}', entry.name):
                continue
            try:
                if entry.stat().st_mtime < cutoff:
                    shutil.rmtree(entry.path, ignore_errors=True)
                    logger.info("Removed orphan HLS directory: %s", entry.name)
            except OSError as exc:
                logger.warning("Could not remove orphan HLS directory %s: %s", entry.name, exc)


def cleanup_loop():
    while True:
        time.sleep(5)
        now = time.time()
        to_kill = []
        with lock:
            for sid, data in streams.items():
                process_exited = data['process'].poll() is not None
                idle = now - data['last_access'] > IDLE_TIMEOUT
                if process_exited or idle:
                    to_kill.append(sid)
        
        for sid in to_kill:
            kill_stream(sid)

if STARTUP_JOBS_ENABLED:
    cleanup_orphan_hls_dirs()
    threading.Thread(target=cleanup_loop, daemon=True).start()

# Flask's built-in static route would serve every file under STATIC_ROOT and
# shadow serve_static below, so it is disabled in favour of the allowlist.
app = Flask(__name__, static_folder=None)

RATE_LIMITED_PATHS = {
    '/proxy', '/stream', '/daejeon', '/baltic', '/skyline', '/whatsupcam',
    '/roundshot', '/jeju', '/jeju2', '/utic', '/kb', '/gits', '/highway-traffic',
    '/resolve', '/healthz',
}


def rate_limit_client_key():
    """Identify the real client for rate limiting.

    On Oracle, Caddy proxies to gunicorn over loopback, so remote_addr is
    127.0.0.1 for everyone and all users shared one bucket. Caddy sets the
    rightmost X-Forwarded-For entry itself, so trust it only for loopback peers;
    direct connections keep using the socket address and cannot spoof it.
    """
    remote = request.remote_addr or 'unknown'
    try:
        is_loopback = ipaddress.ip_address(remote).is_loopback
    except ValueError:
        return remote
    if not is_loopback:
        return remote
    forwarded = request.headers.get('X-Forwarded-For', '').split(',')[-1].strip()
    try:
        return str(ipaddress.ip_address(forwarded))
    except ValueError:
        return remote


@app.before_request
def limit_upstream_requests():
    """Bound expensive upstream requests without throttling HLS playback."""
    if request.path not in RATE_LIMITED_PATHS:
        return None

    now = time.monotonic()
    client_key = rate_limit_client_key()
    bucket_key = (client_key, request.path)
    with rate_limit_lock:
        window_start, count = rate_limit_buckets.get(bucket_key, (now, 0))
        if now - window_start >= max(1, RATE_LIMIT_WINDOW_SECONDS):
            window_start, count = now, 0

        limit = RATE_LIMIT_PROXY_MAX_REQUESTS if request.path == '/proxy' else RATE_LIMIT_MAX_REQUESTS
        if count >= max(1, limit):
            retry_after = max(1, int(RATE_LIMIT_WINDOW_SECONDS - (now - window_start)))
            response = Response('Rate limit exceeded', 429)
            response.headers['Retry-After'] = str(retry_after)
            return response

        rate_limit_buckets[bucket_key] = (window_start, count + 1)

        # Keep this in-process fallback bounded when clients rotate addresses.
        if len(rate_limit_buckets) > 4096:
            cutoff = now - max(1, RATE_LIMIT_WINDOW_SECONDS)
            stale_keys = [
                key for key, (started, _) in rate_limit_buckets.items()
                if started < cutoff
            ]
            for key in stale_keys:
                rate_limit_buckets.pop(key, None)
    return None

@app.after_request
def add_cors_headers(response):
    response.headers['Access-Control-Allow-Origin'] = '*'
    response.headers['Access-Control-Allow-Methods'] = 'GET, OPTIONS'
    return response

# === /resolve + /healthz (PLAN.md §4.1, phase 1a) ===
#
# Per-provider resolvers mirror the legacy routes (/utic, /gits, /kb,
# /jeju, /daejeon) and reuse their helpers and upstream endpoints
# (verified_request, fetch_z3_hls_url's headers, get_jeju_headers,
# JEJU_ID_MAP, extract_wowza_query_from_kbs_manifest, ...). The legacy
# handlers are left untouched, so reverting this block restores the
# previous server exactly. Differences from the legacy routes:
#
# * Resolvers return a URL (or a typed failure) instead of a redirect.
# * Every returned HLS/MP4 URL is pre-verified (playlist + first segment)
#   inside one server-side deadline (default 8s, RESOLVE_DEADLINE_SECONDS).
# * No forced its.go.kr refresh inside /resolve: the legacy /utic Z3 path
#   can spend ~2 minutes on a forced refresh; /resolve does one bounded
#   retry with a re-read token map instead, and the client retries after
#   retry_after_s. The background refresh chain (Oracle cron + Actions
#   fallback) is what heals a stale cache.
# * Rate limiting follows the existing pattern: '/resolve' and '/healthz'
#   are in RATE_LIMITED_PATHS (120/min/IP, same as /utic etc.).
if _RESOLVE_MODULES_OK:
    RESOLVE_DEADLINE_SECONDS = env_float('RESOLVE_DEADLINE_SECONDS', 8.0)
    RESOLVE_PROBE_CACHE_TTL_SECONDS = env_int('RESOLVE_PROBE_CACHE_TTL_SECONDS', 180)
    RESOLVE_MAX_ID_LENGTH = env_int('RESOLVE_MAX_ID_LENGTH', 128)
    # Z3 signed URLs are valid ~2 minutes (diagnosis report: validminutes=2).
    # Report 110s so the client starts playback before the token dies.
    Z3_TOKEN_VALIDITY_SECONDS = env_int('Z3_TOKEN_VALIDITY_SECONDS', 110)
    Z3_STALE_MINUTES = Z3_CACHE_STALE_HOURS * 60.0  # 45 minutes, server-side

    _CATALOG = Catalog(os.path.join(ROOT_DIR, 'cctv_data.json'))
    _PROBE_CACHE = ProbeCache(ttl_s=RESOLVE_PROBE_CACHE_TTL_SECONDS)
    # Last /resolve outcome per non-Z3 resolver, for /healthz.
    # Z3 state comes from cache age, not from outcomes (see _healthz()).
    _RESOLVER_LAST: dict = {}

    class _ResolveFailure(Exception):
        """Typed interpretation failure (PLAN.md §4.1 reason)."""

        def __init__(self, reason, message=None, fallback_direct_url=None):
            super().__init__(reason)
            self.reason = reason
            self.message = message
            self.fallback_direct_url = fallback_direct_url

    def _iso_from_epoch(epoch_seconds):
        return datetime.fromtimestamp(epoch_seconds, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')

    def _z3_snapshot():
        """(map, data_fetched, source) from memory WITHOUT triggering a refresh.

        get_z3_cache_payload() calls ensure_z3_cache_fresh(), whose refresh
        chain can fetch GitHub raw (30s timeout) or its.go.kr (120s) — far
        beyond the 8s resolve budget. The fast path reads the in-memory map
        the background refresh chain maintains; only a cold process (no map
        yet) falls back to get_z3_app_url(), which performs the load.
        """
        data = _z3_cache.get('data') or {}
        fetched = _z3_cache.get('data_fetched') or _z3_cache.get('fetched')
        return data, fetched, _z3_cache.get('source')

    def _z3_cache_age_min():
        _, fetched, _ = _z3_snapshot()
        if not fetched:
            return None
        try:
            return round((utc_now() - fetched).total_seconds() / 60.0, 1)
        except Exception:
            return None

    def _note_resolver_outcome(name, ok, reason=None):
        # no_url / unsupported mean "this camera has no playable URL", not
        # "the resolver is broken", so they do not degrade resolver health.
        if reason in ('no_url', 'unsupported'):
            status = 'ok'
        elif ok:
            status = 'ok'
        else:
            status = 'degraded'
        _RESOLVER_LAST[name] = {'status': status, 'at': utc_iso_now(), 'reason': reason}

    def _make_playable_url(raw_url):
        """Mirror the client's normalizeResolvedZ3StreamUrl: plain-http
        cctvsec URLs cannot play from an https page, so route them through
        this server's /proxy (same as the legacy /utic redirect target)."""
        if raw_url.startswith('http://cctvsec.ktict.co.kr:8081'):
            return build_public_proxy_url(raw_url)
        return raw_url

    def _z3_hls_fetch(app_url, deadline, session=None):
        """fetch_z3_hls_url with a deadline-bounded timeout.

        ``session`` is the per-call session shared with the probe, so the
        signed playlist is fetched on the connection the probe reuses.
        """
        return verified_request(
            'GET',
            app_url + '!hls',
            session=session,
            timeout=(2.0, deadline.timeout_for(6.0)),
            headers={
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
                'Referer': 'https://its.go.kr/',
            },
        )

    def _resolve_z3(cctvip, cctv_id, deadline, session=None):
        """Mirror the /utic kind=Z3 branch. Returns
        (raw_url, cache_age_min). Raises _ResolveFailure.

        The caller probes the RAW url and applies _make_playable_url only
        for the payload: probing the proxy-wrapped form changes host and
        breaks the Nimble session binding the probe must preserve.
        """
        cache_map, _, _ = _z3_snapshot()
        age_min = _z3_cache_age_min()
        app_url = (cache_map or {}).get(str(cctvip))
        if not app_url:
            if not cache_map:
                # Cold process: load the map once (may take a while on the
                # very first call; later calls use the in-memory map).
                app_url = get_z3_app_url(cctvip)
                age_min = _z3_cache_age_min()
            if not app_url:
                if age_min is not None and age_min > Z3_STALE_MINUTES:
                    raise _ResolveFailure('token_stale')
                raise _ResolveFailure(
                    'no_url', message='도로공사 영상 주소를 찾지 못했습니다.')
        deadline.check()
        resp = _z3_hls_fetch(app_url, deadline, session=session)
        body = resp.text.strip() if resp.status_code < 400 else ''
        if resp.status_code >= 400 or not body.startswith('http'):
            # One bounded retry with a re-read map (a concurrent refresh may
            # have replaced the token). No forced its.go.kr refresh here.
            fresh_map, _, _ = _z3_snapshot()
            fresh_url = (fresh_map or {}).get(str(cctvip))
            if fresh_url and fresh_url != app_url:
                resp = _z3_hls_fetch(fresh_url, deadline, session=session)
                body = resp.text.strip() if resp.status_code < 400 else ''
            if resp.status_code >= 400 or not body.startswith('http'):
                status = resp.status_code
                # Legacy /utic comment: expired/stale Z3 tokens surface as
                # 401/403/404/5xx or a non-URL body.
                if status in (401, 403, 404):
                    raise _ResolveFailure('token_stale')
                if status >= 500:
                    raise _ResolveFailure('upstream_down')
                raise _ResolveFailure('resolver_error')
        return body, age_min

    def _resolve_utic_jsp(params, deadline, session=None):
        """Mirror the /utic general (JSP scrape) branch. Returns a raw URL.

        Timeout raised to (2, 10) to match the legacy /utic route: JSP
        TTFB was measured at 1.7s / 11.4s / 11.8s, so the old 5s read
        timeout cut slow-but-alive pages off. NOTE: static-HTML scraping
        still cannot extract AJAX-loaded stream URLs (the page loads its
        stream via /jsp/map/cctvStream.jsp, which needs the UTIC key);
        that extraction is a follow-up, not part of this patch.
        """
        utic_key = get_utic_api_key()
        if not utic_key:
            raise _ResolveFailure('resolver_error', message='서버에 UTIC 키가 설정되지 않았습니다.')
        query = urlencode({k: v for k, v in params.items() if v})
        jsp_url = f'https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp?{query}'
        headers = {
            'User-Agent': BROWSER_USER_AGENT,
            'Referer': UTIC_GUIDE_REFERER,
        }
        deadline.check()
        resp = verified_request('GET', jsp_url, headers=headers, session=session,
                                timeout=(2.0, deadline.timeout_for(10.0)))
        if resp.status_code != 200:
            raise _ResolveFailure('upstream_down')
        html = resp.text
        patterns = [
            r'src="([^"]+\.m3u8[^"]*)"',
            r'source\s+src="([^"]+)"\s+type="application/x-mpegURL"',
            r'var\s+[lh]url\s*=\s*"([^"]+)"',
        ]
        real_url = None
        for pat in patterns:
            match = re.search(pat, html)
            if match:
                real_url = match.group(1)
                break
        if not real_url:
            raise _ResolveFailure('no_url', message='UTIC에서 영상 주소를 찾지 못했습니다.')
        if not real_url.startswith('http') and real_url.startswith('/'):
            real_url = f'https://www.utic.go.kr{real_url}'
        return real_url

    def _resolve_gits(cctvip, route_id, svc_link_id, deadline, session=None):
        """Mirror the /gits branch. Returns a raw URL."""
        query = urlencode({k: v for k, v in {
            'cctvId': cctvip,
            'routeId': route_id,
            'svcLinkId': svc_link_id,
        }.items() if v})
        popup_url = f'https://gits.gg.go.kr/web/popup/webCctvPopup.do?{query}'
        gits_headers = {
            'User-Agent': BROWSER_USER_AGENT,
            'Referer': 'https://gits.gg.go.kr/web/map/webMap.do?opt=3',
        }
        deadline.check()
        resp = requests.get(popup_url, headers=gits_headers,
                            timeout=(2.0, deadline.timeout_for(5.0)))
        if resp.status_code != 200:
            raise _ResolveFailure('upstream_down')
        html = resp.text
        hls_patterns = [
            r'\$\.get\(["\']([^"\']+!hls)["\']',
            r'["\'](https?:\/\/gitsview\.gg\.go\.kr\/[^"\']+!hls)["\']',
            r'["\'](\/\/gitsview\.gg\.go\.kr\/[^"\']+!hls)["\']',
        ]
        for pattern in hls_patterns:
            match_hls = re.search(pattern, html)
            if not match_hls:
                continue
            hls_token_url = match_hls.group(1)
            if hls_token_url.startswith('//'):
                hls_token_url = 'https:' + hls_token_url
            deadline.check()
            hls_resp = verified_request('GET', hls_token_url, headers=gits_headers,
                                        session=session,
                                        timeout=(2.0, deadline.timeout_for(4.0)))
            if hls_resp.status_code == 200:
                m3u8_url = hls_resp.text.strip()
                if m3u8_url.startswith('http'):
                    return m3u8_url
        match_video = (re.search(r'var\s+videoUrl\s*=\s*["\'](http[^"\']+)["\']', html)
                       or re.search(r'<video[^>]+src=["\'](https?://gitsview\.gg\.go\.kr/[^"\']+)["\']', html))
        if match_video:
            return match_video.group(1).replace('http://', 'https://')
        raise _ResolveFailure('no_url', message='GITS에서 영상 주소를 찾지 못했습니다.')

    def _resolve_kb(cctvip, deadline, session=None):
        """Mirror the /kb branch. Returns a raw URL.

        The legacy handler fetches the kbsapi manifest through
        fetch_upstream (up to 3 attempts, (5, 20)s timeouts). Inside the 8s
        resolve budget that is unaffordable, so the manifest hop here is a
        single bounded fetch reusing extract_wowza_query_from_kbs_manifest;
        on any failure the direct kbs_url is returned and the probe decides.
        """
        utic_api_url = f'https://www.utic.go.kr/map/getGyeonggiCctvUrl.do?cctvIp={cctvip}'
        headers = {
            'User-Agent': BROWSER_USER_AGENT,
            'Referer': UTIC_GUIDE_REFERER,
        }
        deadline.check()
        resp = verified_request('GET', utic_api_url, headers=headers,
                                session=session,
                                timeout=(2.0, deadline.timeout_for(5.0)))
        if resp.status_code != 200:
            raise _ResolveFailure('upstream_down')
        kbs_url = resp.text.strip()
        if not kbs_url or kbs_url == 'null':
            raise _ResolveFailure('no_url', message='KB 영상 주소를 찾지 못했습니다.')
        if kbs_url.startswith('//'):
            kbs_url = 'https:' + kbs_url
        if not kbs_url.startswith('http'):
            raise _ResolveFailure('resolver_error')
        if deadline.remaining() >= 3.0 and 'kbsapi.loomex.net/v1/api/cctvRequest' in kbs_url:
            try:
                manifest = verified_request(
                    'GET', kbs_url, headers=headers, session=session,
                    timeout=(1.5, deadline.timeout_for(2.0)))
                if manifest.status_code == 200:
                    wowza_query = extract_wowza_query_from_kbs_manifest(manifest.text)
                    if wowza_query:
                        return (
                            'https://kbscctv-cache.loomex.net/lowStream/_definst_/'
                            f'{cctvip}_low.stream/playlist.m3u8?{wowza_query}'
                        )
            except Exception as exc:
                logger.info('KB cache-URL attempt skipped for %s: %s', cctvip, exc)
        return kbs_url

    def _resolve_jeju(cctv_id, deadline):
        """Mirror the /jeju + /jeju2 branch. Returns a raw URL."""
        short_id = cctv_id.replace('JEJU_', '')
        mapped_id = JEJU_ID_MAP.get(short_id)
        target_id = mapped_id or short_id
        cache_keys = {short_id, target_id}
        cached = redirect_cached_jeju_stream(target_id)
        if not cached and mapped_id:
            cached = redirect_cached_jeju_stream(short_id)
        if cached is not None:
            location = cached.headers.get('Location', '')
            if location:
                return location
        headers = get_jeju_headers()
        try:
            if not jeju_session.cookies:
                if deadline.remaining() >= 4.0:
                    try:
                        verified_request(
                            'GET',
                            JEJU_MAP_PAGE_URL,
                            session=jeju_session,
                            headers=headers,
                            timeout=(2, 4),
                        )
                    except requests.RequestException:
                        pass
            if len(short_id) < 20 and not mapped_id:
                deadline.check()
                info_url = 'https://www.jejuits.go.kr/jido/getCurFeatureInfo.do'
                payload = {
                    'DEVICE_KIND': 'CCTV',
                    'DEVICE_ID': short_id,
                    'maplevel': '14',
                }
                resp = verified_request('POST', info_url, session=jeju_session,
                                        data=payload, headers=headers,
                                        timeout=(2.0, deadline.timeout_for(3.0)))
                if resp.status_code == 200:
                    data = resp.json()
                    if 'stremid' in data:
                        target_id = data['stremid']
                        cache_keys.add(target_id)
                cached = redirect_cached_jeju_stream(target_id)
                if cached is not None:
                    location = cached.headers.get('Location', '')
                    if location:
                        return location
            deadline.check()
            target_api = 'https://www.jejuits.go.kr/jido/streamUrl.do'
            payload = {'DEVICE_ID': target_id}
            resp = verified_request('POST', target_api, session=jeju_session,
                                    data=payload, headers=headers,
                                    timeout=(2.0, deadline.timeout_for(5.0)))
            if resp.status_code != 200:
                raise _ResolveFailure('upstream_down')
            real_url = resp.text.strip().strip('"')
            if real_url.startswith('http'):
                with jeju_lock:
                    for cache_key in cache_keys:
                        jeju_stream_cache[cache_key] = {
                            'url': real_url,
                            'created_at': time.time(),
                        }
                return real_url
            raise _ResolveFailure('resolver_error')
        except _ResolveFailure:
            raise
        except requests.RequestException as exc:
            logger.info('Jeju resolve upstream failed for %s: %s', cctv_id, exc)
            raise _ResolveFailure('upstream_down')

    def _resolve_daejeon(cctv_id, cctvip, deadline, session=None):
        """Mirror the /daejeon branch. Returns (raw MP4 URL, already_probed).

        The legacy handler probes minute MP4 files with Range requests; the
        resolver keeps that probe (it IS the verification for mp4) and the
        central probe step is skipped for its result.
        """
        clean_id = cctv_id.replace('DAEJEON_', '')
        stream_id = clean_id
        if clean_id.startswith('CCTV'):
            num = clean_id[4:]
            stream_id = f'CTV{num.zfill(4)}'
        if not SAFE_ID_PATTERN.fullmatch(stream_id):
            raise _ResolveFailure('resolver_error', message='대전 카메라 ID 형식이 올바르지 않습니다.')
        if cctvip == '118':
            media_path = '01'
        elif cctvip == '119':
            media_path = '02'
        else:
            match = re.match(r'CTV0*(\d+)$', stream_id, re.I)
            if match:
                media_path = '01' if int(match.group(1)) < 51 else '02'
            else:
                media_path = '01'
        probe_headers = {
            'User-Agent': BROWSER_USER_AGENT,
            'Range': 'bytes=0-1',
        }
        now = utc_now() + timedelta(hours=9)
        for offset in [2, 4, 6, 8, 10, 1]:
            if deadline.remaining() < 1.6:
                raise _ResolveFailure('timeout')
            target_time = now - timedelta(minutes=offset)
            timestamp = target_time.strftime('%Y%m%d.%H%M00')
            real_url = (
                f'https://tportal.daejeon.go.kr:37084/{media_path}/media/'
                f'{stream_id}/{stream_id}_{timestamp}.000.mp4'
            )
            try:
                resp = verified_request('GET', real_url, headers=probe_headers,
                                        session=session,
                                        timeout=(1.0, 1.5), stream=True)
                try:
                    if resp.status_code in (200, 206):
                        return real_url, True
                finally:
                    resp.close()
            except requests.RequestException as exc:
                logger.info('Daejeon probe offset=%sm failed: %s', offset, exc)
        raise _ResolveFailure('upstream_down', message='대전 영상 파일이 아직 준비되지 않았습니다.')

    def _resolve_direct(hints, deadline):
        """Direct catalog URL (SPATIC / BUSAN / DAEGU / NTIC / TOPIS / ...).

        Returns (raw URL, url_kind). YouTube is returned unverified
        (the probe cannot validate a watch page); HLS/MP4 go through the
        central probe step.
        """
        url = hints['direct_url'] or hints['url']
        if not url:
            raise _ResolveFailure('no_url')
        if not url.lower().startswith(('http://', 'https://')):
            raise _ResolveFailure('unsupported')
        kind = infer_url_kind(url)
        if kind == 'youtube':
            return url, kind
        if kind not in ('hls', 'mp4'):
            raise _ResolveFailure('unsupported')
        return url, kind

    def _dispatch_resolver(hints, cctv_id, deadline, session=None):
        """Pick a provider resolver from catalog hints. Returns
        (playable_url, url_kind, resolver_name, expires_in_s, cache_age_min,
        already_probed, verified_at_epoch_or_None)."""
        source = (hints['source'] or '').upper()
        kind = (hints['kind'] or '').upper()
        cctvip = hints['cctvip']
        if source == 'UTIC' or kind:
            if kind == 'Z3' and cctvip:
                url, age_min = _resolve_z3(cctvip, cctv_id, deadline, session=session)
                return url, 'hls', 'z3', Z3_TOKEN_VALIDITY_SECONDS, age_min, False, None
            if kind in ('EE', 'EEE', 'KB') and cctvip:
                url = _resolve_kb(cctvip, deadline, session=session)
                return url, 'hls', 'kbs', None, None, False, None
            if not kind:
                # Fix 5: a UTIC row with no kind whose catalog URL is
                # already a direct stream was misrouted to the JSP scrape
                # (which cannot extract it) and failed as no_url.
                direct_url = hints['direct_url']
                if direct_url and infer_url_kind(direct_url) in ('hls', 'mp4'):
                    url, url_kind = _resolve_direct(hints, deadline)
                    return url, url_kind, 'direct', None, None, False, None
            params = {
                'key': get_utic_api_key() or '',
                'cctvid': hints['cctvid'] or cctv_id,
                'cctvName': hints['cctv_name'],
                'kind': kind,
                'cctvip': cctvip,
                'cctvch': '',
                'id': '',
                'cctvpasswd': '',
                'cctvport': '',
            }
            url = _resolve_utic_jsp(params, deadline, session=session)
            return url, 'hls', 'utic', None, None, False, None
        if source == 'GITS':
            gid = cctvip or hints['cctvid'] or cctv_id
            gid = str(gid).replace('GITS_', '').strip()
            url = _resolve_gits(gid, '', '', deadline, session=session)
            return url, 'hls', 'gits', None, None, False, None
        if source == 'JEJU':
            url = _resolve_jeju(cctv_id, deadline)
            return url, infer_url_kind(url), 'jeju', None, None, False, None
        if source == 'DAEJEON':
            url, probed = _resolve_daejeon(cctv_id, cctvip, deadline, session=session)
            return url, 'mp4', 'daejeon', None, None, probed, (time.time() if probed else None)
        if source == 'KBS':
            if cctvip:
                url = _resolve_kb(cctvip, deadline, session=session)
                return url, 'hls', 'kbs', None, None, False, None
            # Fix 4: KBS rows carry no cctvip in their URL, but their
            # original_id IS the cctvIp for getGyeonggiCctvUrl.do
            # (provider_hints stores it as cctvid). Use it — numeric
            # only — to fetch a fresh token instead of probing the
            # expired catalog Wowza URL. NOTE: live check 2026-12-11
            # returned 'null' for the tested ids, so the fresh-token
            # benefit is NOT yet confirmed live; the dispatch is still
            # strictly better than probing a known-expired URL.
            kb_ip = hints['cctvid']
            if kb_ip and kb_ip.isdigit() and SAFE_ID_PATTERN.fullmatch(kb_ip):
                url = _resolve_kb(kb_ip, deadline, session=session)
                return url, 'hls', 'kbs', None, None, False, None
            url, url_kind = _resolve_direct(hints, deadline)
            return url, url_kind, 'kbs', None, None, False, None
        url, url_kind = _resolve_direct(hints, deadline)
        return url, url_kind, 'direct', None, None, False, None

    def _resolve_one(cctv, deadline):
        """Full /resolve pipeline for one id. Returns (payload_dict, resolver_name)."""
        row = _CATALOG.lookup(cctv)
        canonical = _CATALOG.canonical_id(cctv, row)
        hints = _CATALOG.provider_hints(row)
        # Client hints fill gaps only; the catalog wins where it has a value.
        for key in ('source', 'kind', 'cctvip', 'cctvid'):
            if not hints[key]:
                value = (request.args.get(key) or '').strip()
                if value:
                    hints[key] = value
        if not hints['cctvid']:
            hints['cctvid'] = cctv
        if hints['cctvip'] and not SAFE_ID_PATTERN.fullmatch(hints['cctvip']):
            raise _ResolveFailure('resolver_error', message='cctvip 형식이 올바르지 않습니다.')
        fallback_url = hints['direct_url'] or hints['url'] or None
        # One session per call, shared by the resolver and the probe:
        # Nimble binds the signed session to the connection/client that
        # fetched the master playlist, so the probe must reuse it.
        # (A process-global session would mix cookies/connections
        # across cameras; a fresh session per call cannot.)
        session = requests.Session()
        try:
            try:
                url, url_kind, resolver, expires_in_s, cache_age_min, probed, verified_epoch = (
                    _dispatch_resolver(hints, cctv, deadline, session=session)
                )
            except _ResolveFailure as exc:
                _note_resolver_outcome(_resolver_name_for(hints), False, exc.reason)
                if exc.fallback_direct_url is None:
                    exc.fallback_direct_url = fallback_url
                raise
            verified_at = _iso_from_epoch(verified_epoch) if verified_epoch else None
            if not probed and url_kind in ('hls', 'mp4'):
                deadline.check()
                # Probe the RAW url: the proxy-wrapped form changes host
                # and breaks the session binding the probe must preserve.
                probe = _PROBE_CACHE.verify(url, deadline, session=session)
                if not probe.ok:
                    _note_resolver_outcome(resolver, False, 'upstream_down')
                    # Fix 6: the probe detail is the only way to tell a
                    # session 403 from a dead upstream; log it.
                    logger.warning(
                        'Resolve probe failed for %s (resolver=%s): %s',
                        cctv, resolver, probe.detail)
                    raise _ResolveFailure(
                        'upstream_down',
                        message='영상 주소를 받았지만 재생 목록을 확인할 수 없습니다.',
                        fallback_direct_url=fallback_url,
                    )
                verified_at = _iso_from_epoch(probe.checked_at)
            _note_resolver_outcome(resolver, True)
            payload = success_payload(
                cctv, canonical, _make_playable_url(url), url_kind, resolver, verified_at,
                cache_age_min=cache_age_min, expires_in_s=expires_in_s,
            )
            return payload, resolver
        finally:
            session.close()

    def _resolver_name_for(hints):
        source = (hints['source'] or '').upper()
        kind = (hints['kind'] or '').upper()
        if source == 'UTIC' or kind:
            if kind == 'Z3':
                return 'z3'
            if kind in ('EE', 'EEE', 'KB'):
                return 'kbs'
            if not kind and hints['direct_url'] \
                    and infer_url_kind(hints['direct_url']) in ('hls', 'mp4'):
                return 'direct'
            return 'utic'
        if source == 'GITS':
            return 'gits'
        if source == 'JEJU':
            return 'jeju'
        if source == 'DAEJEON':
            return 'daejeon'
        if source == 'KBS':
            return 'kbs'
        return 'direct'

    @app.route('/resolve')
    def resolve_camera():
        """GET /resolve?cctv=<id> — PLAN.md §4.1.

        Always HTTP 200 with a contract payload, except HTTP 400 for a
        missing/oversized id and HTTP 429 from the shared rate limiter.
        """
        cctv = (request.args.get('cctv') or '').strip()
        if not cctv:
            return Response(
                json.dumps({'error': 'missing cctv'}, ensure_ascii=False),
                400, {'Content-Type': 'application/json; charset=utf-8',
                      'Cache-Control': 'no-store'})
        if len(cctv) > RESOLVE_MAX_ID_LENGTH:
            return Response(
                json.dumps({'error': 'cctv too long'}, ensure_ascii=False),
                400, {'Content-Type': 'application/json; charset=utf-8',
                      'Cache-Control': 'no-store'})
        deadline = Deadline(RESOLVE_DEADLINE_SECONDS)
        try:
            payload, _ = _resolve_one(cctv, deadline)
            return Response(
                json.dumps(payload, ensure_ascii=False),
                200, {'Content-Type': 'application/json; charset=utf-8',
                      'Cache-Control': 'no-store'})
        except _ResolveFailure as exc:
            row = _CATALOG.lookup(cctv)
            canonical = _CATALOG.canonical_id(cctv, row)
            hints = _CATALOG.provider_hints(row)
            fallback = exc.fallback_direct_url or hints['direct_url'] or hints['url'] or None
            payload = failure_payload(
                cctv, canonical, exc.reason,
                fallback_direct_url=fallback, message=exc.message)
            return Response(
                json.dumps(payload, ensure_ascii=False),
                200, {'Content-Type': 'application/json; charset=utf-8',
                      'Cache-Control': 'no-store'})
        except TimeoutError:
            row = _CATALOG.lookup(cctv)
            canonical = _CATALOG.canonical_id(cctv, row)
            payload = failure_payload(cctv, canonical, 'timeout')
            return Response(
                json.dumps(payload, ensure_ascii=False),
                200, {'Content-Type': 'application/json; charset=utf-8',
                      'Cache-Control': 'no-store'})
        except requests.RequestException as exc:
            logger.warning('Resolve upstream failed for %s: %s',
                           cctv, redact_text_for_log(exc))
            row = _CATALOG.lookup(cctv)
            canonical = _CATALOG.canonical_id(cctv, row)
            payload = failure_payload(cctv, canonical, 'upstream_down')
            return Response(
                json.dumps(payload, ensure_ascii=False),
                200, {'Content-Type': 'application/json; charset=utf-8',
                      'Cache-Control': 'no-store'})
        except Exception as exc:  # never leak a 500 for one camera
            logger.exception('Resolve failed for %s: %s', cctv, exc)
            row = _CATALOG.lookup(cctv)
            canonical = _CATALOG.canonical_id(cctv, row)
            payload = failure_payload(cctv, canonical, 'unknown')
            return Response(
                json.dumps(payload, ensure_ascii=False),
                200, {'Content-Type': 'application/json; charset=utf-8',
                      'Cache-Control': 'no-store'})

    @app.route('/healthz')
    def healthz():
        """GET /healthz — light resolver summary (PLAN.md §4.1, D8).

        Unlike /health-status (6-7MB), this is a few hundred bytes. ``ok``
        is False only when the Z3 token map is empty (the primary
        interpretation path has no data at all); staleness is reported via
        ``z3_cache_stale`` / ``resolvers.z3`` so monitors can alert on it
        without a blanket refusal (other resolvers are independent of Z3).
        Resolver states are 'ok' | 'degraded' | 'unknown' ('down' is used
        for Z3 only, when its cache is older than the 4h client threshold).
        """
        _, fetched, source = _z3_snapshot()
        entries = len(_z3_cache.get('data') or {})
        age_min = None
        if fetched:
            try:
                age_min = round((utc_now() - fetched).total_seconds() / 60.0, 1)
            except Exception:
                age_min = None
        if entries == 0 or age_min is None:
            z3_state = 'down' if entries == 0 else 'unknown'
        elif age_min <= Z3_STALE_MINUTES:
            z3_state = 'ok'
        elif age_min <= 240.0:
            z3_state = 'degraded'
        else:
            z3_state = 'down'
        resolvers = {'z3': z3_state}
        for name, last in _RESOLVER_LAST.items():
            if name != 'z3':
                resolvers[name] = last['status']
        for name in ('utic', 'gits', 'jeju', 'daejeon', 'kbs', 'direct'):
            resolvers.setdefault(name, 'unknown')
        body = {
            'ok': entries > 0,
            'z3_cache_age_min': age_min,
            'z3_cache_entries': entries,
            'resolvers': resolvers,
            'checked_at': utc_iso_now(),
            'z3_cache_source': source,
            'z3_cache_stale': bool(age_min is not None and age_min > Z3_STALE_MINUTES),
            'catalog_available': _CATALOG.available,
            'catalog_rows': _CATALOG.row_count,
        }
        return Response(
            json.dumps(body, ensure_ascii=False),
            200, {'Content-Type': 'application/json; charset=utf-8',
                  'Cache-Control': 'no-store'})

@app.route('/')
def serve_index():
    return send_from_directory(STATIC_ROOT, 'index.html')


@app.route('/health')
def health_check():
    with lock:
        active_streams = len(streams)
    return {
        'status': 'ok',
        'active_streams': active_streams,
        'max_streams': MAX_STREAMS,
    }


def read_status_snapshot(path, fallback):
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            data = json.load(handle)
        with status_snapshot_lock:
            status_snapshot_cache[path] = copy.deepcopy(data)
        return data, None
    except FileNotFoundError:
        error = 'status-not-found'
    except (OSError, json.JSONDecodeError) as exc:
        logger.error("Status snapshot read failed for %s: %s", path, exc)
        error = 'status-read-failed'

    with status_snapshot_lock:
        cached = copy.deepcopy(status_snapshot_cache.get(path))
    if cached is not None:
        return cached, f'{error}-serving-stale'
    return copy.deepcopy(fallback), error


@app.route('/health-status')
def serve_health_status():
    data, error = read_status_snapshot(
        HEALTH_STATUS_FILE,
        {'regions': {}, 'last_updated': None, 'service_status': 'UNKNOWN'},
    )
    if isinstance(data, dict):
        data['_served_by'] = 'oracle-proxy'
        data['_served_at'] = utc_now().strftime('%Y-%m-%dT%H:%M:%SZ')
        if error:
            data['error'] = error
            data['_stale'] = error.endswith('-serving-stale')
    return Response(
        json.dumps(data, ensure_ascii=False),
        200,
        {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store' if error else 'public, max-age=120'
        }
    )


def serve_json_file(path, missing_payload, served_by='oracle-proxy', max_age=120):
    data, error = read_status_snapshot(path, missing_payload)
    if error == 'status-not-found':
        return Response(
            json.dumps(missing_payload, ensure_ascii=False),
            404,
            {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'}
        )

    if isinstance(data, dict):
        data['_served_by'] = served_by
        data['_served_at'] = utc_now().strftime('%Y-%m-%dT%H:%M:%SZ')
        if error:
            data['error'] = error
            data['_stale'] = error.endswith('-serving-stale')
    return Response(
        json.dumps(data, ensure_ascii=False),
        200,
        {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store' if error else f'public, max-age={max_age}'
        }
    )


@app.route('/canary-status')
def serve_canary_status():
    return serve_json_file(
        CANARY_STATUS_FILE,
        {'regions': {}, 'cameras': {}, 'generated_at': None, 'error': 'canary-status-not-found'},
        max_age=90
    )


@app.route('/ops-status')
def serve_ops_status():
    return serve_json_file(
        OPS_STATUS_FILE,
        {'service_status': 'UNKNOWN', 'generated_at': None, 'error': 'ops-status-not-found'},
        max_age=90
    )


@app.route('/canary-history')
def serve_canary_history():
    return serve_json_file(
        CANARY_HISTORY_FILE,
        [],
        max_age=90
    )


@app.route('/z3-cache.json')
def serve_z3_cache():
    try:
        payload = get_z3_cache_payload()
        status = 200 if payload.get('data') else 503
        return Response(
            json.dumps(payload, ensure_ascii=False, separators=(',', ':')),
            status,
            {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'public, max-age=300'
            }
        )
    except Exception as exc:
        logger.error("Z3 cache endpoint failed: %s", exc)
        return Response(
            json.dumps({'error': 'z3-cache-unavailable'}),
            503,
            {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'}
        )

# === Highway traffic (data.ex.co.kr trafficAmountByRealtime) ===
# Mirrors the Z3 cache pattern: one in-memory snapshot, refreshed at most once
# per TTL, never refreshed concurrently, and the last good snapshot is served
# (marked stale) when the upstream is down or rejects the key.
HIGHWAY_TRAFFIC_TTL_SECONDS = min(300, max(120, env_int('HIGHWAY_TRAFFIC_TTL_SECONDS', 180)))
HIGHWAY_TRAFFIC_RETRY_SECONDS = max(15, env_int('HIGHWAY_TRAFFIC_RETRY_SECONDS', 60))
HIGHWAY_TRAFFIC_TIMEOUT_SECONDS = env_float('HIGHWAY_TRAFFIC_TIMEOUT_SECONDS', 15.0)
HIGHWAY_TRAFFIC_MAX_PAGES = max(1, env_int('HIGHWAY_TRAFFIC_MAX_PAGES', 30))
HIGHWAY_TRAFFIC_CONNECT_TIMEOUT_SECONDS = env_float('HIGHWAY_TRAFFIC_CONNECT_TIMEOUT_SECONDS', 5.0)
# The Worker relay is reachable from Fly but the nationwide snapshot takes
# ~20-25 s to arrive through it, so it gets a longer read budget. Requests never
# queue behind a refresh (see get_highway_traffic_payload), so this only ties
# up the single refreshing thread.
HIGHWAY_TRAFFIC_RELAY_TIMEOUT_SECONDS = env_float('HIGHWAY_TRAFFIC_RELAY_TIMEOUT_SECONDS', 45.0)
# data.ex.co.kr does not answer from overseas hosts (Fly runs in Tokyo), so
# the request can be relayed through the project's existing proxies:
#   oracle - the Korean Oracle host's /proxy?url=... (PUBLIC_PROXY_BASE)
#   worker - the Cloudflare Worker's /proxy?url=... (WORKER_PROXY_BASE)
# "auto" tries the route that last worked first, then the rest in order.
# "direct", "oracle" or "worker" pin one route; "relay" uses both relays.
HIGHWAY_TRAFFIC_ROUTES = ('direct', 'oracle', 'worker')
HIGHWAY_TRAFFIC_ROUTE_MODE = (first_env('HIGHWAY_TRAFFIC_ROUTE', default='auto') or 'auto').strip().lower()
if HIGHWAY_TRAFFIC_ROUTE_MODE not in ('auto', 'relay') + HIGHWAY_TRAFFIC_ROUTES:
    HIGHWAY_TRAFFIC_ROUTE_MODE = 'auto'
_highway_traffic_cache = {
    'lock': threading.Lock(),
    'snapshot': None,       # last good payload
    'fetched_mono': None,   # monotonic time of last good fetch
    'last_attempt': None,   # monotonic time of last attempt (good or bad)
    'last_error': None,     # short error code for the last failed attempt
    'preferred_route': None,  # 'direct' or 'relay' after a successful fetch
}


def _exdata_route_url(url, route):
    if route == 'direct':
        return url
    base = PUBLIC_PROXY_BASE if route == 'oracle' else WORKER_PROXY_BASE
    base = (base or '').rstrip('/')
    if not base:
        return None
    return f"{base}/proxy?url={quote(url, safe='')}"


def _fetch_exdata_json_once(url, label):
    read_timeout = HIGHWAY_TRAFFIC_RELAY_TIMEOUT_SECONDS if label == 'worker' else HIGHWAY_TRAFFIC_TIMEOUT_SECONDS
    response = requests.get(
        url,
        timeout=(HIGHWAY_TRAFFIC_CONNECT_TIMEOUT_SECONDS, read_timeout),
        headers={'User-Agent': 'CCTV-Proxy/1.0 (+https://github.com/pyw31337/cctv)'},
    )
    if response.status_code in (401, 403):
        raise KeyProblemError(f'data.ex.co.kr ({label}) HTTP {response.status_code}')
    # Since 2026-12-23 data.ex.co.kr answers good payloads with HTTP 202.
    if not 200 <= response.status_code < 300:
        raise UpstreamError(f'data.ex.co.kr ({label}) HTTP {response.status_code}')
    try:
        return response.json()
    except ValueError as exc:
        raise UpstreamError(f'data.ex.co.kr ({label}) returned non-JSON (blocked or maintenance?)') from exc


def _exdata_route_order():
    if HIGHWAY_TRAFFIC_ROUTE_MODE in HIGHWAY_TRAFFIC_ROUTES:
        return [HIGHWAY_TRAFFIC_ROUTE_MODE]
    routes = list(HIGHWAY_TRAFFIC_ROUTES)
    if HIGHWAY_TRAFFIC_ROUTE_MODE == 'relay':
        routes.remove('direct')
    preferred = _highway_traffic_cache.get('preferred_route')
    if preferred in routes:
        routes.remove(preferred)
        routes.insert(0, preferred)
    return routes


def _fetch_exdata_json(url):
    """Fetch via direct and/or Worker relay; key errors are never retried."""

    last_exc = None
    for route in _exdata_route_order():
        target = _exdata_route_url(url, route)
        if not target:
            continue
        try:
            payload = _fetch_exdata_json_once(target, route)
        except KeyProblemError:
            raise
        except (UpstreamError, requests.RequestException) as exc:
            last_exc = exc
            logger.warning('Highway traffic %s route failed: %s', route, redact_text_for_log(exc))
            continue
        _highway_traffic_cache['preferred_route'] = route
        return payload
    if last_exc is None:
        raise UpstreamError('no highway traffic route configured')
    raise last_exc


def _warn_demo_key_once(message):
    if not _highway_traffic_cache.get('demo_warned'):
        _highway_traffic_cache['demo_warned'] = True
        logger.warning(message)


def fetch_highway_traffic_snapshot():
    api_key, is_demo = resolve_api_key(
        'EX_API_KEY', 'EXDATA_API_KEY', demo_key=EXDATA_DEMO_KEY, label='data.ex.co.kr', log=_warn_demo_key_once
    )
    payload = _fetch_exdata_json(build_exdata_traffic_url(api_key))
    rows = list(check_exdata_payload(payload))

    # The demo response has been observed to return the whole nationwide
    # snapshot at once. If upstream ever pages it, follow pageNo defensively.
    try:
        total = int(payload.get('count') or 0)
    except (TypeError, ValueError):
        total = 0
    page_size = len(rows)
    page = 1
    while page_size and total > len(rows) and page < HIGHWAY_TRAFFIC_MAX_PAGES:
        page += 1
        extra = check_exdata_payload(_fetch_exdata_json(build_exdata_traffic_url(api_key, page_no=page, num_of_rows=page_size)))
        if not extra:
            break
        rows.extend(extra)

    return build_traffic_snapshot(
        rows,
        fetched_at=utc_now().strftime('%Y-%m-%dT%H:%M:%SZ'),
        demo_key=is_demo,
    )


def _highway_traffic_due(cache):
    now = time.monotonic()
    fresh = cache['fetched_mono'] is not None and now - cache['fetched_mono'] < HIGHWAY_TRAFFIC_TTL_SECONDS
    if fresh:
        return False
    last_attempt = cache['last_attempt']
    return last_attempt is None or now - last_attempt >= HIGHWAY_TRAFFIC_RETRY_SECONDS


def get_highway_traffic_payload():
    cache = _highway_traffic_cache
    if _highway_traffic_due(cache):
        lock = cache['lock']
        # Never queue request threads behind a slow upstream refresh: serve the
        # current snapshot (or 503 warming_up) while one thread refreshes.
        if not lock.acquire(blocking=False):
            refreshing = True
        else:
            refreshing = False
            try:
                if _highway_traffic_due(cache):
                    cache['last_attempt'] = time.monotonic()
                    try:
                        cache['snapshot'] = fetch_highway_traffic_snapshot()
                        cache['fetched_mono'] = time.monotonic()
                        cache['last_error'] = None
                    except KeyProblemError as exc:
                        cache['last_error'] = 'key_problem'
                        logger.error('Highway traffic key problem: %s', redact_text_for_log(exc))
                    except UpstreamError as exc:
                        cache['last_error'] = 'upstream_error'
                        logger.error('Highway traffic upstream error: %s', redact_text_for_log(exc))
                    except requests.RequestException as exc:
                        cache['last_error'] = 'upstream_unreachable'
                        logger.error('Highway traffic fetch failed: %s', redact_text_for_log(exc))
            finally:
                lock.release()
    else:
        refreshing = False

    snapshot = cache['snapshot']
    error = cache['last_error']
    if snapshot is None:
        if refreshing:
            return None, 'warming_up'
        return None, error or 'highway-traffic-unavailable'
    payload = dict(snapshot)
    age = None
    if cache['fetched_mono'] is not None:
        age = round(time.monotonic() - cache['fetched_mono'])
    payload['age_seconds'] = age
    payload['stale'] = bool(error) or (age is not None and age > HIGHWAY_TRAFFIC_TTL_SECONDS * 2)
    if error:
        payload['error'] = error
    return payload, error


@app.route('/highway-traffic')
def serve_highway_traffic():
    try:
        payload, error = get_highway_traffic_payload()
    except Exception as exc:
        logger.error('Highway traffic endpoint failed: %s', redact_text_for_log(exc))
        payload, error = None, 'highway-traffic-unavailable'
    if payload is None:
        return Response(
            json.dumps({'ok': False, 'error': error, 'routes': [], 'sections': []}, ensure_ascii=False),
            503,
            {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'},
        )
    max_age = 30 if payload.get('stale') else 60
    body = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': f'public, max-age={max_age}',
        'Vary': 'Accept-Encoding',
    }
    # The nationwide snapshot is a few hundred KB of repetitive JSON.
    if 'gzip' in (request.headers.get('Accept-Encoding') or '').lower():
        body = gzip.compress(body, compresslevel=5)
        headers['Content-Encoding'] = 'gzip'
    return Response(body, 200, headers)


# STATIC_ROOT is a full git checkout on the Oracle host (.git, deploy keys,
# logs, .env), so only the public web assets that GitHub Pages also publishes
# may be served from it.
PUBLIC_STATIC_EXTENSIONS = {'.html', '.js', '.css', '.json', '.png', '.ico', '.svg', '.webmanifest'}
PRIVATE_STATIC_DIRS = {
    'venv', 'scripts', 'server', 'rtsp-server', 'workers', 'ops', 'utils', 'docs', 'logs',
    'node_modules', 'collectors', 'artifacts_backup', '_legacy_backup', 'debug_html', '__pycache__',
}


def is_public_static_path(path):
    parts = path.replace('\\', '/').split('/')
    if any(not part or part.startswith('.') for part in parts):
        return False
    if parts[0] in PRIVATE_STATIC_DIRS:
        return False
    return os.path.splitext(parts[-1])[1].lower() in PUBLIC_STATIC_EXTENSIONS


@app.route('/<path:path>')
def serve_static(path):
    if not is_public_static_path(path):
        abort(404)
    return send_from_directory(STATIC_ROOT, path)

def fetch_upstream(url, headers, attempts=3, max_redirects=5):
    current_url = url
    for redirect_count in range(max_redirects + 1):
        if not is_safe_proxy_target(current_url):
            raise ValueError(f"Blocked unsafe proxy target: {current_url}")

        hop_headers = headers_for_redirect_hop(headers, current_url)
        last_error = None
        resp = None
        for attempt in range(1, attempts + 1):
            try:
                resp = verified_request(
                    'GET',
                    current_url,
                    timeout=(5, 20),
                    headers=hop_headers,
                    allow_redirects=False,
                    stream=True,
                )
                if resp.status_code in TRANSIENT_UPSTREAM_STATUSES and attempt < attempts:
                    resp.close()
                    time.sleep(0.25 * attempt)
                    continue
                break
            except requests.RequestException as exc:
                last_error = exc
                if attempt < attempts:
                    time.sleep(0.25 * attempt)
                    continue
                raise

        if resp is None:
            if last_error:
                raise last_error
            raise RuntimeError(f"Failed to fetch upstream URL: {current_url}")

        if resp.is_redirect or resp.is_permanent_redirect:
            location = resp.headers.get('Location')
            if not location:
                return resp
            next_url = urljoin(current_url, location)
            if not is_safe_proxy_target(next_url):
                resp.close()
                raise ValueError(f"Blocked unsafe redirect target: {next_url}")
            resp.close()
            current_url = next_url
            continue

        return resp

    raise ValueError(f"Too many redirects while fetching {url}")


def read_upstream_body(response):
    """Read a proxied response with a hard memory bound."""
    content_length = response.headers.get('Content-Length')
    try:
        if content_length is not None and int(content_length) > MAX_PROXY_RESPONSE_BYTES:
            raise ValueError('Upstream response is too large')
    except ValueError as exc:
        if str(exc) == 'Upstream response is too large':
            raise

    chunks = []
    total = 0
    for chunk in response.iter_content(chunk_size=64 * 1024):
        if not chunk:
            continue
        total += len(chunk)
        if total > MAX_PROXY_RESPONSE_BYTES:
            raise ValueError('Upstream response is too large')
        chunks.append(chunk)
    return b''.join(chunks)

@app.route('/stream')
def stream_video():
    url = request.args.get('url')
    if not url:
        return "Missing URL", 400
    if not is_safe_stream_target(url):
        logger.warning("Stream target rejected by safety filter: %s", redact_url_for_log(url))
        return "Unsafe stream target", 400
    
    stream_id = get_stream_id(url)
    stream_dir = os.path.join(HLS_DIR, stream_id)
    playlist_path = os.path.join(stream_dir, 'index.m3u8')
    
    with lock:
        # Update keepalive
        if stream_id in streams:
            streams[stream_id]['last_access'] = time.time()
        else:
            # Check limits
            if len(streams) >= MAX_STREAMS:
                return "Server busy (max streams reached)", 503
                
            # Start new stream
            os.makedirs(stream_dir, exist_ok=True)
            
            # FFmpeg: Low CPU preset, low FPS, scaled down
            cmd = [
                'ffmpeg',
                '-rtsp_transport', 'tcp',
                '-i', url,
                '-c:v', 'libx264',
                '-preset', 'ultrafast',
                '-tune', 'zerolatency',
                '-r', '15',             # 15 FPS
                '-vf', 'scale=-2:360',  # 360p height
                '-g', '30',             # Keyframe every 2s
                '-sc_threshold', '0',
                '-hls_time', '2',
                '-hls_list_size', '3',
                '-hls_flags', 'delete_segments+temp_file',
                '-f', 'hls',
                os.path.join(stream_dir, 'index.m3u8')
            ]
            
            logger.info(f"Starting FFmpeg for {stream_id}")
            proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            streams[stream_id] = {
                'process': proc,
                'last_access': time.time(),
                'url': url
            }
            
    # Do not hold the global stream lock while FFmpeg produces its first
    # segment. Other requests must still be able to refresh or stop streams.
    deadline = time.monotonic() + max(0.0, STREAM_START_TIMEOUT)
    while not os.path.exists(playlist_path) and time.monotonic() < deadline:
        with lock:
            current = streams.get(stream_id)
            if current is None:
                return "Stream stopped", 503
            if current['process'].poll() is not None:
                break
            current['last_access'] = time.time()
        time.sleep(0.1)

    with lock:
        current = streams.get(stream_id)
        if current is None:
            return "Stream stopped", 503
        if current['process'].poll() is not None and not os.path.exists(playlist_path):
            proc = current['process']
            del streams[stream_id]
        else:
            proc = None

    if proc is not None:
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(stream_dir, ignore_errors=True)
        return "Stream failed to start", 502

    # Redirect to the HLS endpoint so relative TS segments work
    return flask.redirect(f"/hls/{stream_id}/index.m3u8")

@app.route('/hls/<stream_id>/<filename>')
def serve_hls(stream_id, filename):
    # Security check
    if '..' in stream_id or '..' in filename:
        abort(400)
        
    with lock:
        if stream_id in streams:
            streams[stream_id]['last_access'] = time.time()
            
    return send_from_directory(os.path.join(HLS_DIR, stream_id), filename)

PROXY_BODY_ATTEMPTS = 3
PROXY_BODY_RETRY_BUDGET_SECONDS = 10


def is_restarting_playlist(resp, url):
    """cctvsec answers 404 for about a second while a stream restarts."""
    parsed = urlparse(url)
    return (resp.status_code == 404
            and (parsed.hostname or '').lower() == 'cctvsec.ktict.co.kr'
            and parsed.path.endswith('.m3u8'))


def fetch_upstream_buffered(url, headers):
    """fetch_upstream plus the whole body. Some CCTV origins (cctvsec.ktict.co.kr)
    drop the connection mid-body at random; repeating the request succeeds."""
    started = time.monotonic()
    for attempt in range(1, PROXY_BODY_ATTEMPTS + 1):
        resp = fetch_upstream(url, headers)
        try:
            if attempt < PROXY_BODY_ATTEMPTS and is_restarting_playlist(resp, url):
                time.sleep(0.5 * attempt)
                continue
            body = read_upstream_body(resp)
            # Same state requests leaves after .content, so callers can re-read it.
            resp._content, resp._content_consumed = body, True
            return resp
        except requests.RequestException as exc:
            if (attempt == PROXY_BODY_ATTEMPTS
                    or time.monotonic() - started > PROXY_BODY_RETRY_BUDGET_SECONDS):
                raise
            logger.warning("Proxy body interrupted (%s), retry %d", type(exc).__name__, attempt)
        finally:
            resp.close()
        time.sleep(0.15 * attempt)


@app.route('/proxy')
def proxy_stream():
    """Simple pass-through proxy for SSL/CORS issues"""
    target_url = request.args.get('url')
    if not target_url:
        return "Missing URL", 400
    if not is_safe_proxy_target(target_url):
        logger.warning("Proxy target rejected by safety filter: %s", redact_url_for_log(target_url))
        return "Unsafe proxy target", 400
    target_url = add_utic_api_key(target_url)
        
    try:
        # Fetch fully before responding so transient upstream resets can be retried.
        resp = fetch_upstream_buffered(target_url, build_proxy_headers(target_url))
        
        # Use stream=False for manifest rewriting if it's a small text file
        # But for video segments (TS), we want streaming.
        content_type = resp.headers.get('Content-Type', '').lower()
        is_manifest = (
            target_url.endswith('.m3u8')
            or 'mpegurl' in content_type
            or 'm3u8' in content_type
        )
        
        if is_manifest:
            try:
                content = read_upstream_body(resp).decode('utf-8', 'replace')
            finally:
                resp.close()
            # Rewrite relative paths to absolute proxied paths
            # Jeju uses /hls/....ts
            # Replace lines starting with / or not starting with http
            lines = content.splitlines()
            new_lines = []
            for line in lines:
                if line.strip() and not line.startswith('#'):
                    base_url = target_url
                    target_path_tail = target_url.split('?', 1)[0].rstrip('/').rsplit('/', 1)[-1]
                    if (
                        'kbsapi.loomex.net/v1/api/cctvRequest' in target_url
                        and not target_url.endswith('/')
                        and '.' not in target_path_tail
                    ):
                        base_url = target_url + '/'
                    full_segment_url = urljoin(base_url, line.strip())
                    new_lines.append(build_same_host_proxy_url(full_segment_url))
                else:
                    new_lines.append(line)
            
            rewritten_content = "\n".join(new_lines).encode('utf-8')
            
            excluded_headers = ['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'access-control-allow-origin', 'content-type']
            resp_headers = [(name, value) for (name, value) in resp.raw.headers.items()
                       if name.lower() not in excluded_headers]
            resp_headers.append(('Access-Control-Allow-Origin', '*'))
            resp_headers.append(('Cache-Control', 'no-store, max-age=0'))
            resp_headers.append(('Content-Type', 'application/vnd.apple.mpegurl'))
            
            return Response(rewritten_content, resp.status_code, resp_headers)
        
        excluded_headers = ['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'access-control-allow-origin']
        resp_headers = [(name, value) for (name, value) in resp.raw.headers.items()
                   if name.lower() not in excluded_headers]
        
        # Add CORS (Force single *)
        resp_headers.append(('Access-Control-Allow-Origin', '*'))
        resp_headers.append(('Cache-Control', 'no-store, max-age=0'))
        
        try:
            body = read_upstream_body(resp)
        finally:
            resp.close()
        response = Response(body, resp.status_code, resp_headers)
        if resp.status_code == 200 and content_type.startswith('video/mp4'):
            # iOS Safari only plays MP4 from servers that answer Range with 206.
            response.make_conditional(request.environ, accept_ranges=True, complete_length=len(body))
        return response
    except Exception as e:
        logger.error("Proxy error for %s: %s", redact_url_for_log(target_url), redact_text_for_log(e))
        return "Proxy unavailable", 502, {'X-Proxy-Error': type(e).__name__}

# === Daejeon Proxy Logic ===
@app.route('/daejeon')
def proxy_daejeon():
    cctv_id = request.args.get('id')
    if not cctv_id:
        return "Missing ID", 400

    # Clean ID: DAEJEON_CCTV08 -> CTV0008
    clean_id = cctv_id.replace("DAEJEON_", "")
    stream_id = clean_id
    if clean_id.startswith("CCTV"):
        num = clean_id[4:] # "08"
        stream_id = f"CTV{num.zfill(4)}"
    if not SAFE_ID_PATTERN.fullmatch(stream_id):
        return "Invalid ID", 400

    def get_media_path(stream):
        cctvip = request.args.get('cctvip', '')
        if cctvip == '118':
            return '01'
        if cctvip == '119':
            return '02'
        match = re.match(r'CTV0*(\d+)$', stream, re.I)
        if match:
            number = int(match.group(1))
            return '01' if number < 51 else '02'
        return '01'

    media_path = get_media_path(stream_id)

    # Daejeon publishes minute MP4 files with a short delay. Probe recent
    # timestamps so playback does not fail just because the newest file is late.
    now = utc_now() + timedelta(hours=9)
    last_url = None
    probe_headers = {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        "Range": "bytes=0-1",
    }
    for offset in [2, 4, 6, 8, 10, 1]:
        target_time = now - timedelta(minutes=offset)
        timestamp = target_time.strftime("%Y%m%d.%H%M00")
        real_url = f"https://tportal.daejeon.go.kr:37084/{media_path}/media/{stream_id}/{stream_id}_{timestamp}.000.mp4"
        last_url = real_url
        try:
            resp = verified_request('GET', real_url, headers=probe_headers, timeout=(1.0, 1.5), stream=True)
            if resp.status_code in (200, 206):
                logger.info(f"Proxying Daejeon {cctv_id} offset={offset}m -> {real_url}")
                return flask.redirect(real_url)
            logger.info(f"Daejeon {cctv_id} offset={offset}m unavailable: {resp.status_code}")
        except requests.RequestException as exc:
            logger.info(f"Daejeon {cctv_id} offset={offset}m probe failed: {exc}")

    logger.warning(f"Daejeon {cctv_id} no recent MP4 found; last tried {last_url}")
    return "Daejeon stream not ready", 502

# === Baltic Live Cam Dynamic Token Proxy Logic ===
@app.route('/baltic')
def proxy_baltic():
    cam_id = request.args.get('id')
    if not cam_id:
        return "Missing camera ID", 400

    ajax_url = "https://balticlivecam.com/wp-admin/admin-ajax.php"
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'Referer': 'https://balticlivecam.com/'
    }
    post_data = {
        'action': 'auth_token',
        'id': str(cam_id),
        'embed': '0',
        'main_referer': 'https://balticlivecam.com/'
    }
    
    try:
        # 1. Fetch the dynamic token stream URL from Baltic Live Cam AJAX API
        resp = requests.post(ajax_url, data=post_data, headers=headers, timeout=6)
        if resp.status_code != 200:
            return f"Baltic Live Cam AJAX failed with status {resp.status_code}", 502
        
        # 2. Extract m3u8 stream URL
        html_content = resp.text
        m3u8_match = re.search(r'https?://[^"\'\s]+?\.m3u8(?:\?[^"\'\s]*)?', html_content, re.IGNORECASE)
        if not m3u8_match:
            return "m3u8 stream url not found in Baltic Live Cam response", 502
            
        raw_hls_url = m3u8_match.group(0).replace('\\/', '/').replace('\\u0026', '&')
        if not is_safe_proxy_target(raw_hls_url):
            return "Baltic Live Cam returned an unsafe stream URL", 502
        
        # 3. Request the m3u8 file contents
        stream_headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Referer': 'https://balticlivecam.com/'
        }
        stream_resp = requests.get(raw_hls_url, headers=stream_headers, timeout=6)
        if stream_resp.status_code != 200:
            return f"Failed to fetch upstream HLS manifest: {stream_resp.status_code}", 502
            
        # 4. Rewrite relative stream tracks/segments inside playlist to absolute proxied URLs
        content = stream_resp.text
        lines = content.splitlines()
        new_lines = []
        for line in lines:
            if line.strip() and not line.startswith('#'):
                full_segment_url = urljoin(raw_hls_url, line.strip())
                new_lines.append(build_public_proxy_url(full_segment_url))
            else:
                new_lines.append(line)
                
        rewritten_content = "\n".join(new_lines).encode('utf-8')
        
        # 5. Return rewritten stream to the Hls.js client with proper headers
        resp_headers = [
            ('Access-Control-Allow-Origin', '*'),
            ('Cache-Control', 'no-store, max-age=0'),
            ('Content-Type', 'application/vnd.apple.mpegurl')
        ]
        return Response(rewritten_content, 200, resp_headers)
        
    except Exception as e:
        logger.error(f"Baltic proxy error for cam {cam_id}: {e}")
        return "Baltic proxy unavailable", 502


# === SkylineWebcams Dynamic Token Proxy ===
@timed_cache(seconds=60)
def get_cached_skyline_manifest(source_url: str) -> tuple:
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': 'https://www.skylinewebcams.com/',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    }
    try:
        resp = fetch_provider_page(source_url, SKYLINE_DOMAINS, headers, 8)
        if resp.status_code != 200:
            return f"SkylineWebcams page fetch failed: {resp.status_code}", 502

        html = resp.text
        import re as _re
        tokens = _re.findall(r'hd-auth\.skylinewebcams\.com/live\.m3u8\?a=([a-zA-Z0-9]+)', html) or _re.findall(r'live\.m3u8\?a=([a-zA-Z0-9]+)', html)
        if not tokens:
            return "SkylineWebcams: m3u8 token not found in page", 502

        token = tokens[0]
        hls_url = f"https://hd-auth.skylinewebcams.com/live.m3u8?a={token}"

        # Fetch and relay the HLS manifest
        stream_headers = {'User-Agent': headers['User-Agent'], 'Referer': 'https://www.skylinewebcams.com/'}
        stream_resp = requests.get(hls_url, headers=stream_headers, timeout=8)
        
        # [Self-healing] If the initial stream fetch fails, try to recrawl the page once more
        if stream_resp.status_code != 200:
            logger.warning(f"Skyline: HLS token invalid or expired (status={stream_resp.status_code}). Recrawling...")
            resp = fetch_provider_page(source_url, SKYLINE_DOMAINS, headers, 8)
            if resp.status_code == 200:
                html = resp.text
                tokens = _re.findall(r'hd-auth\.skylinewebcams\.com/live\.m3u8\?a=([a-zA-Z0-9]+)', html) or _re.findall(r'live\.m3u8\?a=([a-zA-Z0-9]+)', html)
                if tokens:
                    token = tokens[0]
                    hls_url = f"https://hd-auth.skylinewebcams.com/live.m3u8?a={token}"
                    stream_resp = requests.get(hls_url, headers=stream_headers, timeout=8)

        if stream_resp.status_code != 200:
            return f"SkylineWebcams HLS fetch failed after retry: {stream_resp.status_code}", 502

        content = stream_resp.text
        lines = content.splitlines()
        new_lines = []
        for line in lines:
            if line.strip() and not line.startswith('#'):
                full_url = urljoin(hls_url, line.strip())
                new_lines.append(build_public_proxy_url(full_url))
            else:
                new_lines.append(line)

        rewritten = "\n".join(new_lines).encode('utf-8')
        return rewritten, 200
    except Exception as e:
        logger.error("Skyline manifest error: %s", e)
        return "Skyline unavailable", 502

@app.route('/skyline')
def proxy_skyline():
    """Fetch a fresh HLS token from SkylineWebcams page and return the m3u8 content."""
    source_url = request.args.get('url')
    if not source_url:
        return "Missing source URL", 400
    if not is_allowed_provider_url(source_url, SKYLINE_DOMAINS):
        return "Unsupported source URL", 400

    result, status = get_cached_skyline_manifest(source_url)
    if status == 200:
        return Response(result, 200, [
            ('Access-Control-Allow-Origin', '*'),
            ('Cache-Control', 'no-store, max-age=0'),
            ('Content-Type', 'application/vnd.apple.mpegurl'),
        ])
    return result, status

# === WhatUpCam JSONP Stream Proxy ===
@timed_cache(seconds=60)
def get_cached_whatsupcam_manifest(source_url: str, slug_override: str) -> tuple:
    import re as _re
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        'Referer': 'https://www.whatsupcams.com/',
    }

    slug = slug_override
    if not slug:
        try:
            resp = fetch_provider_page(source_url, WHATSUPCAM_DOMAINS, headers, 8)
            slugs = _re.findall(r'services\.whatsupcams\.com/wgt/([a-zA-Z0-9_-]+)', resp.text)
            if not slugs:
                return "WhatUpCam: widget slug not found in page", 502
            slug = slugs[0]
        except Exception as e:
            logger.error("WhatUpCam page error for %s: %s", redact_url_for_log(source_url), e)
            return "WhatUpCam page unavailable", 502

    api_url = f"https://services.whatsupcams.com/streams/{slug}?jsonp=true"
    try:
        api_resp = requests.get(api_url, headers={'Referer': 'https://services.whatsupcams.com/'}, timeout=8)
        raw = api_resp.text
        hls_match = _re.search(r'"url"\s*:\s*"(https?://[^"]+\.m3u8[^"]*)"', raw)
        if not hls_match:
            return "WhatUpCam: HLS URL not found in stream API", 502
        hls_url = hls_match.group(1)
    except Exception as e:
        logger.error("WhatUpCam stream API error for %s: %s", slug, e)
        return "WhatUpCam stream API unavailable", 502
    if not is_safe_proxy_target(hls_url):
        return "WhatUpCam: unsafe HLS URL", 502

    # Relay manifest
    try:
        stream_resp = requests.get(hls_url, headers={'Referer': 'https://www.whatsupcams.com/'}, timeout=8)
        if stream_resp.status_code != 200:
            return f"WhatUpCam HLS fetch failed: {stream_resp.status_code}", 502

        content = stream_resp.text
        lines = content.splitlines()
        new_lines = []
        for line in lines:
            if line.strip() and not line.startswith('#'):
                full_url = urljoin(hls_url, line.strip())
                new_lines.append(build_public_proxy_url(full_url))
            else:
                new_lines.append(line)

        rewritten = "\n".join(new_lines).encode('utf-8')
        return rewritten, 200
    except Exception as e:
        logger.error("WhatUpCam HLS relay error: %s", e)
        return "WhatUpCam HLS unavailable", 502

@app.route('/whatsupcam')
def proxy_whatsupcam():
    """
    Depth-1: Fetch WhatUpCam source page to extract widget slug.
    Depth-2: Call JSONP stream API to get HLS URL.
    Depth-3: Relay HLS manifest with proxied segment URLs.
    """
    source_url = request.args.get('url')
    slug_override = request.args.get('slug')
    if not source_url and not slug_override:
        return "Missing source URL or slug", 400
    if slug_override and not SAFE_ID_PATTERN.fullmatch(slug_override):
        return "Invalid slug", 400
    if not slug_override and not is_allowed_provider_url(source_url, WHATSUPCAM_DOMAINS):
        return "Unsupported source URL", 400

    result, status = get_cached_whatsupcam_manifest(source_url, slug_override)
    if status == 200:
        return Response(result, 200, [
            ('Access-Control-Allow-Origin', '*'),
            ('Cache-Control', 'no-store, max-age=0'),
            ('Content-Type', 'application/vnd.apple.mpegurl'),
        ])
    return result, status

# === Roundshot Snapshot Proxy ===
@app.route('/roundshot')
def proxy_roundshot():
    """
    Fetch Roundshot page to parse og:image Cam ID and redirect to latest image.
    E.g., /roundshot?url=https://zermatt.roundshot.com/blauherd
    """
    source_url = request.args.get('url')
    if not source_url:
        return "Missing source URL", 400
    if not is_allowed_provider_url(source_url, ROUNDSHOT_DOMAINS):
        return "Unsupported source URL", 400

    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    }
    try:
        resp = fetch_provider_page(source_url, ROUNDSHOT_DOMAINS, headers, 6)
        if resp.status_code != 200:
            return f"Roundshot page fetch failed: {resp.status_code}", 502

        html = resp.text
        import re as _re
        # Find og:image content (e.g. content="/cams/2091")
        m = _re.search(r'property="og:image"\s+content="([^"]+)"', html)
        if not m:
            m = _re.search(r'content="([^"]+)"\s+property="og:image"', html)
        if not m:
            return "Roundshot: camera ID not found in page", 502

        cam_path = m.group(1).strip() # e.g. "/cams/2091"

        # Build final target URL relative to the source domain
        if cam_path.startswith(('http://', 'https://')):
            target_img_url = cam_path
        else:
            target_img_url = urljoin(source_url, '/' + cam_path.lstrip('/'))
        if not url_host_matches(target_img_url, *ROUNDSHOT_DOMAINS):
            return "Roundshot: image URL outside roundshot.com", 502

        return flask.redirect(target_img_url, code=302)
    except Exception as e:
        logger.error("Roundshot proxy error for %s: %s", redact_url_for_log(source_url), e)
        return "Roundshot unavailable", 502


# === Jeju Proxy Logic ===
# === Jeju relay: Jeju ITS blocks cloud IPs, so a home machine fetches for us ===
# The home relay is reached through a reverse SSH tunnel on 127.0.0.1. When
# JEJU_RELAY_URL is unset nothing changes. The relay resolves short ids (W191)
# with the site's live camera list, so the local id map is only a fallback.
JEJU_RELAY_URL = (os.environ.get('JEJU_RELAY_URL') or '').rstrip('/')
JEJU_SID_PATTERN = re.compile(r'^[0-9a-fA-F-]{36}$')
JEJU_SHORT_ID_PATTERN = re.compile(r'^[A-Za-z]\d{1,5}$')


def _jeju_relay_pass_through(path, params):
    try:
        upstream = requests.get(JEJU_RELAY_URL + path, params=params, timeout=(3, 20))
    except requests.RequestException as exc:
        logger.warning('Jeju relay unreachable: %s', type(exc).__name__)
        return 'Jeju relay unavailable', 502
    if upstream.status_code != 200:
        return f'Jeju relay error {upstream.status_code}', 502
    return flask.Response(
        upstream.content,
        status=200,
        content_type=upstream.headers.get('Content-Type', 'application/octet-stream'),
        headers={
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': upstream.headers.get('Cache-Control', 'no-store'),
        },
    )


@app.route('/jeju-relay/pl')
def jeju_relay_playlist():
    sid = request.args.get('sid', '')
    short = request.args.get('id', '')
    params = {}
    if JEJU_SID_PATTERN.match(sid):
        params['sid'] = sid
    if JEJU_SHORT_ID_PATTERN.match(short):
        params['id'] = short
    if not JEJU_RELAY_URL or not params:
        return 'Bad request', 400
    return _jeju_relay_pass_through('/pl', params)


@app.route('/jeju-relay/r')
def jeju_relay_resource():
    token = request.args.get('u', '')
    if not JEJU_RELAY_URL or not token:
        return 'Bad request', 400
    return _jeju_relay_pass_through('/r', {'u': token})


@app.route('/jeju-relay/list')
def jeju_relay_camera_list():
    if not JEJU_RELAY_URL:
        return 'Bad request', 400
    return _jeju_relay_pass_through('/list', {})


@app.route('/jeju')
@app.route('/jeju2')
def proxy_jeju():
    cctv_id = request.args.get('id')
    if not cctv_id:
        return "Missing ID", 400

    short_id = cctv_id.replace("JEJU_", "")
    mapped_id = JEJU_ID_MAP.get(short_id)
    target_id = mapped_id or short_id
    cache_keys = {short_id, target_id}
    if mapped_id:
        logger.info(f"Jeju: Mapped {short_id} -> {target_id}")

    if JEJU_RELAY_URL:
        relay_query = {}
        if JEJU_SHORT_ID_PATTERN.match(short_id):
            relay_query['id'] = short_id
        if JEJU_SID_PATTERN.match(target_id):
            relay_query['sid'] = target_id
        if relay_query:
            return flask.redirect('/jeju-relay/pl?' + urlencode(relay_query))

    cached_response = redirect_cached_jeju_stream(target_id)
    if not cached_response and mapped_id:
        cached_response = redirect_cached_jeju_stream(short_id)
    if cached_response:
        return cached_response

    headers = get_jeju_headers()

    try:
        if not jeju_session.cookies:
            try:
                verified_request(
                    'GET',
                    JEJU_MAP_PAGE_URL,
                    session=jeju_session,
                    headers=headers,
                    timeout=(2, 4),
                )
            except requests.RequestException:
                pass

        # Short IDs such as C75/W83 need a UUID lookup. Prefer the local map
        # because Jeju's feature-info endpoint frequently closes short-id calls.
        if len(short_id) < 20 and not mapped_id:
            info_url = "https://www.jejuits.go.kr/jido/getCurFeatureInfo.do"
            payload = {
                "DEVICE_KIND": "CCTV",
                "DEVICE_ID": short_id,
                "maplevel": "14",
            }
            logger.info(f"Jeju: Resolving UUID for {short_id}...")
            resp = verified_request('POST', info_url, session=jeju_session, data=payload, headers=headers, timeout=(2, 4))
            if resp.status_code == 200:
                data = resp.json()
                if 'stremid' in data:
                    target_id = data['stremid']
                    cache_keys.add(target_id)
                    logger.info(f"Jeju: Resolved {short_id} -> {target_id}")

            cached_response = redirect_cached_jeju_stream(target_id)
            if cached_response:
                return cached_response

        target_api = "https://www.jejuits.go.kr/jido/streamUrl.do"
        payload = {"DEVICE_ID": target_id}

        logger.info(f"Jeju: Fetching token for {target_id}...")
        resp = verified_request('POST', target_api, session=jeju_session, data=payload, headers=headers, timeout=(3, 12))
        if resp.status_code != 200:
            return f"Jeju API Error: {resp.status_code}", 502

        real_url = resp.text.strip().strip('"')
        if real_url.startswith("http"):
            with jeju_lock:
                for cache_key in cache_keys:
                    jeju_stream_cache[cache_key] = {
                        'url': real_url,
                        'created_at': time.time(),
                    }
            logger.info(f"Jeju {cctv_id} Success -> Redirecting direct: {real_url[:60]}...")
            return flask.redirect(real_url)

        logger.error(f"Invalid resp from Jeju API: {real_url}")
        return f"Invalid URL from Jeju API for {target_id}", 502

    except requests.RequestException as e:
        logger.error(f"Jeju Proxy Upstream Failed: {e}")
        return "Jeju upstream unavailable", 502
    except Exception as e:
        logger.error(f"Jeju Proxy Final Failed: {e}")
        return "Jeju proxy unavailable", 500

UTIC_STREAM_PATTERNS = [
    r'src="([^"]+\.m3u8[^"]*)"',
    r'source\s+src="([^"]+)"\s+type="application/x-mpegURL"',
    r'var\s+[lh]url\s*=\s*"([^"]+)"',
    # 지자체별 템플릿은 `var videoSrc = '...m3u8';` 형태로 주소를 넣는다(작은따옴표).
    r"var\s+videoSrc\s*=\s*['\"]([^'\"]+\.m3u8[^'\"]*)['\"]",
]
HTML_COMMENT_PATTERN = re.compile(r'<!--.*?-->', re.S)


def extract_utic_stream_url(html):
    """UTIC openDataCctvStream.jsp 응답에서 m3u8 주소를 찾는다. 없으면 None.

    주석 처리된 옛 주소('<!-- ... playlist.m3u8 -->')는 건너뛰기 위해 주석을 먼저 제거한다.
    """
    body = HTML_COMMENT_PATTERN.sub('', html or '')
    for pat in UTIC_STREAM_PATTERNS:
        match = re.search(pat, body)
        if match:
            return match.group(1)
    return extract_utic_concat_stream_url(body)


# 여수 템플릿: cctvch 값에 따라 두 서버 중 하나의 주소를 'cctvId'와 이어 붙여 만든다.
UTIC_CONCAT_PATTERN = re.compile(
    r"var\s+cctvch\s*=\s*Number\(\"(\d+)\"\)\s*;\s*"
    r"var\s+cctvId\s*=\s*\"([^\"]+)\"\s*;\s*"
    r"if\s*\(\s*cctvch\s*<=\s*(\d+)\s*\)\s*\{\s*"
    r"videoSrc\s*=\s*'([^']+)'\s*\+\s*cctvId\s*\+\s*'([^']+)'\s*;\s*\}\s*else\s*\{\s*"
    r"videoSrc\s*=\s*'([^']+)'\s*\+\s*cctvId\s*\+\s*'([^']+)'\s*;"
)


def extract_utic_concat_stream_url(body):
    """`videoSrc = '접두' + cctvId + '접미'` 를 cctvch 조건에 맞게 직접 조립한다. 못 맞추면 None."""
    match = UTIC_CONCAT_PATTERN.search(body or '')
    if not match:
        return None
    cctvch, cctv_id, limit, pre1, suf1, pre2, suf2 = match.groups()
    url = (pre1 + cctv_id + suf1) if int(cctvch) <= int(limit) else (pre2 + cctv_id + suf2)
    return url if '.m3u8' in url and re.fullmatch(r'https?://[^\s\'"<>]+', url) else None


# === UTIC/NTIC Proxy Logic ===
# Oracle(클라우드) IP 를 막지만 브라우저는 받아 주는 서버(CORS *)는 프록시를 거치지 않고
# 사용자 브라우저가 원본에서 직접 받도록 리다이렉트한다. 예: 순천시(its.sc.go.kr:4443).
UTIC_DIRECT_HOSTS = {
    host.strip().lower()
    for host in (os.environ.get('UTIC_DIRECT_HOSTS') or 'its.sc.go.kr').split(',')
    if host.strip()
}


def utic_playback_target(real_url):
    """UTIC 에서 뽑은 주소를 클라이언트가 따라갈 곳으로 바꾼다(직접 허용 호스트의 https 는 그대로)."""
    parsed = urlparse(real_url or '')
    if parsed.scheme == 'https' and (parsed.hostname or '').lower() in UTIC_DIRECT_HOSTS:
        return real_url
    return f"/proxy?url={quote(real_url)}"


@app.route('/utic')
def proxy_utic():
    """Resolves a fresh token for UTIC/NTIC (Highway) CCTV on request"""
    cctv_id = request.args.get('cctvid')
    if not cctv_id:
        return "Missing CCTVID", 400

    kind   = request.args.get('kind', '')
    cctvip = request.args.get('cctvip', '')

    # === Z3 kind: 국가교통정보센터(국도) ===
    # UTIC JSP does not support kind=Z3. Stream via its.go.kr + cctvsec.ktict.co.kr.
    if kind == 'Z3' and cctvip:
        try:
            app_url = get_z3_app_url(cctvip)
            if not app_url:
                logger.error(f"Z3: No appUrl found for cctvip={cctvip} ({cctv_id})")
                return f"Z3 stream not found for cctvip {cctvip}", 404

            # cctvsec.ktict.co.kr returns the signed m3u8 URL in the response body.
            hls_resp = fetch_z3_hls_url(app_url)

            # Expired/stale Z3 tokens can appear as 401/403/404/5xx or a non-URL body.
            # Force a direct its.go.kr refresh once before declaring the camera broken.
            first_body = hls_resp.text.strip() if hls_resp.status_code < 400 else ''
            if hls_resp.status_code >= 400 or not first_body.startswith('http'):
                retry_resp, refreshed = retry_z3_with_fresh_cache(cctvip, cctv_id, f"HTTP {hls_resp.status_code}", app_url)
                if retry_resp is not None:
                    hls_resp = retry_resp
                elif refreshed:
                    return f"Z3 stream not found after refresh for cctvip {cctvip}", 404

            if hls_resp.status_code >= 400:
                logger.error(f"Z3 !hls error {hls_resp.status_code} for {cctvip}")
                return f"Z3 HLS fetch failed: {hls_resp.status_code}", 502

            m3u8_url = hls_resp.text.strip()
            if not m3u8_url.startswith('http'):
                logger.error(f"Z3 unexpected body for {cctvip}: {m3u8_url[:80]}")
                return "Invalid Z3 stream URL", 502

            logger.info(f"Z3 {cctv_id} (cctvip={cctvip}) -> {m3u8_url[:70]}...")
            return flask.redirect(f"/proxy?url={quote(m3u8_url)}")

        except Exception as e:
            logger.error(f"Z3 Proxy Failed ({cctv_id}): {e}")
            return "Z3 proxy unavailable", 500

    # === General UTIC: scrape the JSP page for an m3u8 URL ===
    utic_key = get_utic_api_key()
    if not utic_key:
        return "UTIC API key not configured", 500

    params = {
        "key": utic_key,
        "cctvid": cctv_id,
        "cctvName": request.args.get('cctvName', ''),
        "kind": kind,
        "cctvip": cctvip,
        "cctvch": request.args.get('cctvch', ''),
        "id": request.args.get('id', ''),
        "cctvpasswd": request.args.get('cctvpasswd', ''),
        "cctvport": request.args.get('cctvport', '')
    }

    query_string = urlencode({k: v for k, v in params.items() if v})
    jsp_url = f"https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp?{query_string}"

    try:
        headers = {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Referer": "https://www.utic.go.kr/guide/cctvOpenData.do"
        }
        resp = verified_request('GET', jsp_url, headers=headers, timeout=10)
        if resp.status_code != 200:
            return f"UTIC JSP Error: {resp.status_code}", 502

        real_url = extract_utic_stream_url(resp.text)

        if not real_url:
            return f"Failed to extract stream for {cctv_id}", 404

        if not real_url.startswith("http"):
            if real_url.startswith("/"):
                real_url = f"https://www.utic.go.kr{real_url}"

        logger.info(f"Resolved UTIC {cctv_id} -> {real_url[:60]}...")
        return flask.redirect(utic_playback_target(real_url))

    except Exception as e:
        logger.error("UTIC Proxy Failed: %s", redact_text_for_log(e))
        return "UTIC proxy unavailable", 500


# === KB / Loomex (경기도·부산 CCTV via kbsapi.loomex.net) Proxy Logic ===
def extract_wowza_query_from_kbs_manifest(manifest_text):
    match = re.search(r'chunklist_([^\s/]+?)\.m3u8', manifest_text or '')
    if not match:
        return None

    raw_token = unquote(match.group(1))
    candidates = [raw_token, raw_token[1:], raw_token[2:]]
    for candidate in candidates:
        if not candidate:
            continue
        try:
            padded = candidate + ('=' * ((4 - len(candidate) % 4) % 4))
            decoded = base64.b64decode(padded).decode('utf-8')
        except Exception:
            continue
        if decoded.startswith('wowzatoken'):
            return decoded
    return None


def build_kbs_cache_url(cctvip, kbs_url, headers):
    """KBS scenic cameras return a kbsapi manifest whose child playlist can 500.
    Reuse its fresh Wowza token against the public kbscctv-cache lowStream path.
    """
    if 'kbsapi.loomex.net/v1/api/cctvRequest' not in kbs_url:
        return None

    resp = fetch_upstream(kbs_url, headers, attempts=2)
    if resp.status_code != 200:
        logger.warning("KB %s kbsapi manifest returned %s", cctvip, resp.status_code)
        return None

    wowza_query = extract_wowza_query_from_kbs_manifest(resp.text)
    if not wowza_query:
        logger.warning("KB %s could not extract Wowza token from kbsapi manifest", cctvip)
        return None

    return f"https://kbscctv-cache.loomex.net/lowStream/_definst_/{cctvip}_low.stream/playlist.m3u8?{wowza_query}"


@app.route('/kb')
def proxy_kb():
    """Fetches a fresh Loomex (kbsapi) stream URL for a given cctvip via utic.go.kr."""
    cctvip = request.args.get('cctvip')
    if not cctvip:
        return "Missing cctvip", 400
    if not SAFE_ID_PATTERN.fullmatch(cctvip):
        return "Invalid cctvip", 400

    utic_api_url = f"https://www.utic.go.kr/map/getGyeonggiCctvUrl.do?cctvIp={cctvip}"
    headers = {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        "Referer": "https://www.utic.go.kr/guide/cctvOpenData.do"
    }

    try:
        resp = verified_request('GET', utic_api_url, headers=headers, timeout=10)
        if resp.status_code != 200:
            return f"UTIC KB API error: {resp.status_code}", 502

        kbs_url = resp.text.strip()
        if not kbs_url or kbs_url == 'null':
            return f"No stream URL for cctvip {cctvip}", 404

        if kbs_url.startswith("//"):
            kbs_url = "https:" + kbs_url

        if not kbs_url.startswith("http"):
            return f"Unexpected URL format: {kbs_url[:50]}", 502

        logger.info(f"KB {cctvip} -> {kbs_url[:70]}...")
        cache_url = build_kbs_cache_url(cctvip, kbs_url, headers)
        if cache_url:
            logger.info(f"KB {cctvip} cache lowStream -> {cache_url[:80]}...")
            return flask.redirect(f"/proxy?url={quote(cache_url, safe='')}")

        return flask.redirect(f"/proxy?url={quote(kbs_url)}")

    except Exception as e:
        logger.error(f"KB Proxy Failed ({cctvip}): {e}")
        return "KB proxy unavailable", 500


# === GiTS (경기도 교통정보서비스) Proxy Logic ===
@app.route('/gits')
def proxy_gits():
    """Fetches a fresh GiTS stream URL on-demand for a given cctvip (GiTS cctvId)."""
    cctvip = request.args.get('cctvip') or request.args.get('id')
    if not cctvip:
        return "Missing cctvip", 400

    cctvip = str(cctvip).replace('GITS_', '').strip()
    route_id = request.args.get('routeId', '')
    svc_link_id = request.args.get('svcLinkId', '')

    query = urlencode({k: v for k, v in {
        'cctvId': cctvip,
        'routeId': route_id,
        'svcLinkId': svc_link_id,
    }.items() if v})
    popup_url = f"https://gits.gg.go.kr/web/popup/webCctvPopup.do?{query}"
    gits_headers = {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Referer": "https://gits.gg.go.kr/web/map/webMap.do?opt=3"
    }

    try:
        resp = requests.get(popup_url, headers=gits_headers, timeout=10)
        if resp.status_code != 200:
            return f"GiTS popup error: {resp.status_code}", 502

        html = resp.text

        # Extract the !hls token URL (preferred - returns signed m3u8).
        hls_patterns = [
            r'\$\.get\(["\']([^"\']+!hls)["\']',
            r'["\'](https?:\/\/gitsview\.gg\.go\.kr\/[^"\']+!hls)["\']',
            r'["\'](\/\/gitsview\.gg\.go\.kr\/[^"\']+!hls)["\']',
        ]
        for pattern in hls_patterns:
            match_hls = re.search(pattern, html)
            if not match_hls:
                continue
            hls_token_url = match_hls.group(1)
            if hls_token_url.startswith("//"):
                hls_token_url = "https:" + hls_token_url
            hls_resp = verified_request('GET', hls_token_url, headers=gits_headers, timeout=10)
            if hls_resp.status_code == 200:
                m3u8_url = hls_resp.text.strip()
                if m3u8_url.startswith("http"):
                    logger.info(f"GiTS {cctvip} -> {m3u8_url[:70]}...")
                    return flask.redirect(f"/proxy?url={quote(m3u8_url, safe='')}")

        # Fallback: videoUrl (direct stream, no token resolution needed)
        match_video = (re.search(r'var\s+videoUrl\s*=\s*["\'](http[^"\']+)["\']', html)
                       or re.search(r'<video[^>]+src=["\'](https?://gitsview\.gg\.go\.kr/[^"\']+)["\']', html))
        if match_video:
            video_url = match_video.group(1).replace("http://", "https://")
            logger.info(f"GiTS {cctvip} (videoUrl fallback) -> {video_url[:70]}...")
            return flask.redirect(f"/proxy?url={quote(video_url, safe='')}")

        return f"GiTS: stream not found for cctvip {cctvip}", 404

    except Exception as e:
        logger.error(f"GiTS Proxy Failed ({cctvip}): {e}")
        return "GiTS proxy unavailable", 500


if __name__ == '__main__':
    # Ensure HLS dir exists
    shutil.rmtree(HLS_DIR, ignore_errors=True)
    os.makedirs(HLS_DIR, exist_ok=True)
    app.run(host='0.0.0.0', port=8080)
