"""The desktop backend launcher (desktop_backend.py): port choice, the host protocol, config.json, lifeline and the
single-owner claim on the per-user folder. Each test starts the launcher the way a host does: python -I, piped stdio."""

import errno
import http.server
import json
import os
import queue
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
import uuid
from pathlib import Path
from unittest.mock import patch

BACKEND = Path(__file__).resolve().parents[1]
FIXTURES = Path(__file__).resolve().parent / "fixtures"
sys.path.insert(0, str(BACKEND))

import desktop_backend  # noqa: E402
from app.user_data import DataDirInUse, claim_data_dir  # noqa: E402

READY_TIMEOUT = 60


def free_ports(count: int) -> int:
    """The first of ``count`` consecutive ports that are free on 127.0.0.1 and 0.0.0.0 right now."""
    for _ in range(100):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            first = probe.getsockname()[1]
        if first + count > 65536:
            continue
        sockets = []
        try:
            for port in range(first, first + count):
                sock = socket.socket()
                sockets.append(sock)
                sock.bind(("0.0.0.0", port))
            return first
        except OSError:
            continue
        finally:
            for sock in sockets:
                sock.close()
    raise RuntimeError("no free consecutive ports")


def listener(port: int, host: str = "127.0.0.1") -> socket.socket:
    """An unrelated program's listening socket."""
    sock = socket.socket()
    sock.bind((host, port))
    sock.listen()
    return sock


class HealthImpostor:
    """An unrelated web service that answers /api/health like SQLStudio's backend would."""

    def __init__(self, port: int) -> None:
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                body = b'{"status":"ok","impostor":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args: object) -> None:
                pass

        self.server = http.server.HTTPServer(("127.0.0.1", port), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def get_json(port: int, path: str = "/api/health") -> dict:
    with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=10) as response:
        return json.loads(response.read())


def can_bind(port: int) -> bool:
    try:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", port))
        return True
    except OSError:
        return False


class Launch:
    """One launcher child, owned like a host owns it: stdin is its lifeline, stdout carries its report."""

    def __init__(self, folder: Path, config: Path, *, fixture: bool = True, env: dict[str, str] | None = None) -> None:
        arguments = [sys.executable, "-I", str(BACKEND / "desktop_backend.py"), "--config", str(config)]
        if fixture:
            arguments += ["--app", "desktop_app:app", "--app-dir", str(FIXTURES)]
        environment = {**os.environ, "ENDLESS_DATA_DIR": str(folder / "user data"), **(env or {})}
        self.process = subprocess.Popen(arguments, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                        cwd=folder, env=environment)
        self.instance = uuid.uuid4().hex
        self.process.stdin.write(json.dumps({"instance": self.instance}).encode() + b"\n")
        self.process.stdin.flush()
        self._lines: queue.Queue[bytes] = queue.Queue()
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()

    def _read(self) -> None:
        for line in self.process.stdout:
            self._lines.put(line)
        self._lines.put(b"")

    def report(self, timeout: float = READY_TIMEOUT) -> dict:
        line = self._lines.get(timeout=timeout)
        if not line:
            raise AssertionError(f"the launcher exited without a report (exit code {self.process.wait(10)})")
        report = json.loads(line)
        assert report["instance"] == self.instance, "the report comes from this launch"
        return report

    def close(self) -> int:
        """Closes the lifeline, as a host does when its window closes."""
        if self.process.stdin and not self.process.stdin.closed:
            self.process.stdin.close()
        try:
            return self.process.wait(30)
        finally:
            if self.process.poll() is None:
                self.process.kill()
                self.process.wait()
            self._reader.join(10)
            self.process.stdout.close()


class LauncherTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.folder = Path(tempfile.mkdtemp(prefix="desktop backend "))
        self.config = self.folder / "config dir" / "config.json"
        self.launches: list[Launch] = []
        self.cleanups: list = []

    def tearDown(self) -> None:
        for launch in self.launches:
            launch.close()
        for cleanup in reversed(self.cleanups):
            cleanup()
        for path in sorted(self.folder.rglob("*"), reverse=True):
            os.chmod(path, stat.S_IWRITE | stat.S_IREAD | (stat.S_IEXEC if path.is_dir() else 0))
        import shutil
        shutil.rmtree(self.folder, ignore_errors=True)

    def launch(self, **options) -> Launch:
        launch = Launch(self.folder, self.config, **options)
        self.launches.append(launch)
        return launch

    def write_config(self, data: object) -> None:
        self.config.parent.mkdir(parents=True, exist_ok=True)
        self.config.write_text(json.dumps(data), encoding="utf-8")

    def occupy(self, sock: socket.socket) -> socket.socket:
        self.cleanups.append(sock.close)
        return sock


