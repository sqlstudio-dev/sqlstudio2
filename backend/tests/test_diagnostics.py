import json
import logging
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.sql import create_sql_router
from app.database.connection_store import ConnectionStore
from app.database.session_manager import SessionManager
from app.diagnostics import DiagnosticHandler, create_diagnostics_router, diagnostic_session
from app.plugins.loader import PluginRegistry


class DiagnosticTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.handler = DiagnosticHandler(self.root, "test")
        self.addCleanup(self.handler.stop)
        self.app = FastAPI()
        self.app.state.diagnostics = logging.Logger("test")
        self.app.state.diagnostics.addHandler(self.handler)
        self.app.include_router(create_diagnostics_router(["http://localhost:5173"]))
        store = ConnectionStore(self.root / "connections.json")
        self.app.include_router(create_sql_router(SessionManager(store, PluginRegistry([]))))
        self.client = TestClient(self.app)
        self.addCleanup(self.client.close)

    def test_browser_and_session_failures_are_correlated_without_credentials(self) -> None:
        operation = str(uuid4())
        frame = {"eventName": "ConnectionOpenRequested", "operationId": operation}
        headers = {"origin": "http://localhost:5173"}
        url = "/api/diagnostics/events"
        self.assertEqual(self.client.post(url, json=frame).status_code, 403)
        for bad in [dict(frame, password="secret"), dict(frame, eventName="ConnectionOpened"),
                    dict(frame, operationId="invalid")]:
            self.assertEqual(self.client.post(url, headers=headers, json=bad).status_code, 400)
        self.assertEqual(self.client.post(url, headers=headers, content=b"x" * 513).status_code, 413)
        self.assertEqual(self.client.post(url, headers=headers, json=frame).status_code, 204)
        result = self.client.post("/api/sessions", headers={"X-Operation-Id": operation},
                                  json={"connectionId": "missing", "password": "secret"})
        self.assertEqual(result.status_code, 404)
        self._check_events(operation)

    def _check_events(self, operation: str) -> None:
        self.handler.pending.join()
        text = next((self.root / "Logs").glob("*.jsonl")).read_text(encoding="utf-8")
        self.assertNotIn("secret", text)
        events = [json.loads(line) for line in text.splitlines()]
        self.assertEqual([item["eventName"] for item in events],
                         ["ConnectionOpenRequested", "ConnectionOpening", "ConnectionFailed"])
        self.assertEqual({item["operationId"] for item in events}, {operation})

    def test_desktop_pipe_and_local_fallback(self) -> None:
        instance = uuid4()
        with patch("app.diagnostics._send_to_host", side_effect=[True, False]) as send:
            self.client.post("/api/sessions", headers={"X-SQLStudio-Instance": instance.hex},
                             json={"connectionId": "missing", "password": "secret"})
            self.handler.pending.join()
            self.assertEqual(send.call_count, 2)
            self.assertEqual(send.call_args.args[0], instance)
            self.assertNotIn(b"secret", send.call_args.args[1])
            text = next((self.root / "Logs").glob("*.jsonl")).read_text(encoding="utf-8")
            self.assertEqual(json.loads(text)["eventName"], "ConnectionFailed")

    def test_native_webkit_and_filters(self) -> None:
        settings = self.root / "logging.json"
        settings.write_text('{"minimumLevel":"Error","categories":{"Connections":"Information"}}', encoding="utf-8")
        for name in ("ReactInitialized", "ConnectionDialogOpened"):
            result = self.client.post("/api/diagnostics/events", headers={"X-SQLStudio-Native": "1"},
                                      json={"eventName": name, "operationId": str(uuid4())})
            self.assertEqual(result.status_code, 204)
        self.handler.pending.join()
        text = next((self.root / "Logs").glob("*.jsonl")).read_text(encoding="utf-8")
        self.assertEqual(json.loads(text)["eventName"], "ConnectionDialogOpened")

    def test_unstructured_logs_drop_raw_messages_and_arguments(self) -> None:
        logger = logging.Logger("app.migration.jobs")
        logger.addHandler(self.handler)
        logger.error("Bad SQL: %s", "select 'secret'")
        self.handler.pending.join()
        text = next((self.root / "Logs").glob("*.jsonl")).read_text(encoding="utf-8")
        self.assertNotIn("secret", text)
        self.assertEqual(json.loads(text)["eventName"], "MigrationFailed")


class DiagnosticLifetimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_shutdown_drains_and_detaches_the_handler(self) -> None:
        source = logging.getLogger("app")
        previous = source.handlers.copy()
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            with patch("app.diagnostics.settings_directory", return_value=root):
                async with diagnostic_session("test"):
                    self.assertEqual(len(source.handlers), len(previous) + 1)
            self.assertEqual(source.handlers, previous)
            lines = next((root / "Logs").glob("*.jsonl")).read_text(encoding="utf-8").splitlines()
            self.assertEqual([json.loads(line)["eventName"] for line in lines], ["BackendStarted", "BackendStopped"])
