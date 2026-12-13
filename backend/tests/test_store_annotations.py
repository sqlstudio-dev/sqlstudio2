import unittest
from typing import Any, get_type_hints

from app.database.connection_store import ConnectionProfile, ConnectionStore
from app.migration.projects import ProjectStore


class StoreAnnotationTests(unittest.TestCase):
    def test_connection_store_resolves_list_annotations(self) -> None:
        profiles = list[ConnectionProfile]
        self.assertEqual(get_type_hints(ConnectionStore.list)["return"], profiles)
        self.assertEqual(
            get_type_hints(ConnectionStore.add_many),
            {"profiles": profiles, "return": profiles},
        )

    def test_project_store_resolves_list_annotations(self) -> None:
        projects = list[dict[str, Any]]
        self.assertEqual(get_type_hints(ProjectStore.list)["return"], projects)
        self.assertEqual(get_type_hints(ProjectStore.history)["return"], projects)
