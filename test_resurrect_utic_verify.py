import io
import unittest
import urllib.error
from unittest import mock

from scripts import resurrect_utic as ru


class Headers(dict):
    def get(self, key, default=None):
        return super().get(key, default)


def redirect(location):
    return urllib.error.HTTPError("http://x", 302, "Found", Headers({"Location": location}), io.BytesIO(b""))


class FakeOpener:
    def __init__(self, outcome):
        self.outcome = outcome

    def open(self, req, timeout=None):
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome


class OkResp:
    def __init__(self, body):
        self._b = body

    def read(self, n=-1):
        return self._b


class VerifyResolverTests(unittest.TestCase):
    def test_direct_host_redirect_counts_as_ok(self):
        op = FakeOpener(redirect("https://its.sc.go.kr:4443/live/mp4:cctv2126.stream/playlist.m3u8"))
        self.assertTrue(ru.verify_resolver("https://o/utic", "a=1", op))

    def test_proxy_redirect_requires_real_playlist(self):
        op = FakeOpener(redirect("/proxy?url=https%3A%2F%2Fh%2Fx.m3u8"))
        with mock.patch.object(ru.urllib.request, "urlopen", return_value=OkResp(b"#EXTM3U\n")) as m:
            self.assertTrue(ru.verify_resolver("https://o/utic", "a=1", op))
            self.assertTrue(m.call_args[0][0].full_url.startswith("https://o/proxy?url="))
        with mock.patch.object(ru.urllib.request, "urlopen", return_value=OkResp(b"<html>")):
            self.assertFalse(ru.verify_resolver("https://o/utic", "a=1", op))

    def test_404_is_not_ok(self):
        err = urllib.error.HTTPError("http://x", 404, "nf", Headers(), io.BytesIO(b""))
        self.assertFalse(ru.verify_resolver("https://o/utic", "a=1", FakeOpener(err)))

    def test_unlisted_absolute_redirect_is_fetched_not_trusted(self):
        op = FakeOpener(redirect("https://evil.example/x.m3u8"))
        with mock.patch.object(ru.urllib.request, "urlopen", side_effect=OSError):
            self.assertFalse(ru.verify_resolver("https://o/utic", "a=1", op))

    def test_oracle_checked_before_worker(self):
        calls = []

        def fake(base, qs, opener=None):
            calls.append(base)
            return base == ru.WORKER

        with mock.patch.object(ru, "verify_resolver", side_effect=fake):
            self.assertTrue(ru.verify_worker("https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp?cctvid=E1&kind=y"))
        self.assertEqual(calls, [ru.ORACLE, ru.WORKER])


class ProxyWrappedStreamTests(unittest.TestCase):
    """프록시로 감싼 직접 HLS(/proxy?url=...m3u8) — 오래 404 로 굳지 않고 주기적으로 재확인한다."""

    PROXY_URL = "https://158.179.194.163.sslip.io/proxy?url=https%3A%2F%2Fcctvlo.hrfco.go.kr%2Flive%2Fcctv116032%2Fhls.m3u8"
    UTIC_URL = "https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp?cctvid=E1&kind=BB"

    def test_proxy_wrapped_m3u8_is_detected(self):
        self.assertTrue(ru.is_proxy_wrapped_stream_url(self.PROXY_URL))
        self.assertFalse(ru.is_proxy_wrapped_stream_url(self.UTIC_URL))
        self.assertFalse(ru.is_proxy_wrapped_stream_url("https://x/proxy?url=https%3A%2F%2Fexample.com%2Fpage"))

    def test_verify_url_uses_direct_stream_probe(self):
        with mock.patch.object(ru, "verify_direct_stream", return_value=True) as direct, \
             mock.patch.object(ru, "verify_resolver") as resolver, \
             mock.patch.object(ru, "verify_worker") as worker:
            self.assertTrue(ru.verify_url(self.PROXY_URL))
        direct.assert_called_once_with(self.PROXY_URL)
        resolver.assert_not_called()
        worker.assert_not_called()

    def test_proxy_cam_resurrects_only_when_current_url_plays(self):
        cam = {"id": "E600001", "url": self.PROXY_URL}
        with mock.patch.object(ru, "verify_url", return_value=True), \
             mock.patch.object(ru, "fetch_api_info", side_effect=AssertionError("must not call")):
            self.assertEqual(ru.try_resurrect(cam), ("E600001", "alive", self.PROXY_URL))
        with mock.patch.object(ru, "verify_url", return_value=False), \
             mock.patch.object(ru, "fetch_api_info", side_effect=AssertionError("must not call")):
            self.assertEqual(ru.try_resurrect(cam), ("E600001", "worker_still_404", None))

    def test_audit_probes_proxy_wrapped_stream_directly(self):
        from scripts import audit_utic_broken as au
        self.assertTrue(au.is_direct_stream_url(self.PROXY_URL))
        self.assertFalse(au.is_direct_stream_url(self.UTIC_URL))
        cam = {"id": "E600001", "url": self.PROXY_URL}
        with mock.patch.object(au, "probe_direct_stream", return_value="ok") as direct, \
             mock.patch.object(au, "probe_resolver") as resolver:
            self.assertEqual(au.check_one(cam), ("E600001", "ok"))
        direct.assert_called_once_with(self.PROXY_URL)
        resolver.assert_not_called()
        with mock.patch.object(au, "probe_direct_stream", return_value="404"):
            self.assertEqual(au.check_one(cam), ("E600001", "404"))


if __name__ == "__main__":
    unittest.main()


class JejuRoutingTests(unittest.TestCase):
    URL = "https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp?cctvid=L380004&kind=K&cctvip=7208&id=C92&cctvpasswd=1.2.3.4"

    def test_kind_k_short_id_uses_jeju_path(self):
        self.assertEqual(ru.jeju_stream_id(self.URL), "C92")
        with mock.patch.object(ru, "verify_resolver", return_value=True) as m:
            self.assertTrue(ru.verify_url(self.URL))
        self.assertTrue(m.call_args[0][0].endswith("/jeju"))
        self.assertEqual(m.call_args[0][1], "id=C92")

    def test_other_kinds_are_not_rerouted(self):
        self.assertIsNone(ru.jeju_stream_id(self.URL.replace("kind=K", "kind=Z3")))
        self.assertIsNone(ru.jeju_stream_id(self.URL.replace("id=C92", "id=72943%2FVg")))

    def test_audit_target_matches_app_path(self):
        from scripts import audit_utic_broken as au
        self.assertTrue(au.resolver_target(au.WORKER, self.URL).endswith("/jeju?id=C92"))
        self.assertIn("/utic?", au.resolver_target(au.WORKER, self.URL.replace("kind=K", "kind=Z3")))


class JejuResurrectTests(unittest.TestCase):
    URL = "https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp?cctvid=L380010&kind=K&cctvip=7&id=C10&cctvpasswd=1.2.3.4"

    def test_jeju_skips_utic_info_api(self):
        cam = {"id": "L380010", "url": self.URL}
        with mock.patch.object(ru, "fetch_api_info", side_effect=AssertionError("must not call")), \
             mock.patch.object(ru, "verify_url", return_value=True):
            self.assertEqual(ru.try_resurrect(cam), ("L380010", "alive", self.URL))

    def test_jeju_unverified_stays_hidden(self):
        cam = {"id": "L380010", "url": self.URL}
        with mock.patch.object(ru, "verify_url", return_value=False):
            self.assertEqual(ru.try_resurrect(cam)[1], "worker_still_404")
