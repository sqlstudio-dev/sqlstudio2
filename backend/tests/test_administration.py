import unittest
from threading import Lock
from unittest.mock import MagicMock

import pymysql
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.sql import create_sql_router
from plugins.mysql_connector import MySqlConnector
from plugins.mariadb_connector import MariaDBConnector


class AdministrationTests(unittest.TestCase):
    def setUp(self) -> None:
        manager = MagicMock()
        self.session = manager.get.return_value
        self.session.closed = False
        self.session.lock = Lock()
        self.session.plugin = MySqlConnector()
        app = FastAPI()
        app.include_router(create_sql_router(manager))
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.catalog = "/api/sessions/test/administration"
        self.page = self.catalog + "/pages/server-status"

    def test_client_connections_with_restricted_performance_schema(self) -> None:
        cursor = self.session.connection.cursor.return_value.__enter__.return_value
        cursor.fetchone.return_value = (1,)
        cursor.execute.side_effect = [None, pymysql.err.OperationalError(1142, "denied"), None]
        cursor.fetchmany.return_value = [(i, b"reader", "localhost", None, "Sleep", 3, "") for i in range(201)]
        table = self.client.get(self.catalog + "/pages/client-connections").json()["table"]
        self.assertIn("information_schema.processlist", cursor.execute.call_args.args[0])
        self.assertEqual(len(table["rows"]), 200)
        self.assertTrue(table["truncated"])
        self.assertEqual(table["rows"][0][1:4], ["reader", "localhost", None])
        self.assertIn("PROCESS", table["scope"])
        self.session.connection.cursor.return_value.__exit__.assert_called_once()

    def test_partial_sample_closes_cursors_and_releases_session(self) -> None:
        first, second, plugins = MagicMock(), MagicMock(), MagicMock()
        self.session.connection.cursor.side_effect = [first, second, plugins, MagicMock()]
        first.__enter__.return_value.fetchmany.return_value = [(b"version", b"8.4")]
        second.__enter__.return_value.execute.side_effect = pymysql.err.OperationalError(1227, "denied")
        self.assertEqual(self.client.get(self.catalog).json()[0]["id"], "server-status")
        sample = self.client.get(self.page).json()
        by_label = {m["label"]: m for m in sample["metrics"]}
        version, host, uptime, threads = (by_label[k] for k in ("Server version", "Hostname", "Uptime", "Connected threads"))
        self.assertEqual(version["value"], "8.4")
        self.assertIsNone(host["value"])
        self.assertEqual(host["restriction"], "")
        self.assertTrue(uptime["restriction"])
        self.assertTrue(threads["restriction"])
        self.assertIn("sampledAt", sample)
        first.__exit__.assert_called_once()
        second.__exit__.assert_called_once()
        self.assertFalse(self.session.lock.locked())

    def test_unsupported_and_closed_sessions(self) -> None:
        pages = self.client.get(self.catalog).json()
        self.assertNotIn("startup-shutdown", {page["id"] for page in pages})
        self.assertEqual({page["group"] for page in pages}, {"Management", "Instance", "Performance"})
        for page in pages:
            if page["kind"] == "planned":
                self.assertEqual(self.client.get(self.catalog + "/pages/" + page["id"]).status_code, 404)
        self.assertEqual(self.client.get(self.catalog + "/pages/unknown").status_code, 404)
        # MariaDB opts in to verified pages only: no MySQL-specific monitor, export, restore or instrumentation.
        self.session.plugin = MariaDBConnector()
        kinds = {page["id"]: page["kind"] for page in self.client.get(self.catalog).json()}
        self.assertEqual(kinds["server-status"], "metrics")
        self.assertTrue({"export", "restore", "instrumentation", "server"}.isdisjoint(kinds.values()))
        self.assertEqual(self.client.get(self.catalog + "/pages/performance-schema").status_code, 404)
        self.session.closed = True
        self.assertEqual(self.client.get(self.catalog).status_code, 404)
        self.assertEqual(self.client.get(self.page).status_code, 404)
        self.session.connection.cursor.assert_not_called()

    def test_instrumentation_actions_use_an_independent_connection(self) -> None:
        plugin = MagicMock()
        self.session.plugin = plugin
        url = self.catalog + "/performance-schema"
        self.assertEqual(self.client.post(url, json={"action": "unknown"}).status_code, 422)
        plugin.connect.assert_not_called()
        self.assertEqual(self.client.post(url, json={"action": "clear"}).status_code, 200)
        plugin.administration.configure_instrumentation.assert_called_once_with(plugin.connect.return_value, "clear")
        plugin.close.assert_called_once_with(plugin.connect.return_value)
        self.session.connection.cursor.assert_not_called()
