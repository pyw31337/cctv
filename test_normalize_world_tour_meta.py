import json
import tempfile
import unittest
from pathlib import Path

from scripts.normalize_world_tour_meta import expected_meta, normalize, normalize_file


def make_payload():
    return {
        "generatedAt": "2026-12-14T00:00:00Z",
        "collectionMeta": {
            "itemCount": 3,
            "playbackCounts": {"verified": 1, "source-only": 1},
            "sourceCounts": {"roundshot": 2},
        },
        "items": [
            {"id": "a", "sourceType": "roundshot", "region": "Europe", "playbackStatus": "verified", "qualityTier": "good"},
            {"id": "b", "sourceType": "partner", "region": "Asia", "playbackStatus": "verified", "qualityTier": "good"},
            {"id": "c", "sourceType": "partner", "region": "Asia", "playbackStatus": "source-only", "qualityTier": "watch", "sourceOnlyReason": "direct_stream_probe_failed"},
        ],
    }


class NormalizeWorldTourMetaTests(unittest.TestCase):
    def test_expected_meta_is_derived_from_items(self):
        meta = expected_meta(make_payload())
        self.assertEqual(meta["itemCount"], 3)
        self.assertEqual(meta["playbackCounts"], {"verified": 2, "source-only": 1})
        self.assertEqual(meta["sourceCounts"], {"roundshot": 1, "partner": 2})
        self.assertEqual(meta["sourceOnlyReasons"], {"direct_stream_probe_failed": 1})

    def test_normalize_repairs_stale_totals(self):
        payload = make_payload()
        changed = normalize(payload)
        self.assertIn("playbackCounts", changed)
        self.assertIn("sourceCounts", changed)
        self.assertEqual(payload["collectionMeta"]["playbackCounts"], {"verified": 2, "source-only": 1})

    def test_normalize_is_idempotent(self):
        payload = make_payload()
        normalize(payload)
        self.assertEqual(normalize(payload), [])

    def test_normalize_file_rewrites_catalog_in_place(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "world_tour_cams.json"
            path.write_text(json.dumps(make_payload()), encoding="utf-8")
            changed = normalize_file(path)
            self.assertIn("playbackCounts", changed)
            repaired = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(repaired["collectionMeta"]["playbackCounts"]["verified"], 2)


if __name__ == "__main__":
    unittest.main()
