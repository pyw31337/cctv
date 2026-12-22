import io
import unittest
from unittest import mock

from scripts import sentinel


class FakeRaw(io.BytesIO):
    def read(self, size=-1, decode_content=True):
        return super().read(size)


class FakeResp:
    def __init__(self, status=200, headers=None, body=b""):
        self.status_code = status
        self.headers = headers or {}
        self.raw = FakeRaw(body)


def cctv():
    return {"id": "L380004", "source": "UTIC",
            "url": "https://www.utic.go.kr/jsp/map/openDataCctvStream.jsp?cctvid=L380004&kind=K&id=C92&cctvip=7208"}


class JejuRelayProbeTests(unittest.TestCase):
    def run_probe(self, first, second=None):
        calls = []

        def fake_get(url, **kwargs):
            calls.append(url)
            return first if len(calls) == 1 else second

        item = cctv()
        with mock.patch.object(sentinel.requests, "get", side_effect=fake_get):
            ok = sentinel.check_jeju_stream(item)
        return ok, item, calls

    def test_relay_redirect_followed_and_playlist_required(self):
        first = FakeResp(302, {"Location": "/jeju-relay/pl?sid=abc"})
        second = FakeResp(200, {"Content-Type": "application/vnd.apple.mpegurl"}, b"#EXTM3U\n")
        ok, item, calls = self.run_probe(first, second)
        self.assertTrue(ok)
        self.assertTrue(calls[1].endswith("/jeju-relay/pl?sid=abc"))
        self.assertTrue(calls[1].startswith("http"))

    def test_stopped_relay_is_a_failure(self):
        first = FakeResp(302, {"Location": "/jeju-relay/pl?sid=abc"})
        second = FakeResp(502, {}, b"Jeju relay unavailable")
        ok, item, _ = self.run_probe(first, second)
        self.assertFalse(ok)

    def test_absolute_redirect_still_ok(self):
        first = FakeResp(302, {"Location": "https://media5.jejuits.go.kr:7001/x.m3u8?t=1"})
        ok, item, calls = self.run_probe(first)
        self.assertTrue(ok)
        self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
