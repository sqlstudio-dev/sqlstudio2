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

"""Shared page API and process checks for installed desktop applications."""

import http.client
import json
import os
import re
import socket
import subprocess
import time
import urllib.error
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import BinaryIO

PAGE_STATE = "typeof window.__ENDLESS_DESKTOP__ === 'object' ? document.readyState : 'missing bridge'"


def page_state(value: str) -> str:
    """Only log known readiness states, never inspector payloads."""
    return value if value in ("missing bridge", "loading", "interactive", "complete") else "unexpected state"


def inspector_error(error: Exception) -> str:
    if isinstance(error, urllib.error.HTTPError):
        return f"HTTP {error.code}"
    if isinstance(error, urllib.error.URLError):
        return type(error.reason).__name__
    return type(error).__name__


def report_health(config: Path) -> None:
    port = json.loads(config.read_text(encoding="utf-8"))["backend"]["port"]
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("Invalid saved port")
    print(f"Saved backend port {port}")
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        connection.request("GET", "/api/health")
        with connection.getresponse() as response:
            print(f"Unauthenticated /api/health HTTP {response.status} (expected 401)")
    finally:
        connection.close()


# Extract startup milestones and failure categories only. Free-form log text,
# traceback source lines and child process arguments can contain secrets.
LOG_EVENT = re.compile(
    r"Bound 127\.0\.0\.1:\d+|Saved backend\.port \d+|Started server process \[\d+\]|"
    r"Application startup (?:complete|failed)|Waiting for application startup|Shutting down|"
    r"The backend could not be loaded|Start-up failed \([a-z_]+\)|"
    r"^[A-Za-z]+Error:|No module named '[\w.]+'|gio launch exit=-?\d+|"
    r"gio:|bwrap|WebKit(?:Web|Network|GPU)Process|Gtk|Gdk|GLib|EGL|DMABuf|GStreamer|sandbox|"
    r"WARNING|CRITICAL|ERROR|cannot open display|Permission denied|Operation not permitted|"
    r"No such file or directory|Address already in use|failed to create|user namespace",
    re.IGNORECASE,
)


def copy_events(source: BinaryIO, destination: Path) -> None:
    source.seek(0)
    with destination.open("w", encoding="utf-8") as output:
        for line in source.read(1024 * 1024).decode(errors="replace").splitlines():
            events = LOG_EVENT.findall(line)
            if events:
                print(" ".join(events), file=output)


@contextmanager
def failure_diagnostics(config: Path, data: Path, hosts: Callable[[], list[int]],
                        backends: Callable[[], list[int]], stderr: BinaryIO | None = None) -> Iterator[None]:
    """Collect CI evidence before the display session ends, preserving the original failure."""
    try:
        yield
    except (Exception, SystemExit) as failure:
        if isinstance(failure, SystemExit) and not failure.code:
            raise
        if os.environ.get("GITHUB_ACTIONS") != "true" or not os.environ.get("GITHUB_WORKSPACE"):
            raise
        workspace = Path(os.environ["GITHUB_WORKSPACE"])

        @contextmanager
        def attempt(label: str) -> Iterator[None]:
            try:
                yield
            except Exception as error:
                print(f"{label} unavailable ({type(error).__name__})")

        if stderr is not None:
            with attempt("X11 screenshot"):
                subprocess.run(["scrot", str(workspace / "failure.png")], check=True, timeout=5)
            with attempt("Host log"):
                copy_events(stderr, workspace / "host.log")
        with attempt("Process IDs"):
            print(f"Host PIDs {hosts()}, backend PIDs {backends()}")
        with attempt("Saved port / health"):
            report_health(config)
        with attempt("Backend log"):
            with (data / "logs/backend.log").open("rb") as source:
                copy_events(source, workspace / "backend.log")
        raise


CALL = """const d = window.__ENDLESS_DESKTOP__;
const call = async (method, path, body) => { const r = await fetch(d.apiUrl + path, { method, headers: { 'Content-Type': 'application/json',
  'X-Endless-Credential': d.credential }, body: body === undefined ? undefined : JSON.stringify(body) }); return r.status === 204 ? null : r.json(); };"""


def wait(condition: Callable[[], bool], seconds: float) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if condition():
            return True
        time.sleep(0.25)
    return condition()


def can_bind(port: int) -> bool:
    """Whether a server could listen on ``port``. SO_REUSEADDR, as servers set it: on Linux, the backend's closed
    connections stay in TIME_WAIT for a minute and would otherwise block the bind."""
    try:
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", port))
        return True
    except OSError:
        return False