class PortSelectionTests(LauncherTestCase):
    def test_first_launch_without_config_starts_at_8000_and_records_the_port(self) -> None:
        self.assertEqual(desktop_backend.configured_port(self.config), 8000)
        default_free = can_bind(8000)
        report = self.launch().report()
        self.assertEqual(report["event"], "ready")
        if default_free:
            self.assertEqual(report["port"], 8000)
        else:
            self.assertGreater(report["port"], 8000, "8000 is in use on this computer, so the next free port is used")
        self.assertTrue(report["configSaved"])
        self.assertEqual(json.loads(self.config.read_text(encoding="utf-8")), {"backend": {"port": report["port"]}})

    def test_occupied_ports_and_an_impostor_are_skipped(self) -> None:
        first = free_ports(4)
        impostor = HealthImpostor(first)
        self.cleanups.append(impostor.close)
        self.occupy(listener(first + 1))
        self.occupy(listener(first + 2, "0.0.0.0"))
        self.write_config({"backend": {"port": first, "host": "kept"}, "theme": {"name": "dark"}})

        launch = self.launch()
        report = launch.report()

        self.assertEqual(report["event"], "ready")
        self.assertEqual(report["port"], first + 3)
        self.assertEqual(get_json(report["port"], "/api/sql/anything")["pid"], report["pid"], "the child answers on its port")
        self.assertTrue(get_json(first)["impostor"], "the unrelated service keeps its port")
        with socket.create_connection(("127.0.0.1", first + 1), timeout=5):
            pass
        with socket.create_connection(("127.0.0.1", first + 2), timeout=5):
            pass
        self.assertEqual(json.loads(self.config.read_text(encoding="utf-8")),
                         {"backend": {"port": first + 3, "host": "kept"}, "theme": {"name": "dark"}})

    def test_restart_reuses_the_saved_port(self) -> None:
        first = free_ports(3)
        self.write_config({"backend": {"port": first + 2}})
        launch = self.launch()
        self.assertEqual(launch.report()["port"], first + 2)
        self.assertEqual(launch.close(), 0)
        self.assertTrue(can_bind(first + 2), "closing the lifeline releases the port")
        self.assertEqual(self.launch().report()["port"], first + 2)

    def test_last_port_occupied_ends_start_up_and_keeps_the_saved_port(self) -> None:
        try:
            held = self.occupy(listener(65535))
        except OSError:
            self.skipTest("port 65535 is in use on this computer")
        self.write_config({"backend": {"port": 65535}, "other": 1})
        before = self.config.read_bytes()
        launch = self.launch()

        report = launch.report()

        self.assertEqual((report["event"], report["reason"]), ("error", "ports_exhausted"))
        self.assertIn("65535", report["message"])
        self.assertEqual(launch.process.wait(30), 1)
        self.assertEqual(self.config.read_bytes(), before)
        held.close()

    def test_unusable_saved_ports_fall_back_to_8000(self) -> None:
        for value in (0, 65536, "8001", True, None, 80.5):
            self.write_config({"backend": {"port": value}})
            self.assertEqual(desktop_backend.configured_port(self.config), 8000, value)
        self.config.write_text("{ damaged", encoding="utf-8")
        self.assertEqual(desktop_backend.configured_port(self.config), 8000)

    def test_bind_errors_other_than_in_use_end_start_up_at_once(self) -> None:
        attempts = []

        def refuse(host: str, port: int) -> socket.socket:
            attempts.append(port)
            raise OSError(errno.EADDRNOTAVAIL, "Cannot assign requested address")

        with self.assertRaises(desktop_backend.StartupError) as caught:
            desktop_backend.bind_first_free(9000, bind=refuse)
        self.assertEqual(caught.exception.reason, "bind_failed")
        self.assertEqual(attempts, [9000])

    def test_in_use_errors_move_to_the_next_port(self) -> None:
        self.assertTrue(desktop_backend.port_in_use(OSError(errno.EADDRINUSE, "in use")))
        denied = OSError(errno.EACCES, "denied")
        denied.winerror = 10013
        with patch.object(desktop_backend.sys, "platform", "win32"):
            self.assertTrue(desktop_backend.port_in_use(denied), "Windows: held exclusively or in an excluded range")
        with patch.object(desktop_backend.sys, "platform", "linux"):
            self.assertFalse(desktop_backend.port_in_use(denied), "elsewhere, access denied is a real error")


