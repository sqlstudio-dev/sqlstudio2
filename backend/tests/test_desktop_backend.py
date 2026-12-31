"""The desktop backend launcher (desktop_backend.py): port choice, the host protocol, config.json, lifeline and the
single-owner claim on the per-user folder. Each test starts the launcher the way a host does: python -I, piped stdio."""

import errno
import http.client
import http.server
import json
import os
import queue
import secrets
import socket
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

BACKEND = Path(__file__).resolve().parents[1]
FIXTURES = Path(__file__).resolve().parent / "fixtures"
sys.path.insert(0, str(BACKEND))

import desktop_backend  # noqa: E402
from app.database.connection_store import mcp_key_hash  # noqa: E402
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
    """An unrelated program's listening socket. Servers set SO_REUSEADDR on Linux, as http.server does (HealthImpostor)."""
    sock = socket.socket()
    if sys.platform.startswith("linux"):
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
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


def get_json(port: int, path: str = "/api/health", credential: str | None = None) -> dict:
    headers = {"X-Endless-Credential": credential} if credential else {}
    request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers=headers)
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read())


def status_of(port: int, path: str = "/api/health", method: str = "GET", headers: dict[str, str] | None = None) -> tuple[int, dict]:
    """The status and lower-cased headers of a request, refused or not."""
    request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, {key.lower(): value for key, value in response.headers.items()}
    except urllib.error.HTTPError as error:
        return error.code, {key.lower(): value for key, value in error.headers.items()}


def call(port: int, credential: str, method: str, path: str, body: object | None = None) -> object:
    """An API request as the desktop page makes it: with the launch credential."""
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data, method=method,
                                     headers={"Content-Type": "application/json", "X-Endless-Credential": credential})
    with urllib.request.urlopen(request, timeout=60) as response:
        text = response.read()
    return json.loads(text) if text else None


def run_query(port: int, credential: str, database: Path) -> object:
    """Creates a DuckDB connection, runs ``select 40 + 2`` in a session and removes both again."""
    connection = call(port, credential, "POST", "/api/connections",
                      {"name": "Desktop test", "type": "duckdb", "host": "localhost", "port": 0, "database": str(database)})
    session = call(port, credential, "POST", "/api/sessions", {"connectionId": connection["id"]})
    try:
        return call(port, credential, "POST", f"/api/sessions/{session['sessionId']}/execute", {"sql": "select 40 + 2 as answer"})
    finally:
        call(port, credential, "DELETE", f"/api/sessions/{session['sessionId']}")
        call(port, credential, "DELETE", f"/api/connections/{connection['id']}")


def deny_writes(folder: Path) -> Callable[[], None]:
    """Makes ``folder`` read-only for this user, like an install under Program Files or /opt; returns the undo.

    On Windows the specific write rights and "delete child" are denied, as an install that grants read and execute only:
    icacls' generic W includes SYNCHRONIZE, and an explicit DELETE deny stops Python from opening files, both unlike a
    real install.
    """
    if sys.platform == "win32":
        user = os.environ["USERNAME"] if not os.environ.get("USERDOMAIN") else f"{os.environ['USERDOMAIN']}\\{os.environ['USERNAME']}"
        subprocess.run(["icacls", str(folder), "/deny", f"{user}:(OI)(CI)(WD,AD,WEA,WA,DC)"], check=True, capture_output=True)
        return lambda: subprocess.run(["icacls", str(folder), "/remove:d", user], check=True, capture_output=True)
    paths = [folder, *folder.rglob("*")]
    for path in paths:
        os.chmod(path, stat.S_IREAD | stat.S_IEXEC if path.is_dir() else stat.S_IREAD)
    return lambda: [os.chmod(path, stat.S_IRWXU) for path in paths]


def can_bind(port: int, host: str = "127.0.0.1") -> bool:
    """Whether the launcher could bind ``port``. On Linux and macOS it sets SO_REUSEADDR, so
    connections lingering in TIME_WAIT from an earlier run do not make the port look busy here either."""
    try:
        with socket.socket() as sock:
            if sys.platform.startswith("linux") or sys.platform == "darwin":
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((host, port))
        return True
    except OSError:
        return False


