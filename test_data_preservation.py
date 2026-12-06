import unittest

from scripts.guard_data_preservation import (
    REVIEW_STATUS,
    check_previous,
    preserve_missing_records,
)


class DataPreservationTests(unittest.TestCase):
    def test_partial_refresh_keeps_missing_camera_for_review(self):
        current = [{"id": "cam-a", "source": "ITS", "source_id": "a", "status": "active"}]
        previous = [
            {"id": "cam-a", "source": "ITS", "source_id": "a", "status": "active"},
            {"id": "cam-b", "source": "ITS", "source_id": "b", "status": "active", "name": "Old Camera"},
        ]

        added = preserve_missing_records(current, previous)

        self.assertEqual(added, 1)
        self.assertEqual(len(current), 2)
        retained = next(item for item in current if item["id"] == "cam-b")
        self.assertEqual(retained["status"], REVIEW_STATUS)
        self.assertEqual(retained["previous_status"], "active")
        self.assertEqual(retained["health_reason"], "missing_from_latest_source_refresh")
        self.assertEqual(len(check_previous(current, previous, 0.05)), 0)

    def test_source_identity_prevents_duplicate_after_id_alias(self):
        current = [{"id": "canonical-id", "source": "ITS", "source_id": "provider-17"}]
        previous = [{"id": "old-id", "source": "ITS", "source_id": "provider-17"}]

        added = preserve_missing_records(current, previous)

        self.assertEqual(added, 0)
        self.assertEqual(len(current), 1)
        self.assertEqual(len(check_previous(current, previous, 0.05)), 0)


if __name__ == "__main__":
    unittest.main()
