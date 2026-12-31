# Copyright (c) 2026 dev4fun. All rights reserved.
#
# This program is free software; you can redistribute it and/or modify
# it under the terms of the GNU General Public License, version 2.0,
# as published by the Free Software Foundation.
#
# This program is designed to work with certain software (including
# but not limited to OpenSSL) that is licensed under separate terms, as
# designated in a particular file or component or in included license
# documentation.  The authors of MySQL hereby grant you an additional
# permission to link the program and your derivative works with the
# separately licensed software that they have either included with
# the program or referenced in the documentation.
# This program is distributed in the hope that it will be useful,  but
# WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
# the GNU General Public License, version 2.0, for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program; if not, write to the Free Software Foundation, Inc.,
# 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA

"""Runs the backend for a desktop host, which starts it as ``python -I desktop_backend.py --config <config.json>``.

The child binds its port itself and keeps that socket for Uvicorn. It starts at ``backend.port`` in ``config.json``
(default 8000) and moves to the next port while a port is in use, up to 65535. Any other bind error ends start-up.

The host first writes one line to stdin with a fresh random identifier of this launch (16 to 128 characters of
``A-Z a-z 0-9 _ -``) and a fresh random credential (32 to 256 such characters)::

    {"instance": "3f9c...", "credential": "Qm8x..."}

Page requests must then carry the credential in ``X-Endless-Credential`` (app/desktop_credential.py). The host
gives it to its own page only; it never appears in a URL, a log or ``config.json``.

The child's stdout then carries one JSON line for the host, and nothing else::

    {"event": "ready", "instance": "3f9c...", "pid": 123, "port": 8002, "configSaved": true, "configError": null}
    {"event": "error", "instance": "3f9c...", "pid": 123, "reason": "ports_exhausted", "message": "...", "log": "..."}

``reason`` is one of ``handshake_failed``, ``ports_exhausted``, ``bind_failed``, ``already_running`` or
``startup_failed``. The host accepts a report only from its own child's pipe and only with its own ``instance``. (The
``pid`` is informational: a virtual environment's python.exe on Windows runs the interpreter as a second process.)
The port is saved into
``config.json`` once the server accepts connections; other fields of the file are kept. A failed save is reported in
the ready line, and the backend keeps running.

stdin is the lifeline: when it closes, because the host closed it or the host died, the backend shuts down. Logs go
to stderr and to ``logs/backend.log`` in the per-user data folder.
"""

from __future__ import annotations

import argparse
import asyncio
import errno
import importlib
import json
import logging
import logging.handlers
import os
import re
import secrets
import socket
import sys
import tempfile
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any, TextIO

# Hosts use python -I, which leaves the script's folder off sys.path.
if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

HOST = "127.0.0.1"
DEFAULT_PORT = 8000
MAX_PORT = 65535
MAX_CONFIG_BYTES = 1024 * 1024
INSTANCE = re.compile(r"[A-Za-z0-9_-]{16,128}")
#: How long a shutdown may take after the lifeline closes before the process ends anyway.
SHUTDOWN_GRACE_SECONDS = 15

log = logging.getLogger("endless.desktop")


