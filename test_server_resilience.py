import io
import json
import os
import tempfile
import threading
import unittest
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import requests


os.environ.setdefault('CCTV_DISABLE_STARTUP_JOBS', '1')

try:
    import server.app as server_app
except ImportError:  # Keep the data-only test suite usable without server extras.
    server_app = None


@unittest.skipUnless(server_app is not None, 'server runtime dependencies are not installed')
class ServerResilienceTests(unittest.TestCase):
    def setUp(self):
        server_app.rate_limit_buckets.clear()

    def test_stream_rejects_private_network_target(self):
        response = server_app.app.test_client().get(
            '/stream?url=http://127.0.0.1:8080/live'
        )
        self.assertEqual(response.status_code, 400)

    def test_proxy_rejects_oversized_response(self):
        class Response:
            headers = {'Content-Length': str(server_app.MAX_PROXY_RESPONSE_BYTES + 1)}

            def iter_content(self, chunk_size=None):
                self.fail('oversized response should be rejected before reading')

        with self.assertRaises(ValueError):
            server_app.read_upstream_body(Response())

    def test_proxy_does_not_return_internal_exception(self):
        with patch.object(server_app, 'fetch_upstream', side_effect=RuntimeError('private detail')):
            response = server_app.app.test_client().get('/proxy?url=https://example.com/live')
        self.assertEqual(response.status_code, 502)
        self.assertNotIn(b'private detail', response.data)

    def test_rate_limit_returns_retry_after(self):
        original_limit = server_app.RATE_LIMIT_PROXY_MAX_REQUESTS
        server_app.RATE_LIMIT_PROXY_MAX_REQUESTS = 1
        try:
            client = server_app.app.test_client()
            self.assertEqual(client.get('/proxy').status_code, 400)
            response = client.get('/proxy')
            self.assertEqual(response.status_code, 429)
            self.assertIn('Retry-After', response.headers)
        finally:
            server_app.RATE_LIMIT_PROXY_MAX_REQUESTS = original_limit

    def test_proxy_playback_has_more_headroom_than_resolvers(self):
        original = (server_app.RATE_LIMIT_MAX_REQUESTS, server_app.RATE_LIMIT_PROXY_MAX_REQUESTS)
        server_app.RATE_LIMIT_MAX_REQUESTS, server_app.RATE_LIMIT_PROXY_MAX_REQUESTS = 2, 5
        self.addCleanup(lambda: setattr(server_app, 'RATE_LIMIT_MAX_REQUESTS', original[0]))
        self.addCleanup(lambda: setattr(server_app, 'RATE_LIMIT_PROXY_MAX_REQUESTS', original[1]))
        client = server_app.app.test_client()
        self.assertEqual([client.get('/kb').status_code for _ in range(3)], [400, 400, 429])
        self.assertEqual([client.get('/proxy').status_code for _ in range(5)], [400] * 5)

    def test_corrupt_status_serves_last_good_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'canary.json'
            path.write_text(json.dumps({'service_status': 'OK'}), encoding='utf-8')
            original_path = server_app.CANARY_STATUS_FILE
            server_app.CANARY_STATUS_FILE = str(path)
            try:
                client = server_app.app.test_client()
                self.assertEqual(client.get('/canary-status').status_code, 200)
                path.write_text('{broken', encoding='utf-8')
                response = client.get('/canary-status')
                self.assertEqual(response.status_code, 200)
                self.assertTrue(response.get_json()['_stale'])
            finally:
                server_app.CANARY_STATUS_FILE = original_path

    def test_log_url_redacts_query_secrets(self):
        redacted = server_app.redact_url_for_log(
            'https://example.com/live?key=secret&token=hidden&camera=7'
        )
        self.assertNotIn('secret', redacted)
        self.assertNotIn('hidden', redacted)
        self.assertIn('camera=7', redacted)

    def test_static_route_serves_only_public_assets(self):
        client = server_app.app.test_client()
        for path in ('/.git/config', '/.env.example', '/server/app.py', '/scripts/sentinel.py',
                     '/deploy_to_oracle.sh', '/CLAUDE.md', '/oracle_key'):
            response = client.get(path)
            self.assertEqual(response.status_code, 404, path)
            response.close()
        for path in ('/index.html', '/js/app.js', '/css/style.css', '/data/status.json', '/site.webmanifest'):
            response = client.get(path)
            self.assertEqual(response.status_code, 200, path)
            response.close()

    def test_utic_key_referer_is_only_sent_to_utic_hosts(self):
        seen = []

        def capture(url, headers, **_kwargs):
            seen.append(headers)
            raise RuntimeError('stop')

        client = server_app.app.test_client()
        with patch.dict(os.environ, {'UTIC_API_KEY': 'SECRETKEY'}), \
                patch.object(server_app, 'is_safe_proxy_target', return_value=True), \
                patch.object(server_app, 'fetch_upstream', side_effect=capture):
            client.get('/proxy?url=https://attacker.example/steal?x=utic.go.kr')
            client.get('/proxy?url=https://www.utic.go.kr/live.m3u8')

        self.assertNotIn('SECRETKEY', json.dumps(seen[0]))
        self.assertIn('key=SECRETKEY', seen[1]['Referer'])

    def test_playlist_children_stay_on_the_resolving_host(self):
        upstream = requests.Response()
        upstream.status_code = 200
        upstream.headers['Content-Type'] = 'application/vnd.apple.mpegurl'
        upstream.raw = io.BytesIO(b'#EXTM3U\nchunks.m3u8?nimblesessionid=1&a=b\n')
        upstream.raw.headers = {}
        with patch.object(server_app, 'is_safe_proxy_target', return_value=True), \
                patch.object(server_app, 'fetch_upstream', return_value=upstream):
            body = server_app.app.test_client().get('/proxy?url=https://cam.example/live/playlist.m3u8').get_data(as_text=True)

        self.assertEqual(
            body.splitlines()[1],
            '/proxy?url=https%3A%2F%2Fcam.example%2Flive%2Fchunks.m3u8%3Fnimblesessionid%3D1%26a%3Db',
        )

    def _cutting_origin(self, cuts):
        """Real local HTTP origin that drops the first `cuts` responses mid-body."""
        payload = b'G' * 200_000
        hits = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path)
                self.send_response(200)
                self.send_header('Content-Type', 'video/mp2t')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload[:1000] if len(hits) <= cuts else payload)

            def log_message(self, *args):
                pass

        origin = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=origin.serve_forever, daemon=True).start()
        self.addCleanup(origin.server_close)
        self.addCleanup(origin.shutdown)
        return f'http://127.0.0.1:{origin.server_port}/seg.ts', payload, hits

    def test_proxy_retries_segment_cut_off_mid_body(self):
        url, payload, hits = self._cutting_origin(cuts=2)
        with patch.object(server_app, 'is_safe_proxy_target', return_value=True):
            response = server_app.app.test_client().get('/proxy', query_string={'url': url})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data, payload)
        self.assertEqual(len(hits), 3)

    def test_proxy_gives_up_after_bounded_body_retries(self):
        url, _payload, hits = self._cutting_origin(cuts=99)
        with patch.object(server_app, 'is_safe_proxy_target', return_value=True):
            response = server_app.app.test_client().get('/proxy', query_string={'url': url})
        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.headers['X-Proxy-Error'], 'ChunkedEncodingError')
        self.assertEqual(len(hits), server_app.PROXY_BODY_ATTEMPTS)

    def test_oracle_patches_reproduce_repository_proxy(self):
        from ops import patch_gits_mp4_and_404 as second, patch_proxy_body_retry as first
        current = Path(server_app.__file__).read_text(encoding='utf-8')
        middle = current
        for _name, old, new, _count in reversed(second.EDITS):
            self.assertIn(new, middle)
            middle = middle.replace(new, old)
        self.assertIn(first.HELPER, middle)
        before = (middle.replace(first.HELPER, '')
                  .replace(first.NEW, first.OLD)
                  .replace(first.NEW_ERROR, first.OLD_ERROR))
        self.assertEqual(second.patch(first.patch(before)), (current, None))
        self.assertIsNone(second.patch(before)[0])

    def _upstream(self, status, body=b'', content_type='application/vnd.apple.mpegurl'):
        upstream = requests.Response()
        upstream.status_code = status
        upstream.headers['Content-Type'] = content_type
        upstream.raw = io.BytesIO(body)
        upstream.raw.headers = {'Content-Type': content_type}
        return upstream

    def _proxy(self, url, upstreams, headers=None):
        with patch.object(server_app, 'is_safe_proxy_target', return_value=True), \
                patch.object(server_app.time, 'sleep'), \
                patch.object(server_app, 'fetch_upstream', side_effect=upstreams) as fetch:
            response = server_app.app.test_client().get('/proxy', query_string={'url': url}, headers=headers)
        return response, fetch.call_count

    def test_proxy_waits_out_restarting_cctvsec_playlist(self):
        url = 'https://cctvsec.ktict.co.kr:8082/mgmt025/a/playlist.m3u8?wmsAuthSign=x'
        response, calls = self._proxy(url, [self._upstream(404), self._upstream(200, b'#EXTM3U\n')])
        self.assertEqual((response.status_code, calls), (200, 2))

        response, calls = self._proxy(url, [self._upstream(404) for _ in range(3)])
        self.assertEqual((response.status_code, calls), (404, 3))

    def test_proxy_does_not_retry_other_404s(self):
        for url in ('https://cctvsec.ktict.co.kr:8082/a/seg.ts', 'https://cam.example/playlist.m3u8'):
            response, calls = self._proxy(url, [self._upstream(404)])
            self.assertEqual((response.status_code, calls), (404, 1))

    def test_proxy_serves_mp4_ranges(self):
        url = 'https://gitsview.gg.go.kr/6603/token'
        clip = bytes(range(100))
        response, _ = self._proxy(url, [self._upstream(200, clip, 'video/mp4')], {'Range': 'bytes=10-19'})
        self.assertEqual(response.status_code, 206)
        self.assertEqual(response.data, clip[10:20])
        self.assertEqual(response.headers['Content-Range'], 'bytes 10-19/100')

        response, _ = self._proxy(url, [self._upstream(200, clip, 'video/mp4')])
        self.assertEqual((response.status_code, response.data), (200, clip))

    def test_gits_resolves_mp4_only_popup(self):
        popup = requests.Response()
        popup.status_code = 200
        popup.encoding = 'utf-8'
        popup._content = b'<video src="https://gitsview.gg.go.kr/6603/tok+en/x" autoplay controls></video>'
        with patch.object(server_app.requests, 'get', return_value=popup):
            response = server_app.app.test_client().get('/gits?id=6603')
        self.assertEqual(response.status_code, 302)
        self.assertEqual(response.headers['Location'],
                         '/proxy?url=https%3A%2F%2Fgitsview.gg.go.kr%2F6603%2Ftok%2Ben%2Fx')

        popup._content = b'<h3></h3>'
        with patch.object(server_app.requests, 'get', return_value=popup):
            self.assertEqual(server_app.app.test_client().get('/gits?id=95574').status_code, 404)

    def test_redirect_hop_drops_utic_key_outside_utic(self):
        headers = {'Referer': f'{server_app.UTIC_GUIDE_REFERER}?key=SECRETKEY', 'User-Agent': 'x'}
        foreign = server_app.headers_for_redirect_hop(headers, 'https://cdn.example/live.m3u8')
        self.assertEqual(foreign['Referer'], server_app.UTIC_GUIDE_REFERER)
        self.assertIs(server_app.headers_for_redirect_hop(headers, 'https://www.utic.go.kr/a'), headers)

    def test_log_text_redacts_keys_in_exception_messages(self):
        text = server_app.redact_text_for_log(
            "Max retries exceeded with url: /jsp/map/x.jsp?key=SECRETKEY&cctvid=L1"
        )
        self.assertNotIn('SECRETKEY', text)
        self.assertIn('cctvid=L1', text)

    def test_dynamic_providers_reject_foreign_or_private_urls(self):
        client = server_app.app.test_client()
        with patch.object(server_app.requests, 'get', side_effect=AssertionError('must not fetch')):
            for path in (
                '/skyline?url=http://169.254.169.254/latest/meta-data/',
                '/whatsupcam?url=http://127.0.0.1:8080/health',
                '/whatsupcam?slug=../../admin',
                '/roundshot?url=https://attacker.example/page',
                '/kb?cctvip=1%26cctvIp%3D2',
                '/daejeon?id=CCTV08/../../x',
            ):
                self.assertEqual(client.get(path).status_code, 400, path)

    def test_provider_fetch_does_not_follow_redirects_off_domain(self):
        class Redirect:
            is_redirect = True
            headers = {'Location': 'http://169.254.169.254/latest/meta-data/'}

            def close(self):
                pass

        with patch.object(server_app, '_resolve_host_ips', return_value=('93.184.216.34',)), \
                patch.object(server_app.requests, 'get', return_value=Redirect()) as get:
            with self.assertRaises(ValueError):
                server_app.fetch_provider_page(
                    'https://www.skylinewebcams.com/en/webcam.html', server_app.SKYLINE_DOMAINS, {}, 5
                )
        self.assertEqual(get.call_count, 1)

    def test_roundshot_only_redirects_to_roundshot_images(self):
        class Page:
            status_code = 200
            is_redirect = False

            def __init__(self, image):
                self.text = f'<meta property="og:image" content="{image}">'

        client = server_app.app.test_client()
        source = '/roundshot?url=https://zermatt.roundshot.com/blauherd'
        with patch.object(server_app, '_resolve_host_ips', return_value=('93.184.216.34',)):
            with patch.object(server_app.requests, 'get', return_value=Page('/cams/2091')):
                response = client.get(source)
            self.assertEqual(response.status_code, 302)
            self.assertEqual(response.headers['Location'], 'https://zermatt.roundshot.com/cams/2091')
            with patch.object(server_app.requests, 'get', return_value=Page('https://attacker.example/x.jpg')):
                self.assertEqual(client.get(source).status_code, 502)

    def _stale_z3_state(self):
        saved = {key: value for key, value in server_app._z3_cache.items() if key != 'lock'}
        self.addCleanup(server_app._z3_cache.update, saved)
        server_app.set_z3_cache_data(
            {'E1': 'https://cctvsec.ktict.co.kr/E1/old'}, 'github-stale',
            server_app.parse_z3_fetched('2026-09-07T12:01:51Z'),
        )
        server_app._z3_cache['fetched'] = server_app.utc_now() - timedelta(hours=1)
        server_app._z3_cache['last_attempt'] = None
        server_app._z3_cache['last_forced_attempt'] = None

    def test_failed_z3_refresh_is_not_retried_by_every_request(self):
        self._stale_z3_state()
        with patch.object(server_app, 'load_z3_cache_payload', return_value=(None, None)), \
                patch.object(server_app.requests, 'get', side_effect=requests.ConnectionError('github down')), \
                patch.object(server_app, '_refresh_z3_from_its', return_value=False) as its_refresh:
            for _ in range(5):
                self.assertEqual(server_app.get_z3_app_url('E1'), 'https://cctvsec.ktict.co.kr/E1/old')
        self.assertEqual(its_refresh.call_count, 1)

    def test_z3_lookup_does_not_wait_for_in_flight_refresh(self):
        self._stale_z3_state()
        lock = server_app._z3_cache['lock']
        lock.acquire()  # another request is mid-refresh
        try:
            with patch.object(server_app, '_refresh_z3_cache', side_effect=AssertionError('must not refresh')):
                self.assertEqual(server_app.get_z3_app_url('E1'), 'https://cctvsec.ktict.co.kr/E1/old')
        finally:
            lock.release()

    def test_expired_z3_tokens_force_one_its_refresh_per_window(self):
        self._stale_z3_state()
        with patch.object(server_app, '_refresh_z3_from_its', return_value=False) as its_refresh:
            for _ in range(4):
                response, refreshed = server_app.retry_z3_with_fresh_cache(
                    'E1', 'NTIC_1', 'HTTP 403', 'https://cctvsec.ktict.co.kr/E1/old'
                )
                self.assertIsNone(response)
                self.assertFalse(refreshed)
        self.assertEqual(its_refresh.call_count, 1)

    def test_newer_stale_local_z3_cache_replaces_older_memory(self):
        self._stale_z3_state()
        newer = server_app.parse_z3_fetched('2026-09-20T00:00:00Z')
        with patch.object(server_app, 'load_z3_cache_payload',
                          return_value=({'E1': 'https://cctvsec.ktict.co.kr/E1/newer'}, newer)), \
                patch.object(server_app.requests, 'get', side_effect=requests.ConnectionError('github down')), \
                patch.object(server_app, '_refresh_z3_from_its', return_value=False):
            self.assertEqual(server_app.get_z3_app_url('E1'), 'https://cctvsec.ktict.co.kr/E1/newer')

    def test_rate_limit_separates_clients_behind_local_proxy(self):
        original_limit = server_app.RATE_LIMIT_PROXY_MAX_REQUESTS
        server_app.RATE_LIMIT_PROXY_MAX_REQUESTS = 1
        self.addCleanup(setattr, server_app, 'RATE_LIMIT_PROXY_MAX_REQUESTS', original_limit)
        client = server_app.app.test_client()
        via_caddy = lambda ip: {'X-Forwarded-For': ip}  # noqa: E731 - test client peer is 127.0.0.1
        self.assertEqual(client.get('/proxy', headers=via_caddy('198.51.100.1')).status_code, 400)
        self.assertEqual(client.get('/proxy', headers=via_caddy('198.51.100.2')).status_code, 400)
        self.assertEqual(client.get('/proxy', headers=via_caddy('198.51.100.1')).status_code, 429)

    def test_rate_limit_ignores_forwarded_header_from_direct_clients(self):
        original_limit = server_app.RATE_LIMIT_PROXY_MAX_REQUESTS
        server_app.RATE_LIMIT_PROXY_MAX_REQUESTS = 1
        self.addCleanup(setattr, server_app, 'RATE_LIMIT_PROXY_MAX_REQUESTS', original_limit)
        client = server_app.app.test_client()
        direct = {'REMOTE_ADDR': '203.0.113.9'}
        self.assertEqual(client.get('/proxy', headers={'X-Forwarded-For': '1.1.1.1'}, environ_base=direct).status_code, 400)
        self.assertEqual(client.get('/proxy', headers={'X-Forwarded-For': '2.2.2.2'}, environ_base=direct).status_code, 429)

    def _fake_tls_get(self, broken_hosts, calls):
        def fake_get(url, verify=True, **_kwargs):
            calls.append((url.split('/')[2], verify))
            if verify and url.split('/')[2] in broken_hosts:
                raise requests.exceptions.SSLError('certificate verify failed')
            return 'ok'
        return fake_get

    def test_tls_is_verified_by_default(self):
        self.addCleanup(server_app._tls_fallback_hosts.clear)
        calls = []
        with patch.object(server_app.requests, 'get', side_effect=self._fake_tls_get(set(), calls)):
            self.assertEqual(server_app.verified_request('GET', 'https://good.example/a'), 'ok')
        self.assertEqual(calls, [('good.example', True)])

    def test_broken_tls_host_falls_back_once_and_is_remembered(self):
        self.addCleanup(server_app._tls_fallback_hosts.clear)
        calls = []
        with patch.object(server_app.requests, 'get', side_effect=self._fake_tls_get({'broken.example'}, calls)):
            server_app.verified_request('GET', 'https://broken.example/a')
            server_app.verified_request('GET', 'https://broken.example/b')
            server_app.verified_request('GET', 'https://good.example/c')
        self.assertEqual(calls, [
            ('broken.example', True), ('broken.example', False),
            ('broken.example', False),
            ('good.example', True),
        ])

    def test_strict_tls_host_never_falls_back(self):
        self.addCleanup(server_app._tls_fallback_hosts.clear)
        calls = []
        with patch.object(server_app, 'TLS_STRICT_HOSTS', ('utic.go.kr',)), \
                patch.object(server_app.requests, 'get', side_effect=self._fake_tls_get({'www.utic.go.kr'}, calls)):
            with self.assertRaises(requests.exceptions.SSLError):
                server_app.verified_request('GET', 'https://www.utic.go.kr/jsp?key=SECRET')
        self.assertEqual(calls, [('www.utic.go.kr', True)])
        self.assertNotIn('www.utic.go.kr', server_app._tls_fallback_hosts)

    def test_tls_fallback_works_through_a_session(self):
        self.addCleanup(server_app._tls_fallback_hosts.clear)
        calls = []

        class Session:
            post = staticmethod(self._fake_tls_get({'www.jejuits.go.kr'}, calls))

        self.assertEqual(server_app.verified_request('POST', 'https://www.jejuits.go.kr/x', session=Session()), 'ok')
        self.assertEqual(calls, [('www.jejuits.go.kr', True), ('www.jejuits.go.kr', False)])

    def test_upstream_calls_do_not_disable_tls_verification_directly(self):
        source = Path(server_app.__file__).read_text(encoding='utf-8')
        start = source.index('def verified_request(')
        end = source.index('\ndef ', start + 1)
        outside = [
            line for line in (source[:start] + source[end:]).splitlines()
            if not line.strip().startswith('#')
        ]
        offenders = [line.strip() for line in outside if 'verify=False' in line or '.verify = False' in line]
        self.assertEqual(offenders, [])

    def test_kill_stream_removes_terminated_process_and_files(self):
        class TerminatedProcess:
            def poll(self):
                return 1

            def send_signal(self, _signal):
                return None

            def wait(self, timeout=None):
                return 1

        stream_id = 'c' * 32
        with tempfile.TemporaryDirectory() as directory:
            original_hls_dir = server_app.HLS_DIR
            server_app.HLS_DIR = directory
            stream_dir = Path(directory) / stream_id
            stream_dir.mkdir()
            server_app.streams[stream_id] = {
                'process': TerminatedProcess(),
                'last_access': 0,
                'url': 'https://example.com/live',
            }
            try:
                server_app.kill_stream(stream_id)
                self.assertNotIn(stream_id, server_app.streams)
                self.assertFalse(stream_dir.exists())
            finally:
                server_app.HLS_DIR = original_hls_dir


if __name__ == '__main__':
    unittest.main()
