import json
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "scripts"))

import build_cctv_ledger as ledger  # noqa: E402


def sdk_shard(value: str) -> str:
    """Reference implementation written from the contract wording."""
    s = unicodedata.normalize("NFKC", value).lower().strip()
    s = re.sub(r"\s+", " ", s)
    h = 0
    for ch in s:
        h = (h * 31 + ord(ch)) % 256
    return f"{h:02x}"


def shard_ids():
    ids = {}
    for path in (ROOT / "ledger" / "name-shards" / "cctv_camera").glob("*.json"):
        for rows in json.loads(path.read_text(encoding="utf-8")).values():
            for row in rows:
                ids[row["id"]] = row
    return ids


class LedgerBuildTests(unittest.TestCase):
    def test_hash_matches_contract_rule(self):
        for name in ["상법", "김철수", "수택동4", "Blauherd", "[경부선] 경산", "  마석  사거리 "]:
            self.assertEqual(ledger.shard_of(name), sdk_shard(name))
        self.assertEqual(ledger.search_text("  ＡＢＣ   Def "), "abc def")

    def test_committed_ledger_matches_camera_data(self):
        result = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "build_cctv_ledger.py"), "--check"],
            cwd=ROOT, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_index_shape(self):
        index = json.loads((ROOT / "ledger" / "index.json").read_text(encoding="utf-8"))
        self.assertEqual(index["schema"], "lets.ledger_index.v1")
        self.assertEqual(index["owner"], "cctv")
        self.assertIn("updated_at", index)
        kind = index["kinds"]["cctv_camera"]
        self.assertEqual(kind["buckets"], 256)
        self.assertEqual(kind["shard_template"], "ledger/name-shards/cctv_camera/{shard}.json")
        self.assertEqual(kind["landing_template"], "cctv/?cctv={id}")
        self.assertGreater(kind["count"], 20000)

    def test_every_camera_is_indexed_once_in_the_right_shard(self):
        index = json.loads((ROOT / "ledger" / "index.json").read_text(encoding="utf-8"))
        shard_dir = ROOT / "ledger" / "name-shards" / "cctv_camera"
        files = sorted(shard_dir.glob("*.json"))
        self.assertEqual(len(files), 256)
        seen = {}
        keys = 0
        for path in files:
            self.assertRegex(path.stem, r"^[0-9a-f]{2}$")
            table = json.loads(path.read_text(encoding="utf-8"))
            for key, rows in table.items():
                keys += 1
                self.assertEqual(key, ledger.search_text(key), key)
                self.assertEqual(ledger.shard_of(key), path.stem, key)
                self.assertTrue(rows)
                for row in rows:
                    self.assertIn("label", row)
                    self.assertRegex(row["id"], ledger.ID_PATTERN)
                    self.assertNotIn(row["id"], seen)
                    seen[row["id"]] = row
        self.assertEqual(len(seen), index["kinds"]["cctv_camera"]["count"])
        self.assertEqual(keys, index["kinds"]["cctv_camera"]["indexed_keys"])
        domestic = {c["id"] for c in json.loads((ROOT / "cctv_data.json").read_text(encoding="utf-8"))}
        self.assertTrue(domestic <= set(seen), sorted(domestic - set(seen))[:5])
        for golden in ("L180075", "L180206"):
            self.assertIn(golden, seen)
        self.assertIn("roundshot-2662", seen)

    def test_retired_ids_are_disjoint_from_current(self):
        retired = json.loads((ROOT / "ledger" / "retired-ids.json").read_text(encoding="utf-8"))
        self.assertFalse(set(retired["ids"]) & set(shard_ids()))

    def test_retired_ids_accumulate_when_a_camera_disappears(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            shutil.copy(ROOT / "cctv_data.json", tmp / "cctv_data.json")
            (tmp / "data").mkdir()
            shutil.copy(ROOT / "data" / "world_tour_cams.json", tmp / "data" / "world_tour_cams.json")
            (tmp / "js").mkdir()
            shutil.copy(ROOT / "js" / "app.js", tmp / "js" / "app.js")
            out = tmp / "ledger"
            script = str(ROOT / "scripts" / "build_cctv_ledger.py")
            run = lambda: subprocess.run([sys.executable, script, "--root", str(tmp), "--out", str(out)], cwd=tmp, check=True, capture_output=True)
            run()
            data = json.loads((tmp / "cctv_data.json").read_text(encoding="utf-8"))
            removed = data[0]["id"]
            (tmp / "cctv_data.json").write_text(json.dumps(data[1:], ensure_ascii=False), encoding="utf-8")
            run()
            self.assertIn(removed, json.loads((out / "retired-ids.json").read_text(encoding="utf-8"))["ids"])
            run()
            self.assertIn(removed, json.loads((out / "retired-ids.json").read_text(encoding="utf-8"))["ids"])


class PermalinkSourceTests(unittest.TestCase):
    def test_app_resolves_cctv_param_for_domestic_world_and_missing(self):
        app = (ROOT / "js" / "app.js").read_text(encoding="utf-8")
        self.assertIn("params.get('cctv')", app)
        self.assertIn("await resolveCameraPermalink(state.initialSelectionId)", app)
        self.assertIn("async function resolveCameraPermalink", app)
        self.assertIn("openWorldTourPermalink", app)
        self.assertIn("explainMissingCameraPermalink", app)
        self.assertIn("ledger/retired-ids.json", app)
        self.assertIn("permalinkPinned", app)

    def test_world_missing_id_does_not_show_another_camera(self):
        world = (ROOT / "js" / "world-tour.js").read_text(encoding="utf-8")
        self.assertIn("requestedMissing", world)

    def test_deploy_regenerates_ledger(self):
        deploy = (ROOT / ".github" / "workflows" / "deploy-pages.yml").read_text(encoding="utf-8")
        self.assertIn("python scripts/build_cctv_ledger.py", deploy)


if __name__ == "__main__":
    unittest.main()