class StartupError(Exception):
    """Start-up failed in a way the host shows to the user. ``reason`` is part of the stdout protocol."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


class ConfigError(Exception):
    """config.json cannot be read or written."""


# -- config.json ---------------------------------------------------------------------------------------------------------


def load_config(path: Path) -> dict[str, Any]:
    """The configuration object; empty when the file does not exist. Raises ConfigError when it cannot be used."""
    try:
        if path.stat().st_size > MAX_CONFIG_BYTES:
            raise ConfigError(f"{path} is larger than {MAX_CONFIG_BYTES} bytes.")
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, UnicodeDecodeError) as error:
        raise ConfigError(f"{path} could not be read: {error}") from error
    except ValueError as error:
        raise ConfigError(f"{path} is not valid JSON: {error}") from error
    if not isinstance(data, dict):
        raise ConfigError(f"{path} does not hold a JSON object.")
    return data


def configured_port(path: Path) -> int:
    """``backend.port`` from config.json, or 8000 when the file, the field or its value is missing or unusable."""
    try:
        config = load_config(path)
    except ConfigError as error:
        log.warning("%s Starting at port %d.", error, DEFAULT_PORT)
        return DEFAULT_PORT
    backend = config.get("backend")
    port = backend.get("port") if isinstance(backend, dict) else None
    if port is None:
        return DEFAULT_PORT
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= MAX_PORT:
        log.warning("Ignoring backend.port %r in %s; starting at port %d.", port, path, DEFAULT_PORT)
        return DEFAULT_PORT
    return port


def adopt_previous_config(path: Path, previous: Path) -> bool:
    """Copies config.json of the per-user folder of earlier builds (``previous``) to ``path`` when ``path`` does not
    exist yet, so the saved port and other settings carry over. Never replaces a file; a failure only logs."""
    from app.user_data import copy_new_file

    source = previous / "config.json"
    if path.exists() or not source.is_file():
        return False
    try:
        copied = copy_new_file(source, path)
    except OSError as error:
        log.warning("Could not copy %s to %s: %s", source, path, error)
        return False
    if copied:
        log.info("Copied %s from the earlier per-user folder", path.name)
    return copied


def save_port(path: Path, port: int) -> bool:
    """Writes ``backend.port`` and keeps every other field. False when the file already held that port.

    The file is replaced through a temporary file in the same folder, so a crash never leaves half a file. A file that
    is not valid JSON is never overwritten. Raises ConfigError when the port cannot be saved.
    """
    config = load_config(path)
    backend = config.get("backend")
    backend = dict(backend) if isinstance(backend, dict) else {}
    if backend.get("port") == port and not isinstance(backend.get("port"), bool):
        return False
    backend["port"] = port
    config["backend"] = backend
    text = json.dumps(config, indent=2, ensure_ascii=False) + "\n"
    temporary: str | None = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        handle, temporary = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
        with os.fdopen(handle, "w", encoding="utf-8", newline="\n") as file:
            file.write(text)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
        temporary = None
    except OSError as error:
        raise ConfigError(f"The backend port could not be saved to {path}: {error.strerror or error}") from error
    finally:
        if temporary is not None:
            Path(temporary).unlink(missing_ok=True)
    return True


# -- port --------------------------------------------------------------------------------------------------------------

_WSAEACCES = 10013


def port_in_use(error: OSError) -> bool:
    """Whether a bind error means another socket holds the port, so the next port should be tried."""
    if error.errno == errno.EADDRINUSE:
        return True
    # Windows reports a port held with SO_EXCLUSIVEADDRUSE, or inside an excluded port range, as access denied.
    return sys.platform == "win32" and getattr(error, "winerror", None) == _WSAEACCES


def _bound_socket(host: str, port: int) -> socket.socket:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if sys.platform == "win32":
            # Nobody else may bind this port while the backend holds it.
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        elif sys.platform.startswith("linux") or sys.platform == "darwin":
            # Reuse the saved port while connections closed during shutdown linger in TIME_WAIT.
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, port))
        return sock
    except BaseException:
        sock.close()
        raise


def bind_first_free(start: int, host: str = HOST, bind: Callable[[str, int], socket.socket] = _bound_socket) -> socket.socket:
    """A listening socket on the first port from ``start`` to 65535 that no other socket uses.

    Raises StartupError: ``ports_exhausted`` when every port is in use, ``bind_failed`` for any other bind error.
    """
    for port in range(start, MAX_PORT + 1):
        try:
            if sys.platform in ("win32", "darwin"):
                # Windows exclusive binds and macOS SO_REUSEADDR can take loopback traffic
                # from wildcard listeners. Probe IPv4 wildcard (also conflicts with dual-stack ::).
                bind("0.0.0.0", port).close()
            sock = bind(host, port)
        except OSError as error:
            if port_in_use(error):
                continue
            raise StartupError("bind_failed", f"The backend could not use port {port} on {host}: {error.strerror or error}") from error
        try:
            sock.listen(socket.SOMAXCONN)
        except OSError as error:
            sock.close()
            raise StartupError("bind_failed", f"The backend could not listen on port {port}: {error.strerror or error}") from error
        return sock
    raise StartupError("ports_exhausted", f"Every port from {start} to {MAX_PORT} on {host} is in use.")


# -- protocol and logging ------------------------------------------------------------------------------------------------


class Reporter:
    """The host's line on stdout. stdout itself is pointed at stderr, so stray output never corrupts the protocol."""

    def __init__(self) -> None:
        self.instance: str | None = None
        try:
            descriptor = os.dup(1)
            os.dup2(2, 1)
            self._stream: TextIO | None = os.fdopen(descriptor, "w", encoding="utf-8", newline="\n")
        except OSError:
            self._stream = sys.stdout
        self._lock = threading.Lock()

    def send(self, event: str, **fields: Any) -> None:
        line = json.dumps({"event": event, "instance": self.instance, "pid": os.getpid(), **fields}, ensure_ascii=False)
        with self._lock:
            if self._stream is None:
                return
            try:
                self._stream.write(line + "\n")
                self._stream.flush()
            except (OSError, ValueError):
                log.warning("The host no longer reads the backend's reports.")


