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


if __name__ == "__main__":
    unittest.main()