class Launch:
    """One launcher child, owned like a host owns it: stdin is its lifeline, stdout carries its report."""

    def __init__(self, folder: Path, config: Path, *, fixture: bool = True, env: dict[str, str] | None = None,
                 script: Path = BACKEND / "desktop_backend.py") -> None:
        arguments = [sys.executable, "-I", str(script), "--config", str(config)]
        if fixture:
            arguments += ["--app", "desktop_app:app", "--app-dir", str(FIXTURES)]
        environment = {**os.environ, "ENDLESS_DATA_DIR": str(folder / "user data"), **(env or {})}
        self.process = subprocess.Popen(arguments, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                        cwd=folder, env=environment)
        self.instance = uuid.uuid4().hex
        self.credential = secrets.token_urlsafe(32)
        handshake = {"instance": self.instance, "credential": self.credential}
        self.process.stdin.write(json.dumps(handshake).encode() + b"\n")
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
        self.assertEqual(get_json(report["port"], "/api/sql/anything", launch.credential)["pid"], report["pid"], "the child answers on its port")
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

    @unittest.skipUnless(sys.platform == "darwin", "Darwin TCP port reuse")
    def test_restart_after_server_closes_connection_first(self) -> None:
        port = free_ports(2)
        with desktop_backend.bind_first_free(port) as server:
            with socket.create_connection(server.getsockname(), timeout=5) as client:
                # The server closes first during shutdown, leaving its port in TIME_WAIT.
                connection, _ = server.accept()
                connection.close()
                self.assertEqual(client.recv(1), b"")
        with desktop_backend.bind_first_free(port) as restarted:
            self.assertEqual(restarted.getsockname(), ("127.0.0.1", port))

    @unittest.skipUnless(sys.platform == "darwin", "Darwin wildcard binding semantics")
    def test_reuse_skips_ipv4_and_dual_stack_listeners(self) -> None:
        for family, host in ((socket.AF_INET, "0.0.0.0"), (socket.AF_INET6, "::")):
            with self.subTest(host=host), socket.socket(family) as other:
                other.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                if family == socket.AF_INET6:
                    other.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
                port = free_ports(2)
                other.bind((host, port))
                other.listen()
                with desktop_backend.bind_first_free(port) as backend:
                    self.assertEqual(backend.getsockname(), ("127.0.0.1", port + 1))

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
        self.assertEqual(get_json(report["port"], credential=launch.credential)["pid"], report["pid"])
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual([path.name for path in self.config.parent.iterdir()], ["config.json"], "no temporary file is left")

    def test_config_of_earlier_builds_is_adopted_once(self) -> None:
        previous = self.folder / "EndlessControl"
        previous.mkdir()
        (previous / "config.json").write_text('{"backend": {"port": 8123}, "kept": true}', encoding="utf-8")
        self.assertTrue(desktop_backend.adopt_previous_config(self.config, previous))
        self.assertEqual(desktop_backend.configured_port(self.config), 8123)
        self.write_config({"backend": {"port": 9000}})
        self.assertFalse(desktop_backend.adopt_previous_config(self.config, previous), "a newer config.json is kept")
        self.assertEqual(desktop_backend.configured_port(self.config), 9000)
        self.assertFalse(desktop_backend.adopt_previous_config(self.folder / "other.json", self.folder / "missing"))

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


class CredentialTests(LauncherTestCase):
    def test_requests_need_the_launch_credential(self) -> None:
        launch = self.launch()
        port = launch.report()["port"]
        self.assertEqual(status_of(port)[0], 401, "no credential")
        self.assertEqual(status_of(port, headers={"X-Endless-Credential": secrets.token_urlsafe(32)})[0], 401, "another launch's credential")
        self.assertEqual(status_of(port, method="POST", headers={"Content-Type": "text/plain"})[0], 401,
                         "a simple cross-site POST is refused before it reaches the API")
        self.assertEqual(status_of(port, headers={"X-Endless-Credential": launch.credential})[0], 200)

    def test_a_launch_without_a_credential_does_not_start(self) -> None:
        arguments = [sys.executable, "-I", str(BACKEND / "desktop_backend.py"), "--config", str(self.config),
                     "--app", "desktop_app:app", "--app-dir", str(FIXTURES)]
        environment = {**os.environ, "ENDLESS_DATA_DIR": str(self.folder / "user data")}
        instance = uuid.uuid4().hex
        completed = subprocess.run(arguments, input=json.dumps({"instance": instance}).encode() + b"\n", capture_output=True,
                                   env=environment, timeout=60, check=False)
        report = json.loads(completed.stdout.splitlines()[0])
        self.assertEqual((report["instance"], report["reason"]), (instance, "handshake_failed"))
        self.assertEqual(completed.returncode, 1)
        self.assertFalse(self.config.exists())

    def test_the_guard_refuses_short_credentials(self) -> None:
        from app.desktop_credential import CredentialGuard

        with self.assertRaises(ValueError):
            CredentialGuard(object(), "short")