class StartupFailureTests(LauncherTestCase):
    def test_an_application_that_fails_to_load_is_reported(self) -> None:
        self.write_config({"backend": {"port": 1234}, "kept": True})
        before = self.config.read_bytes()
        launch = self.launch(env={"ENDLESS_FIXTURE_IMPORT_ERROR": "1"})

        report = launch.report()

        self.assertEqual((report["event"], report["reason"]), ("error", "startup_failed"))
        self.assertIn("fixture import failure", report["message"])
        self.assertTrue(Path(report["log"]).is_file(), "the log names the cause")
        self.assertEqual(launch.process.wait(30), 1)
        self.assertEqual(self.config.read_bytes(), before, "a failed start keeps the saved port")

    def test_lifeline_closed_during_start_up_leaves_no_process(self) -> None:
        launch = self.launch(env={"ENDLESS_FIXTURE_IMPORT_DELAY": "2"})
        launch.process.stdin.close()
        launch.process.wait(30)  # raises TimeoutExpired if the child outlives its lifeline


class ConfigTests(LauncherTestCase):
    def test_a_config_that_cannot_be_written_leaves_the_backend_usable(self) -> None:
        first = free_ports(1)
        self.write_config({"backend": {"port": first + 0}, "kept": True})
        # Any port but the saved one forces a write: hold the saved port.
        self.occupy(listener(first))
        before = self.config.read_bytes()
        os.chmod(self.config, stat.S_IREAD)
        if sys.platform != "win32":
            if os.geteuid() == 0:
                self.skipTest("root ignores read-only permissions")
            os.chmod(self.config.parent, stat.S_IREAD | stat.S_IEXEC)

        launch = self.launch()
        report = launch.report()

        self.assertEqual(report["event"], "ready")
        self.assertFalse(report["configSaved"])
        self.assertIn("could not be saved", report["configError"])
        self.assertEqual(get_json(report["port"])["pid"], report["pid"])
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual([path.name for path in self.config.parent.iterdir()], ["config.json"], "no temporary file is left")

    def test_damaged_config_is_never_overwritten(self) -> None:
        self.config.parent.mkdir(parents=True)
        self.config.write_text("{ not json", encoding="utf-8")
        with self.assertRaises(desktop_backend.ConfigError):
            desktop_backend.save_port(self.config, 8123)
        self.assertEqual(self.config.read_text(encoding="utf-8"), "{ not json")

    def test_saving_keeps_unrelated_fields_and_skips_unchanged_ports(self) -> None:
        self.write_config({"backend": {"port": 8000, "extra": [1, 2]}, "editor": {"fontSize": 14}})
        self.assertTrue(desktop_backend.save_port(self.config, 8004))
        self.assertEqual(json.loads(self.config.read_text(encoding="utf-8")),
                         {"backend": {"port": 8004, "extra": [1, 2]}, "editor": {"fontSize": 14}})
        self.assertFalse(desktop_backend.save_port(self.config, 8004))
        self.write_config({"backend": "not an object"})
        self.assertTrue(desktop_backend.save_port(self.config, 8005))
        self.assertEqual(json.loads(self.config.read_text(encoding="utf-8")), {"backend": {"port": 8005}})


class DataDirClaimTests(unittest.TestCase):
    def test_a_second_claim_is_refused_until_the_first_is_released(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            first = claim_data_dir(Path(folder))
            with self.assertRaises(DataDirInUse):
                claim_data_dir(Path(folder))
            first.close()
            claim_data_dir(Path(folder)).close()


class SecondLaunchTests(LauncherTestCase):
    """The real backend: a second instance must not touch the first one's active migration."""

    def test_second_backend_on_the_same_folder_is_refused_and_leaves_running_work_alone(self) -> None:
        first_port = free_ports(2)
        self.occupy(listener(first_port))
        self.write_config({"backend": {"port": first_port}})
        first = self.launch(fixture=False)
        report = first.report()
        self.assertEqual(report["event"], "ready")
        port = report["port"]
        self.assertEqual(port, first_port + 1)
        self.assertEqual(get_json(port), {"status": "ok"})
        for path in ("/api/models", "/api/migrations", "/api/connections"):
            with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=30) as response:
                self.assertEqual(response.status, 200, path)

        journal = self.folder / "user data" / "migration-projects" / "executions" / f"{uuid.uuid4()}.jsonl"
        journal.parent.mkdir(parents=True, exist_ok=True)
        journal.write_text(json.dumps({"at": "2026-12-15T00:00:00Z", "type": "start"}) + "\n", encoding="utf-8")

        second = self.launch(fixture=False)
        refused = second.report()
        self.assertEqual((refused["event"], refused["reason"]), ("error", "already_running"))
        self.assertEqual(second.process.wait(30), 1)
        self.assertEqual(len(journal.read_text(encoding="utf-8").splitlines()), 1, "the running execution is untouched")
        self.assertEqual(get_json(port), {"status": "ok"}, "the first backend keeps serving")

        self.assertEqual(first.close(), 0)
        third = self.launch(fixture=False)
        self.assertEqual(third.report()["event"], "ready")
        self.assertIn('"interrupted"', journal.read_text(encoding="utf-8"), "only a sole owner recovers executions")


if __name__ == "__main__":
    unittest.main()