def configure_logging(folder: Path) -> Path | None:
    """Logs to stderr and to ``folder/backend.log``; the log file's path, or None when it cannot be written."""
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    formatter = logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    if sys.stderr is not None:
        console = logging.StreamHandler(sys.stderr)
        console.setFormatter(formatter)
        root.addHandler(console)
    path = folder / "backend.log"
    try:
        folder.mkdir(parents=True, exist_ok=True)
        file = logging.handlers.RotatingFileHandler(path, maxBytes=1024 * 1024, backupCount=2, encoding="utf-8")
    except OSError as error:
        log.warning("Logging to stderr only; %s could not be opened: %s", path, error)
        return None
    file.setFormatter(formatter)
    root.addHandler(file)
    return path


def take_stdin() -> Any:
    """The host's pipe, moved off fd 0. Child processes then inherit the null device as stdin, never the lifeline:
    on Windows, duplicating a pipe handle while a read on it is pending blocks, which would hang every subprocess
    started without an explicit stdin."""
    try:
        private = os.dup(0)
    except OSError:
        return None
    null = os.open(os.devnull, os.O_RDONLY)
    try:
        os.dup2(null, 0)
    finally:
        os.close(null)
    sys.stdin = open(os.devnull, encoding="utf-8")  # noqa: SIM115 - replaces the process's stdin for its lifetime
    return os.fdopen(private, "rb")


def read_handshake(stream: Any) -> dict[str, Any]:
    """The host's first stdin line, ``{"instance": ..., "credential": ...}``; empty when it is not a JSON object."""
    line = stream.readline(4097) if stream is not None else b""
    try:
        handshake = json.loads(line)
    except ValueError:
        return {}
    return handshake if isinstance(handshake, dict) else {}


def watch_lifeline(stop: Callable[[], None], stream: Any) -> threading.Thread:
    """Calls ``stop`` when stdin reaches its end: the host closed it, or the host is gone. Then ends the process if a
    graceful shutdown takes longer than the grace period."""

    def watch() -> None:
        try:
            while stream.read(4096):
                pass
        except (OSError, ValueError):
            pass
        log.info("The host closed the lifeline; shutting down.")
        stop()
        timer = threading.Timer(SHUTDOWN_GRACE_SECONDS, lambda: os._exit(0))
        timer.daemon = True
        timer.start()

    thread = threading.Thread(target=watch, name="host-lifeline", daemon=True)
    thread.start()
    return thread


# -- start-up ------------------------------------------------------------------------------------------------------------


def load_app(spec: str) -> Any:
    """``module:attribute``; the default imports the backend, which claims the per-user folder."""
    module_name, _, attribute = spec.partition(":")
    module = importlib.import_module(module_name)
    return getattr(module, attribute or "app")


