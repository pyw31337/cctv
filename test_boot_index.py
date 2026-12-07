"""Regression tests for the fast first-paint data path.

The boot index must be a faithful, lossless stand-in for the catalogue minus the
stream URLs, and the URL shards must cover every camera that has a URL — the
client resolves a URL by `floor(lat / 0.08)_floor(lng / 0.08)`, so a camera whose
shard is missing would never be playable.
"""
import json
import math
import os
import shutil
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.abspath(__file__))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
if os.path.join(ROOT, "scripts") not in sys.path:
    sys.path.insert(0, os.path.join(ROOT, "scripts"))

CELL = 0.08


def tile_key(lat, lng):
    # Mirror of cctvUrlShardKey() in js/app.js.
    return f"{math.floor(lat / CELL)}_{math.floor(lng / CELL)}"


class BootIndexTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from build_boot_index import main as build_boot_index  # noqa: WPS433

        cls.tmp = tempfile.mkdtemp()
        shutil.copy(os.path.join(ROOT, "cctv_data.json"), os.path.join(cls.tmp, "cctv_data.json"))
        os.makedirs(os.path.join(cls.tmp, "data"), exist_ok=True)
        status_src = os.path.join(ROOT, "data", "status.json")
        if os.path.exists(status_src):
            shutil.copy(status_src, os.path.join(cls.tmp, "data", "status.json"))
        cls.stats = build_boot_index(cls.tmp)
        with open(os.path.join(cls.tmp, "cctv_data.json"), encoding="utf-8") as f:
            cls.catalogue = json.load(f)
        with open(os.path.join(cls.tmp, "data", "boot.json"), encoding="utf-8") as f:
            cls.boot = json.load(f)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_boot_rows_cover_every_camera(self):
        ids = [row[0] for row in self.boot["rows"]]
        catalogue_ids = [x["id"] for x in self.catalogue if x.get("id")]
        self.assertEqual(len(ids), len(set(ids)), "duplicate ids in boot index")
        self.assertGreaterEqual(len(ids), len(catalogue_ids) - 20)
        missing = set(catalogue_ids) - set(ids)
        self.assertEqual(missing, set(), f"{len(missing)} cameras missing from boot index")

    def test_boot_rows_are_faithful(self):
        source_by_id = {}
        for item in self.catalogue:
            if item.get("id"):
                source_by_id[item["id"]] = item
        sources = self.boot["sources"]
        statuses = self.boot["statuses"]
        for row in self.boot["rows"][:2000]:
            item = source_by_id[row[0]]
            self.assertEqual(row[1], item.get("name") or "")
            self.assertAlmostEqual(row[2], item["lat"], places=3)
            self.assertAlmostEqual(row[3], item["lng"], places=3)
            self.assertEqual(sources[row[4]], item.get("source") or "")
            original = item.get("original_id") or ""
            self.assertEqual(row[5], "" if original == item["id"] else original)
            self.assertEqual(statuses[row[6]], item.get("status") or "")
            self.assertEqual(row[7], item.get("health_reason") or "")
            self.assertEqual(row[8], 1 if item.get("url") else 0)

    def test_every_url_is_reachable_through_a_shard(self):
        url_dir = os.path.join(self.tmp, "data", "urls")
        shards = {}
        for name in os.listdir(url_dir):
            key = name[:-5]
            with open(os.path.join(url_dir, name), encoding="utf-8") as f:
                shards[key] = json.load(f)
        looked_up = set()
        for item in self.catalogue:
            if not item.get("url"):
                continue
            key = tile_key(item["lat"], item["lng"])
            self.assertIn(key, shards, f"no url shard {key} for {item['id']}")
            looked_up.add(key)
        covered = set()
        for key in looked_up:
            for row in shards[key]:
                covered.add((row[0], row[1]))
        for item in self.catalogue:
            if not item.get("url"):
                continue
            self.assertIn((item["id"], item["url"]), covered,
                          f"{item['id']} url not present in its shard")

    def test_shards_are_small(self):
        url_dir = os.path.join(self.tmp, "data", "urls")
        sizes = [os.path.getsize(os.path.join(url_dir, n)) for n in os.listdir(url_dir)]
        self.assertLess(max(sizes), 400 * 1024, "a URL shard is too large for a first-paint fetch")
        self.assertLess(self.stats["boot_bytes"], 2 * 1024 * 1024, "boot index too large")

    def test_status_boot_drops_camera_checks(self):
        path = os.path.join(self.tmp, "data", "status_boot.json")
        if not os.path.exists(path):
            self.skipTest("no status.json fixture")
        with open(path, encoding="utf-8") as f:
            slim = json.load(f)
        self.assertNotIn("camera_checks", slim)
        for key in ("regions", "camera_failures", "last_updated"):
            self.assertIn(key, slim)


if __name__ == "__main__":
    unittest.main()
