"""Guards the Jeju ITS request shape that the site's own XHR uses."""
import ast
import re
import unittest
from pathlib import Path

SRC = (Path(__file__).parent / "server" / "app.py").read_text(encoding="utf-8")


def _load():
    tree = ast.parse(SRC)
    wanted = []
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(getattr(t, "id", "") == "JEJU_MAP_PAGE_URL" for t in node.targets):
            wanted.append(node)
        if isinstance(node, ast.FunctionDef) and node.name == "get_jeju_headers":
            wanted.append(node)
    ns = {}
    exec(compile(ast.Module(body=wanted, type_ignores=[]), "app.py", "exec"), ns)
    return ns


class JejuHeaderTests(unittest.TestCase):
    def setUp(self):
        self.ns = _load()
        self.headers = self.ns["get_jeju_headers"]()

    def test_session_page_has_device_kind(self):
        # /jido/mainView.do without DEVICE_KIND is a 404 on the live site.
        self.assertIn("DEVICE_KIND=CCTV", self.ns["JEJU_MAP_PAGE_URL"])

    def test_browser_xhr_headers_present(self):
        self.assertEqual(self.headers["Origin"], "https://www.jejuits.go.kr")
        self.assertIn("application/json", self.headers["Accept"])
        self.assertEqual(self.headers["Referer"], self.ns["JEJU_MAP_PAGE_URL"])
        self.assertEqual(self.headers["X-Requested-With"], "XMLHttpRequest")

    def test_content_type_matches_site_script(self):
        self.assertEqual(self.headers["Content-Type"], "application/x-www-form-urlencoded")

    def test_session_open_calls_use_map_page(self):
        # A bare quoted URL on its own argument line is a session-open call;
        # the media-proxy 'Referer': ... entry is intentionally left alone.
        bare = re.findall(r"^\s+['\"]https://www\.jejuits\.go\.kr/jido/mainView\.do['\"],\s*$", SRC, re.M)
        self.assertEqual(bare, [])


if __name__ == "__main__":
    unittest.main()
