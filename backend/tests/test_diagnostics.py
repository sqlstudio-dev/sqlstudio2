import asyncio
import io
import json
import os
import threading
import zipfile
from concurrent.futures import ThreadPoolExecutor
import logging
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from assistant_helper import Service, serve
from app.api.sql import create_sql_router
from app.database.connection_store import ConnectionStore
from app.database.session_manager import SessionManager
from app.diagnostic_files import delete_closed, desktop_request, settings_directory
from app.diagnostics import DiagnosticHandler, DiagnosticMiddleware, create_diagnostics_router, diagnostic_session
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

    def test_unix_log_locations(self) -> None:
        with patch("app.diagnostic_files.sys.platform", "darwin"), patch.object(Path, "home", return_value=self.root):
            self.assertEqual(settings_directory(), self.root / "Library" / "Application Support" / "SQLStudio2")
        with patch("app.diagnostic_files.sys.platform", "linux"), patch.dict(os.environ, XDG_STATE_HOME=str(self.root)):
            self.assertEqual(settings_directory(), self.root / "SQLStudio2")

    @unittest.skipUnless(os.name == "posix", "POSIX advisory file locking")
    def test_active_unix_file_survives_cleanup(self) -> None:
        import fcntl
        path = self.root / "SQLStudio2-2026-01-03-110000-Backend-12.jsonl"
        with path.open("ab") as output:
            fcntl.flock(output, fcntl.LOCK_SH)
            self.assertFalse(delete_closed(path))
            self.assertTrue(path.exists())
        self.assertTrue(delete_closed(path))
        self.assertFalse(path.exists())

    def test_webkit_stdio_read_is_bounded_and_isolated(self) -> None:
        request = {"op": "diagnostics", "id": "test", "args": {"action": "read"}}
        stream = io.BytesIO((json.dumps(request) + "\n").encode())
        response = io.BytesIO()
        folder = self.root / "Logs"
        folder.mkdir()
        row = json.dumps({"timestamp": "2026-01-03T11:00:00Z", "message": "a" * 250})
        (folder / "SQLStudio2-2026-01-03-110000-Backend-12.jsonl").write_text((row + "\n") * 900, encoding="utf-8")
        with patch("assistant_helper.sys.platform", "linux"), patch("app.diagnostic_files.settings_directory", return_value=self.root):
            serve(stream, response, Service(test_provider=True))
        self.assertLessEqual(len(response.getvalue()), 65536)
        data = json.loads(response.getvalue())
        self.assertEqual(data["id"], "test")
        self.assertGreater(len(data["entries"]), 100)

    def test_range_before_recent_tail_and_continuation(self) -> None:
        folder = self.root / "Logs"
        folder.mkdir()
        path = folder / "SQLStudio2-2026-03-01-100000-Backend-12.jsonl"
        with path.open("w", encoding="utf-8") as output:
            for index in range(4000):
                minute = "00" if index < 1500 else "01"
                row = {"timestamp": f"2026-03-01T10:{minute}:00+01:00", "index": index, "message": "ą" * 25}
                output.write(json.dumps(row, ensure_ascii=False) + "\n")
        args = {"action": "read", "from": "2026-03-01T09:00:00Z", "until": "2026-03-01T09:01:00Z"}
        indexes = []
        with patch("app.diagnostic_files.settings_directory", return_value=self.root):
            for _ in range(12):
                page = desktop_request(args)
                indexes.extend(row["index"] for row in page["entries"])
                if "next" not in page:
                    break
                args["cursor"] = page["next"]
        self.assertEqual(indexes, list(reversed(range(1500))))

    def test_api_timing_and_unhandled_failure_do_not_record_payloads(self) -> None:
        self.app.add_middleware(DiagnosticMiddleware)
        (self.root / "logging.json").write_text('{"minimumLevel":"Debug"}', encoding="utf-8")

        @self.app.get("/api/models")
        async def models() -> dict:
            return {}

        @self.app.get("/crash")
        async def crash() -> None:
            raise RuntimeError("sensitive exception")

        operation = str(uuid4())
        with patch("app.diagnostics.Operation.duration_ms", 1200):
            self.client.get("/api/models?password=secret", headers={"X-Operation-Id": operation})
        with self.assertRaises(RuntimeError):
            self.client.get("/crash")
        self.handler.pending.join()
        text = next((self.root / "Logs").glob("*.jsonl")).read_text(encoding="utf-8")
        rows = [json.loads(line) for line in text.splitlines()]
        self.assertEqual([row["eventName"] for row in rows], ["ModelCompleted", "SlowRequest", "RequestCrashed"])
        self.assertEqual([row["operationId"] for row in rows[:2]], [operation, operation])
        self.assertEqual(rows[0]["durationMs"], 1200)
        self.assertNotIn("sensitive", text)
        self.assertNotIn("secret", text)

    def test_private_panel_controls_backend_and_keeps_legacy_logs(self) -> None:
        logger = self.app.state.diagnostics
        with patch("app.diagnostic_files.settings_directory", return_value=self.root):
            for bad in [{"subfolder": "../outside"}, {"maxDirectorySizeMB": 2}, {"minimumLevel": "Bad"}]:
                with self.assertRaises(ValueError):
                    desktop_request({"action": "save", "settings": bad})
            desktop_request({"action": "save", "settings": {"fileEnabled": False}})
            logger.error("hidden")
            self.handler.pending.join()
            self.assertFalse(list(self.root.rglob("*.jsonl")))
            desktop_request({"action": "save", "settings": {"subfolder": "custom"}})
            logger.error("visible")
            self.handler.pending.join()
            folder = self.root / "Logs" / "custom"
            current = next(folder.glob("*.jsonl"))
            self.assertRegex(current.name, rf"^SQLStudio2-\d{{4}}-\d{{2}}-\d{{2}}-\d{{6}}-Backend-{os.getpid()}\.jsonl$")
            legacy = folder / f"SQLStudio2-{uuid4().hex}-20260101.jsonl"
            legacy.write_bytes(current.read_bytes() + b"{")
            unrelated = folder / "SQLStudio2-other.jsonl"
            unrelated.touch()
            result = desktop_request({"action": "export"})
            self.assertEqual(len(result["entries"]), 2)
            with zipfile.ZipFile(result["exported"]) as archive:
                self.assertEqual(set(archive.namelist()), {current.name, legacy.name})
            desktop_request({"action": "clear", "folder": str(folder)})
            self.assertEqual(list(folder.glob("*.jsonl")), [unrelated])

    def test_concurrent_producers_account_for_every_event(self) -> None:
        count = int(os.getenv("SQLSTUDIO_LOG_STRESS", "2000"))
        logger = self.app.state.diagnostics

        def produce(index: int) -> None:
            for _ in range(index, count, 4):
                logger.error("sensitive")

        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(produce, range(4)))
        self.handler.pending.join()
        written = 0
        for path in self.root.rglob("*.jsonl"):
            with path.open(encoding="utf-8") as stream:
                for line in stream:
                    self.assertEqual(json.loads(line)["eventName"], "BackendError")
                    written += 1
        self.assertEqual(written + self.handler.dropped, count)
        self.assertGreater(written, 0)
        if count <= 10000:
            self.assertEqual(self.handler.dropped, 0)
        else:
            print(f"Python diagnostics: {written} written, {self.handler.dropped} dropped")

    def test_sustained_load_and_rotation(self) -> None:
        count = int(os.getenv("SQLSTUDIO_LOG_STRESS", "4000"))
        config = {"maxFileSizeMB": 1, "maxDirectorySizeMB": 1024}
        (self.root / "logging.json").write_text(json.dumps(config), encoding="utf-8")
        for index in range(count):
            self.app.state.diagnostics.error("event")
            if index % 2000 == 1999:
                self.handler.pending.join()
        self.handler.pending.join()
        files = list(self.root.rglob("*.jsonl"))
        self.assertGreater(len(files), 1)
        self.assertEqual(sum(path.read_bytes().count(b"\n") for path in files), count)
        self.assertEqual(self.handler.dropped, 0)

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
    async def test_worker_hooks_chain_and_restore(self) -> None:
        loop = asyncio.get_running_loop()
        previous = loop.get_exception_handler()
        hook = threading.excepthook
        calls = []
        loop.set_exception_handler(lambda _, context: calls.append(context))
        self.addCleanup(loop.set_exception_handler, previous)
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            with patch("app.diagnostics.settings_directory", return_value=root):
                async with diagnostic_session("test"):
                    loop.call_exception_handler({"message": "sensitive"})
            self.assertIs(threading.excepthook, hook)
            self.assertEqual(len(calls), 1)
            text = next(root.rglob("*.jsonl")).read_text(encoding="utf-8")
            self.assertIn("WorkerFailed", text)
            self.assertNotIn("sensitive", text)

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
