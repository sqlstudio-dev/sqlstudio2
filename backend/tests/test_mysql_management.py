import tempfile
import unittest
import zipfile
from pathlib import Path
from threading import Lock
from unittest.mock import MagicMock, patch
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.sql import create_sql_router
from app.database.connection_store import ConnectionProfile
from app.migration.jobs import JobCancelled, JobRunner
from app.services.mysql_restore import RestoreError, restore_dump
from plugins.mysql_connector import MySqlConnector


class ManagementTests(unittest.TestCase):
    def setUp(self) -> None:
        manager = MagicMock()
        self.session = manager.get.return_value
        self.session.plugin = MySqlConnector()
        self.session.profile = ConnectionProfile("local", "Test", "mysql", "127.0.0.1", 3306, "reader")
        self.session.password = "sample"
        self.session.closed = False
        self.session.lock = Lock()
        self.jobs = JobRunner()
        self.addCleanup(self.jobs.shutdown)
        app = FastAPI()
        app.include_router(create_sql_router(manager, self.jobs))
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def test_only_declared_report_views_can_run(self) -> None:
        url = "/api/sessions/s/administration/pages/performance-reports"
        self.assertEqual(self.client.get(url, params={"view": "general-log"}).status_code, 404)
        self.session.connection.cursor.assert_not_called()
        cursor = self.session.connection.cursor.return_value.__enter__.return_value
        cursor.fetchone.return_value = (0,)
        result = self.client.get(url, params={"view": "table-io"}).json()["table"]
        self.assertIn("disabled", result["scope"])
        self.assertEqual(result["rows"], [])

    def test_histogram_keeps_all_buckets_and_memory_respects_disabled_instrumentation(self) -> None:
        url = "/api/sessions/s/administration/pages/performance-reports"
        cursor = self.session.connection.cursor.return_value.__enter__.return_value
        cursor.fetchone.return_value = (1,)
        cursor.fetchmany.return_value = [(i * 1000, i) for i in range(450)]
        histogram = self.client.get(url, params={"view": "statement-histogram"}).json()["table"]
        self.assertFalse(histogram["truncated"])
        self.assertEqual(histogram["rows"][-1], ["449000", "449"])
        cursor.fetchone.return_value = (0,)
        memory = self.client.get(url, params={"view": "thread-memory"}).json()["table"]
        self.assertIn("disabled", memory["scope"])
        self.assertEqual(memory["rows"], [])

    def test_restore_validation_precedes_job_submission(self) -> None:
        url = "/api/sessions/s/administration/restore"
        params = dict(schema="shop", confirm="wrong", format="sql", attempt=str(uuid4()))
        headers = {"Content-Type": "application/octet-stream"}
        self.assertEqual(self.client.post(url, params=params, headers=headers, content=b"SELECT 1").status_code, 400)
        params["confirm"] = "shop"
        self.assertEqual(self.client.post(url, params=params, headers=headers, content=b"").status_code, 400)
        self.assertEqual(self.jobs.busy_sessions(), set())

    def test_invalid_archive_executes_no_sql(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "dump.zip"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("first.sql", "SELECT 1")
                archive.writestr("notes.txt", "notes")
            with patch("app.services.mysql_restore.shutil.which", return_value="mysql"), \
                    patch("app.services.mysql_restore.subprocess.Popen") as popen:
                with self.assertRaisesRegex(RestoreError, "SQL files"):
                    restore_dump(self.session, "shop", path, True, MagicMock())
                popen.assert_not_called()

    def test_cancelling_a_running_restore_terminates_and_reaps_the_client(self) -> None:
        control = MagicMock()
        control.check_cancelled.side_effect = [None, JobCancelled()]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "dump.sql"
            path.write_bytes(b"SELECT 1;")
            with patch("app.services.mysql_restore.shutil.which", return_value="mysql"), \
                    patch("app.services.mysql_restore.subprocess.Popen") as popen:
                process = popen.return_value.__enter__.return_value
                process.poll.return_value = None
                with self.assertRaises(JobCancelled):
                    restore_dump(self.session, "shop", path, False, control)
                process.kill.assert_called_once()
                process.wait.assert_called_once()
