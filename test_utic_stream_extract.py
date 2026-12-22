"""UTIC openDataCctvStream.jsp 응답에서 스트림 주소를 뽑는 로직 테스트 (Flask 없이 소스에서 함수만 로드)."""
import re
import unittest
from pathlib import Path

_src = (Path(__file__).parent / 'server' / 'app.py').read_text(encoding='utf-8')
_a = _src.index('UTIC_STREAM_PATTERNS = [')
_b = _src.index('# === UTIC/NTIC Proxy Logic ===')
_ns = {'re': re}
exec(_src[_a:_b], _ns)
_c = _src.index('UTIC_DIRECT_HOSTS = {')
_d = _src.index("@app.route('/utic')")
import os
from urllib.parse import quote, urlparse
_ns2 = {'os': os, 'quote': quote, 'urlparse': urlparse}
exec(_src[_c:_d], _ns2)
target = _ns2['utic_playback_target']
extract = _ns['extract_utic_stream_url']


class ExtractUticStreamUrl(unittest.TestCase):
    def test_var_videosrc_single_quote(self):
        html = "<script>var videoSrc = 'https://its.yongin.go.kr/live/video120.stream/playlist.m3u8';</script>"
        self.assertEqual(extract(html), 'https://its.yongin.go.kr/live/video120.stream/playlist.m3u8')

    def test_var_videosrc_double_quote(self):
        html = 'var videoSrc="http://218.148.169.193:1935/live/33.stream/playlist.m3u8";'
        self.assertEqual(extract(html), 'http://218.148.169.193:1935/live/33.stream/playlist.m3u8')

    def test_legacy_src_attribute_still_works(self):
        html = '<source src="https://strm4.spatic.go.kr/live/1001.stream/playlist.m3u8" type="application/x-mpegURL">'
        self.assertEqual(extract(html), 'https://strm4.spatic.go.kr/live/1001.stream/playlist.m3u8')

    def test_commented_out_url_is_ignored(self):
        html = "<!-- var videoSrc = 'http://old.example/dead.m3u8'; -->\n<p>none</p>"
        self.assertIsNone(extract(html))

    def test_commented_url_does_not_shadow_live_one(self):
        html = "<!-- var videoSrc = 'http://old.example/dead.m3u8'; -->\nvar videoSrc = 'https://new.example/live.m3u8';"
        self.assertEqual(extract(html), 'https://new.example/live.m3u8')

    def test_yeosu_concat_low_channel(self):
        html = """var cctvch = Number("62");
        var cctvId = "camera66";
        if (cctvch <= 98) {
          videoSrc = 'https://itsstream.yeosu.go.kr:443/live/' + cctvId + '.stream/playlist.m3u8';
        } else {
          videoSrc = 'https://its.yeosu.go.kr/stream/' + cctvId + '.stream/playlist.m3u8';
        }"""
        self.assertEqual(extract(html), 'https://itsstream.yeosu.go.kr:443/live/camera66.stream/playlist.m3u8')

    def test_yeosu_concat_high_channel(self):
        html = """var cctvch = Number("120");
        var cctvId = "camera9";
        if (cctvch <= 98) {
          videoSrc = 'https://itsstream.yeosu.go.kr:443/live/' + cctvId + '.stream/playlist.m3u8';
        } else {
          videoSrc = 'https://its.yeosu.go.kr/stream/' + cctvId + '.stream/playlist.m3u8';
        }"""
        self.assertEqual(extract(html), 'https://its.yeosu.go.kr/stream/camera9.stream/playlist.m3u8')

    def test_concat_rejects_non_m3u8_or_non_http(self):
        html = """var cctvch = Number("1");
        var cctvId = "x";
        if (cctvch <= 98) {
          videoSrc = 'rtmp://h/live/' + cctvId + '.flv';
        } else {
          videoSrc = 'https://h/' + cctvId + '.m3u8';
        }"""
        self.assertIsNone(extract(html))

    def test_no_stream_returns_none(self):
        self.assertIsNone(extract('<html>alert("등록된 ip 대역대가 아닙니다.")</html>'))
        self.assertIsNone(extract(''))
        self.assertIsNone(extract(None))


class UticPlaybackTarget(unittest.TestCase):
    def test_blocked_host_goes_direct(self):
        u = 'https://its.sc.go.kr:4443/live/mp4:cctv2126.stream/playlist.m3u8'
        self.assertEqual(target(u), u)

    def test_other_hosts_use_proxy(self):
        u = 'https://wowza.pohang.go.kr/live/109.stream/playlist.m3u8'
        self.assertEqual(target(u), '/proxy?url=' + quote(u))

    def test_http_never_direct(self):
        u = 'http://its.sc.go.kr/live/a.m3u8'
        self.assertTrue(target(u).startswith('/proxy?url='))


if __name__ == '__main__':
    unittest.main()