def run(arguments: argparse.Namespace, reporter: Reporter, log_path: Path | None) -> int:
    import uvicorn

    from app.desktop_credential import CREDENTIAL, require_credential
    from app.mcp_channel import publish_channel, remove_channel
    from app.user_data import DataDirInUse, previous_config_dir

    def fail(reason: str, message: str) -> int:
        log.error("Start-up failed (%s): %s", reason, message)
        reporter.send("error", reason=reason, message=message, log=str(log_path) if log_path else None)
        return 1

    config_path = Path(arguments.config)
    stdin = take_stdin()
    server: uvicorn.Server | None = None

    def stop() -> None:
        if server is None:
            os._exit(0)  # still starting: nothing to shut down gracefully, and nobody is waiting for the report
        server.should_exit = True

    try:
        handshake = read_handshake(stdin)
        instance, credential = handshake.get("instance"), handshake.get("credential")
        if not isinstance(instance, str) or not INSTANCE.fullmatch(instance):
            raise StartupError("handshake_failed", "The host did not identify this launch on stdin.")
        reporter.instance = instance
        if not isinstance(credential, str) or not CREDENTIAL.fullmatch(credential):
            raise StartupError("handshake_failed", "The host did not give this launch a credential on stdin.")
        watch_lifeline(stop, stdin)
        if not os.environ.get("ENDLESS_DATA_DIR"):
            adopt_previous_config(config_path, previous_config_dir())
        sock = bind_first_free(configured_port(config_path))
        port = sock.getsockname()[1]
        log.info("Bound %s:%d", HOST, port)
        if arguments.app_dir:
            sys.path.insert(0, str(Path(arguments.app_dir).resolve()))
        try:
            mcp_token = secrets.token_hex(32)
            application = require_credential(load_app(arguments.app), credential, mcp_token=mcp_token)
        except DataDirInUse as error:
            sock.close()
            raise StartupError("already_running", f"{error} Close the other SQLStudio2 window first.") from error
        except Exception as error:
            sock.close()
            log.exception("The backend could not be loaded")
            raise StartupError("startup_failed", f"The backend could not start: {type(error).__name__}: {error}") from error
    except StartupError as error:
        return fail(error.reason, str(error))

    class DesktopServer(uvicorn.Server):
        async def shutdown(self, sockets: list[socket.socket] | None = None) -> None:
            # Uvicorn waits for active requests before it sends the lifespan shutdown event.
            cancel_calls = getattr(getattr(application, "state", None), "cancel_agent_calls", None)
            if cancel_calls is not None:
                cancel_calls()
            await super().shutdown(sockets)

    server = DesktopServer(uvicorn.Config(application, log_config=None, access_log=False, lifespan="on"))
    ready = False

    def announce() -> None:
        nonlocal ready
        saved, problem = True, None
        try:
            if save_port(config_path, port):
                log.info("Saved backend.port %d to %s", port, config_path)
        except ConfigError as error:
            saved, problem = False, str(error)
            log.error("%s", problem)
        try:
            publish_channel(port, mcp_token)
        except OSError:
            log.warning("Could not publish the MCP channel. External assistants are unavailable.")
        ready = True
        reporter.send("ready", port=port, configSaved=saved, configError=problem)

    async def serve() -> None:
        task = asyncio.create_task(server.serve(sockets=[sock]))
        while not server.started and not task.done():
            await asyncio.sleep(0.02)
        if server.started:
            announce()
        await task

    try:
        asyncio.run(serve(), loop_factory=server.config.get_loop_factory())
    except SystemExit:
        # Uvicorn exits this way when the application's lifespan start-up fails.
        if not ready:
            return fail("startup_failed", "The backend's start-up failed. See the log for details.")
        raise
    finally:
        sock.close()
        if ready:
            remove_channel(mcp_token)
    if not ready:
        return fail("startup_failed", "The backend stopped before it accepted connections. See the log for details.")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--config", required=True, help="the per-user config.json beside the host's workspace.json")
    parser.add_argument("--app", default="app.main:app", help="ASGI application as module:attribute (tests use a fixture)")
    parser.add_argument("--app-dir", help="a folder to import --app from")
    arguments = parser.parse_args(argv)
    reporter = Reporter()

    from app.user_data import user_data_dir

    log_path = configure_logging(user_data_dir() / "logs")
    return run(arguments, reporter, log_path)


if __name__ == "__main__":
    code = main()
    logging.shutdown()
    # The lifeline thread may still be blocked reading the host's pipe; interpreter finalization with such a thread
    # can crash on Windows. Everything the backend owns was closed by its lifespan shutdown.
    os._exit(code)