class DataDirClaimTests(unittest.TestCase):
    def test_a_second_claim_is_refused_until_the_first_is_released(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            first = claim_data_dir(Path(folder))
            with self.assertRaises(DataDirInUse):
                claim_data_dir(Path(folder))
            first.close()
            claim_data_dir(Path(folder)).close()


class ExternalCallShutdownTests(LauncherTestCase):
    def test_lifeline_closes_during_external_mysql_handshake(self) -> None:
        mysql = self.occupy(listener(0))
        mysql.settimeout(5)
        grant = "0123456789abcdef"
        profile = {"id": "saved", "name": "Test", "type": "mysql", "host": "127.0.0.1",
                   "port": mysql.getsockname()[1], "username": "test", "database": "test",
                   "mcpAccess": "read", "mcpId": grant, "mcpKeys": [mcp_key_hash("saved", "b" * 64)]}
        connections = self.folder / "connection.json"
        connections.write_text(json.dumps({"connections": [profile]}), encoding="utf-8")
        self.write_config({"backend": {"port": free_ports(1)}})
        launch = self.launch(fixture=False, env={"ENDLESS_CONNECTIONS_FILE": str(connections),
                                                 "PYTHON_KEYRING_BACKEND": "keyring.backends.null.Keyring",
                                                 f"SQLSTUDIO_PASSWORD_{grant}": ""})
        report = launch.report()
        self.assertEqual(report["event"], "ready")
        port = report["port"]
        channel = self.folder / "user data" / "mcp-channel.json"
        token = json.loads(channel.read_text(encoding="utf-8"))["token"]
        consent = "/api/mcp/consent"
        call(port, launch.credential, "GET", consent + "?current=sync")
        with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as client:
            body = {"key": "b" * 64, "session": "a" * 32, "client": "test", "connection_id": grant, "sql": "SELECT 1"}
            client.request("POST", "/api/mcp/agent/run_query", json.dumps(body),
                           {"Content-Type": "application/json", "X-Endless-Credential": token})
            prompt = get_json(port, consent, launch.credential)
            call(port, launch.credential, "POST", consent, {"id": prompt["id"], "allow": True})
            # Keep both sockets open. The driver is waiting for the server greeting.
            with mysql.accept()[0]:
                launch.process.stdin.close()
                self.assertEqual(launch.process.wait(timeout=5), 0)
                self.assertFalse(channel.exists())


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
        self.assertEqual(get_json(port, credential=first.credential), {"status": "ok"})
        for path in ("/api/models", "/api/migrations", "/api/connections"):
            self.assertEqual(status_of(port, path, headers={"X-Endless-Credential": first.credential})[0], 200, path)

        packaged = {"Origin": "sqlstudio://app", "Access-Control-Request-Method": "POST",
                    "Access-Control-Request-Headers": "content-type,x-endless-credential"}
        status, headers = status_of(port, "/api/connections", "OPTIONS", packaged)
        self.assertEqual((status, headers.get("access-control-allow-origin")), (200, "sqlstudio://app"), "the packaged page may call")
        self.assertIn("x-endless-credential", headers.get("access-control-allow-headers", "").lower())
        status, headers = status_of(port, "/api/connections", "OPTIONS", {**packaged, "Origin": "https://unrelated.example"})
        self.assertNotIn("access-control-allow-origin", headers, "other sites may not call")
        status, headers = status_of(port, "/api/connections", headers={"Origin": "https://appassets.example"})
        self.assertEqual((status, headers.get("access-control-allow-origin")), (401, "https://appassets.example"),
                         "a refusal is readable by the packaged page, so it shows an error rather than a network failure")

        journal = self.folder / "user data" / "migration-projects" / "executions" / f"{uuid.uuid4()}.jsonl"
        journal.parent.mkdir(parents=True, exist_ok=True)
        journal.write_text(json.dumps({"at": "2026-12-15T00:00:00Z", "type": "start"}) + "\n", encoding="utf-8")

        second = self.launch(fixture=False)
        refused = second.report()
        self.assertEqual((refused["event"], refused["reason"]), ("error", "already_running"))
        self.assertEqual(second.process.wait(30), 1)
        self.assertEqual(len(journal.read_text(encoding="utf-8").splitlines()), 1, "the running execution is untouched")
        self.assertEqual(get_json(port, credential=first.credential), {"status": "ok"}, "the first backend keeps serving")

        self.assertEqual(first.close(), 0)
        third = self.launch(fixture=False)
        self.assertEqual(third.report()["event"], "ready")
        self.assertIn('"interrupted"', journal.read_text(encoding="utf-8"), "only a sole owner recovers executions")


class DefaultPortTests(LauncherTestCase):
    """The default port, as on a first launch: 8000 answers /api/health for another program and 8001 is taken."""

    def test_the_backend_moves_past_8000_and_8001(self) -> None:
        if not all(can_bind(port) and can_bind(port, "0.0.0.0") for port in (8000, 8001, 8002)):
            self.skipTest("ports 8000 to 8002 are not all free on this computer")
        impostor = HealthImpostor(8000)
        self.cleanups.append(impostor.close)
        self.occupy(listener(8001))

        launch = self.launch(fixture=False)
        report = launch.report()

        self.assertEqual((report["event"], report["port"]), ("ready", 8002))
        self.assertEqual(json.loads(self.config.read_text(encoding="utf-8")), {"backend": {"port": 8002}})
        self.assertIn("42", json.dumps(run_query(8002, launch.credential, self.folder / "fixture database.duckdb")), "SQL")
        self.assertIsInstance(call(8002, launch.credential, "GET", "/api/models"), dict, "modeling")
        self.assertIsInstance(call(8002, launch.credential, "GET", "/api/migrations"), dict, "migrations")
        self.assertTrue(get_json(8000)["impostor"], "the program on 8000 keeps its port")
        with socket.create_connection(("127.0.0.1", 8001), timeout=5):
            pass


class InstalledLayoutTests(LauncherTestCase):
    """The installed layout in a read-only folder whose path has spaces: start-up, connector discovery, the assistant
    helper and writes to the per-user folder all work, and nothing is written into the installation."""

    def test_a_read_only_install_with_spaces_works(self) -> None:
        install = self.folder / "Program Files" / "SQL Studio 2"
        backend = install / "backend"
        ignore = shutil.ignore_patterns("__pycache__", "*.pyc")
        shutil.copytree(BACKEND / "app", backend / "app", ignore=ignore)
        shutil.copytree(BACKEND / "plugins", backend / "plugins", ignore=ignore)
        for file in [*BACKEND.glob("assistant_*"), BACKEND / "desktop_backend.py", BACKEND / "mcp_server.py"]:
            shutil.copy2(file, backend / file.name)
        before = sorted(path.relative_to(install) for path in install.rglob("*"))
        self.cleanups.append(deny_writes(install))
        with self.assertRaises(PermissionError):
            (backend / "probe.txt").write_text("", encoding="utf-8")

        launch = self.launch(fixture=False, script=backend / "desktop_backend.py")
        report = launch.report()

        self.assertEqual(report["event"], "ready", report)
        port, credential = report["port"], launch.credential
        channel = self.folder / "user data" / "mcp-channel.json"
        record = json.loads(channel.read_text(encoding="utf-8"))
        self.assertEqual((record["version"], record["port"]), (1, port))
        self.assertNotEqual(record["token"], credential)
        with self.assertRaises(urllib.error.HTTPError) as refused:
            call(port, record["token"], "POST", "/api/mcp/agent/list_connections", {"key": "b" * 64})
        self.assertEqual(refused.exception.code, 403)
        refused.exception.close()
        plugins = {plugin["id"] for plugin in call(port, credential, "GET", "/api/plugins")}
        self.assertTrue({"duckdb", "sqlite", "postgresql", "mysql"} <= plugins, plugins)
        self.assertIn("42", json.dumps(run_query(port, credential, self.folder / "fixture database.duckdb")))
        self.assertTrue((self.folder / "user data" / "connection.json").is_file(), "connections are saved per user")

        frame = json.dumps({"id": "installed", "op": "open",
                            "args": {"provider": "fixture", "target": {"kind": "model", "workspace": "tab", "document": "model"}}})
        assistant = subprocess.run([sys.executable, "-I", str(backend / "assistant_helper.py")], input=frame + "\n",
                                   capture_output=True, text=True, encoding="utf-8", timeout=60, check=False, cwd=self.folder,
                                   env={**os.environ, "ENDLESS_ASSISTANT_TEST_PROVIDER": "1"})
        self.assertIn("events", json.loads(assistant.stdout.splitlines()[0]), assistant.stderr[-500:])

        self.assertEqual(launch.close(), 0)
        self.assertFalse(channel.exists())
        self.assertEqual(sorted(path.relative_to(install) for path in install.rglob("*")), before, "nothing is written into the install")


if __name__ == "__main__":
    unittest.main()
