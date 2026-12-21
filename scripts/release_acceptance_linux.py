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


"""Release acceptance of the installed Linux package (doc/release-acceptance.md).

Launches the app through its desktop entry (``gio launch``, as an application launcher does), from outside the
repository, with port 8000 held by another socket. It checks the port it saved and runs a DuckDB query through the
page's API runtime. It then checks that a second launch reuses the running app, restarts the app to check that page
storage and database state persist, closes the window normally and kills the host with SIGKILL, and confirms the
backend exits each time. The test connection and storage marker are removed at the end.

The page is read through WebKitGTK's remote inspector (WEBKIT_INSPECTOR_HTTP_SERVER, inherited through the launch).
The host runs on X11 (XWayland under Wayland) so the script can close its window with WM_DELETE_WINDOW, as the window's
close button does.

Run with a Python that has ``websockets`` (backend/.venv has it), with sqlstudio2 installed and not running::

    backend/.venv/bin/python scripts/release_acceptance_linux.py [--snapshot page.png]
"""

import argparse
import asyncio
import base64
import ctypes
import ctypes.util
import json
import os
import platform
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import BinaryIO

import websockets

from release_acceptance import CALL, PAGE_STATE, can_bind, failure_diagnostics, inspector_error, page_state, wait

DESKTOP_ENTRY = Path("/usr/share/applications/com.endlesscontrol.desktop.desktop")
INSTALL = Path("/opt/sqlstudio2")
HOST = INSTALL / "endless-control"
CONFIG_HOME = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
CONFIG = CONFIG_HOME / "sqlstudio2" / "config.json"
DATA = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "sqlstudio2"
INSPECTOR = "127.0.0.1:9339"
ORIGIN = "sqlstudio://app"
results: list[tuple[str, bool, str]] = []


def record(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, ok, detail))
    print(("PASS " if ok else "FAIL ") + name + (f" - {detail}" if detail else ""), flush=True)


def command_lines() -> dict[int, list[str]]:
    lines = {}
    for entry in Path("/proc").iterdir():
        if entry.name.isdigit():
            try:
                arguments = (entry / "cmdline").read_bytes().split(b"\0")
            except OSError:
                continue
            lines[int(entry.name)] = [argument.decode(errors="replace") for argument in arguments if argument]
    return lines


def host_ids() -> list[int]:
    return sorted(pid for pid, line in command_lines().items() if line and line[0] == str(HOST))


def backend_ids() -> list[int]:
    return sorted(pid for pid, line in command_lines().items()
                  if any(argument.endswith("desktop_backend.py") and argument.startswith(str(INSTALL)) for argument in line))


class Page:
    """The app's page through WebKit's remote inspector protocol: commands go to the page target inside the WebPage
    connection, and a promise is awaited with Runtime.awaitPromise."""

    def __init__(self, socket_path: str) -> None:
        self.url = f"ws://{INSPECTOR}{socket_path}"
        self.next_id = 0

    async def _session(self, calls: Callable) -> object:
        async with websockets.connect(self.url, max_size=None) as ws:
            target = None
            while target is None:
                message = json.loads(await asyncio.wait_for(ws.recv(), 10))
                if message.get("method") == "Target.targetCreated" and message["params"]["targetInfo"]["type"] == "page":
                    target = message["params"]["targetInfo"]["targetId"]

            async def send(method: str, params: dict) -> dict:
                self.next_id += 1
                inner = {"id": self.next_id, "method": method, "params": params}
                await ws.send(json.dumps({"id": self.next_id, "method": "Target.sendMessageToTarget",
                                          "params": {"targetId": target, "message": json.dumps(inner)}}))
                while True:
                    message = json.loads(await asyncio.wait_for(ws.recv(), 60))
                    if message.get("method") == "Target.dispatchMessageFromTarget":
                        reply = json.loads(message["params"]["message"])
                        if reply.get("id") == inner["id"]:
                            if "error" in reply:
                                raise RuntimeError("WebKit inspector command failed")
                            return reply["result"]
            return await calls(send)

    def evaluate(self, expression: str) -> str:
        async def calls(send: Callable) -> str:
            reply = await send("Runtime.evaluate", {"expression": expression, "returnByValue": False})
            value = reply["result"]
            if not reply.get("wasThrown") and value.get("className") == "Promise":
                reply = await send("Runtime.awaitPromise", {"promiseObjectId": value["objectId"], "returnByValue": True})
                value = reply["result"]
            elif not reply.get("wasThrown") and "objectId" in value:
                raise RuntimeError("WebKit returned an object instead of a value")
            if reply.get("wasThrown"):
                raise RuntimeError("WebKit page evaluation failed")
            return str(value.get("value"))
        return asyncio.run(self._session(calls))

    def snapshot(self, path: Path) -> None:
        async def calls(send: Callable) -> str:
            size = await send("Runtime.evaluate", {"expression": "innerWidth + 'x' + innerHeight", "returnByValue": True})
            width, height = (int(part) for part in size["result"]["value"].split("x"))
            shot = await send("Page.snapshotRect", {"x": 0, "y": 0, "width": width, "height": height, "coordinateSystem": "Viewport"})
            return shot["dataURL"]
        data_url = asyncio.run(self._session(calls))
        path.write_bytes(base64.b64decode(data_url.split(",", 1)[1]))


def launch(environment: dict[str, str], stderr: BinaryIO) -> Page:
    """Opens the desktop entry, as an application launcher does; returns the page once its desktop runtime is set."""
    launcher = subprocess.Popen(["gio", "launch", str(DESKTOP_ENTRY)], env=environment, cwd=tempfile.gettempdir(),
                                stdout=subprocess.DEVNULL, stderr=stderr, start_new_session=True)
    print(f"gio launch PID {launcher.pid}, waiting for WebKit inspector on {INSPECTOR}", flush=True)
    previous = ""
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        if launcher.returncode is None and launcher.poll() is not None:
            stderr.write(f"gio launch exit={launcher.returncode}\n".encode())
        stage = f"gio launch exit={launcher.returncode}, inspector /"
        try:
            with urllib.request.urlopen(f"http://{INSPECTOR}/", timeout=2) as response:
                listing = response.read().decode()
                stage += f" HTTP {response.status}"
            targets = re.findall(r'class="targeturl">([^<]*)</div>.*?ws=[^/]*(/socket/\d+/\d+/WebPage)', listing)
            stage += f", {listing.count('targeturl')} target markers, {len(targets)} parsed"
            for url, path in targets:
                if url.startswith(ORIGIN + "/"):
                    page = Page(path)
                    stage += ", sqlstudio page, WebSocket evaluation"
                    state = page_state(page.evaluate(PAGE_STATE))
                    stage += f": {state}"
                    if state == "complete":
                        print(stage, flush=True)
                        return page
        except (OSError, RuntimeError, TimeoutError, websockets.WebSocketException) as error:
            stage += f": {inspector_error(error)}"
        if stage != previous:
            print(stage, flush=True)
            previous = stage
        time.sleep(0.5)
    raise SystemExit("the installed app's page did not load")


class X11:
    """Just enough Xlib to send WM_DELETE_WINDOW to a process's windows."""

    class ClientMessage(ctypes.Structure):
        _fields_ = [("type", ctypes.c_int), ("serial", ctypes.c_ulong), ("send_event", ctypes.c_int),
                    ("display", ctypes.c_void_p), ("window", ctypes.c_ulong), ("message_type", ctypes.c_ulong),
                    ("format", ctypes.c_int), ("data", ctypes.c_long * 5)]

    def __init__(self) -> None:
        library = ctypes.util.find_library("X11")
        if not library:
            raise SystemExit("libX11 is needed to close the window")
        x = self.x = ctypes.CDLL(library)
        x.XOpenDisplay.restype = ctypes.c_void_p
        x.XOpenDisplay.argtypes = [ctypes.c_char_p]
        x.XDefaultRootWindow.restype = ctypes.c_ulong
        x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        x.XInternAtom.restype = ctypes.c_ulong
        x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        x.XQueryTree.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong),
                                 ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)), ctypes.POINTER(ctypes.c_uint)]
        x.XGetWindowProperty.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long, ctypes.c_int,
                                         ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int),
                                         ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong),
                                         ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong))]
        x.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]
        x.XFree.argtypes = [ctypes.c_void_p]
        x.XFlush.argtypes = [ctypes.c_void_p]
        x.XCloseDisplay.argtypes = [ctypes.c_void_p]

    def _cardinals(self, display: int, window: int, atom: int) -> list[int]:
        actual_type, actual_format = ctypes.c_ulong(), ctypes.c_int()
        count, remaining = ctypes.c_ulong(), ctypes.c_ulong()
        data = ctypes.POINTER(ctypes.c_ulong)()
        if self.x.XGetWindowProperty(display, window, atom, 0, 64, 0, 0, ctypes.byref(actual_type), ctypes.byref(actual_format),
                                     ctypes.byref(count), ctypes.byref(remaining), ctypes.byref(data)) != 0 or not data:
            return []
        try:
            return [data[index] for index in range(count.value)] if actual_format.value == 32 else []
        finally:
            self.x.XFree(data)

    def close_windows(self, pid: int) -> int:
        """Sends WM_DELETE_WINDOW to every window of ``pid`` that accepts it; returns how many got it."""
        x = self.x
        display = x.XOpenDisplay(None)
        if not display:
            raise SystemExit("cannot open the X display; is DISPLAY set?")
        try:
            pid_atom = x.XInternAtom(display, b"_NET_WM_PID", 0)
            protocols = x.XInternAtom(display, b"WM_PROTOCOLS", 0)
            delete = x.XInternAtom(display, b"WM_DELETE_WINDOW", 0)
            pending, sent = [x.XDefaultRootWindow(display)], 0
            while pending:
                window = pending.pop()
                root, parent = ctypes.c_ulong(), ctypes.c_ulong()
                children, count = ctypes.POINTER(ctypes.c_ulong)(), ctypes.c_uint()
                if x.XQueryTree(display, window, ctypes.byref(root), ctypes.byref(parent), ctypes.byref(children), ctypes.byref(count)):
                    pending.extend(children[index] for index in range(count.value))
                    if children:
                        x.XFree(children)
                if self._cardinals(display, window, pid_atom) == [pid] and delete in self._cardinals(display, window, protocols):
                    event = (ctypes.c_long * 24)()
                    message = X11.ClientMessage.from_buffer(event)
                    message.type, message.window, message.message_type, message.format = 33, window, protocols, 32  # ClientMessage
                    message.data[0], message.data[1] = delete, 0  # CurrentTime
                    x.XSendEvent(display, window, 0, 0, ctypes.byref(event))
                    sent += 1
            x.XFlush(display)
            return sent
        finally:
            x.XCloseDisplay(display)


def close(how: str, port: int, kill: bool = False) -> None:
    hosts, backends = host_ids(), backend_ids()
    if not kill:
        sent = X11().close_windows(hosts[0])
        detail = f"WM_DELETE_WINDOW sent to {sent} window(s); "
    else:
        os.kill(hosts[0], signal.SIGKILL)
        detail = "SIGKILL; "
    exited = wait(lambda: not host_ids(), 30)
    released = wait(lambda: not any(pid in backend_ids() for pid in backends) and can_bind(port), 30)
    record(f"{how}: host exits, its backend exits and port {port} is released", exited and released,
           detail + f"hosts before {hosts}, after {host_ids()}; backends before {backends}, after {backend_ids()}")


def os_name() -> str:
    try:
        release = dict(line.split("=", 1) for line in Path("/etc/os-release").read_text(encoding="utf-8").splitlines() if "=" in line)
        name = release.get("PRETTY_NAME", "Linux").strip('"')
    except OSError:
        name = "Linux"
    wsl = " (WSL)" if "microsoft" in platform.release().lower() else ""
    return f"{name}{wsl}, kernel {platform.release()}, arch {platform.machine()}"


def main(stderr: BinaryIO) -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--snapshot", type=Path, help="save a PNG of the page after the first query")
    arguments = parser.parse_args()

    environment = dict(os.environ, WEBKIT_INSPECTOR_HTTP_SERVER=INSPECTOR, GDK_BACKEND="x11")
    os.chdir(tempfile.gettempdir())
    scratch = Path(tempfile.mkdtemp(prefix="sqlstudio2 acceptance "))
    print(f"OS: {os_name()}; config existed before: {CONFIG.exists()}")
    if not DESKTOP_ENTRY.is_file() or not HOST.is_file():
        raise SystemExit("sqlstudio2 is not installed")
    if host_ids():
        raise SystemExit("sqlstudio2 is already running; close it first")

    occupant = None
    if can_bind(8000):
        occupant = socket.socket()
        occupant.bind(("127.0.0.1", 8000))
        occupant.listen()
    record("default port 8000 is occupied by another program during the run", not can_bind(8000))

    # 1. First launch through the desktop entry, with 8000 occupied.
    page = launch(environment, stderr)
    desktop = json.loads(page.evaluate("JSON.stringify({ origin: location.origin, href: location.href, apiUrl: window.__ENDLESS_DESKTOP__.apiUrl })"))
    port = int(desktop["apiUrl"].rsplit(":", 1)[1])
    # WebKit reports an opaque origin ("null") for a custom scheme; the page address shows where it came from.
    record("launched through the desktop entry, page address", desktop["href"].startswith(ORIGIN + "/"), str(desktop))
    record("backend moved past the occupied default port", port != 8000, f"port {port}")
    saved = json.loads(CONFIG.read_text(encoding="utf-8"))["backend"]["port"]
    record(f"the port in use is saved to {CONFIG}", saved == port, f"saved {saved}")

    database = scratch / "acceptance fixture.duckdb"
    query = json.loads(page.evaluate(f"""(async () => {{ {CALL}
      const connection = await call('POST', '/api/connections', {{ name: 'Acceptance (temporary)', type: 'duckdb', host: 'localhost', port: 0,
        database: {json.dumps(str(database))} }});
      const session = await call('POST', '/api/sessions', {{ connectionId: connection.id }});
      await call('POST', '/api/sessions/' + session.sessionId + '/execute', {{ sql: 'create table answers as select 42 as answer' }});
      const result = await call('POST', '/api/sessions/' + session.sessionId + '/execute', {{ sql: 'select answer from answers' }});
      await call('DELETE', '/api/sessions/' + session.sessionId);
      localStorage.setItem('sqlstudio2.acceptance', 'kept');
      return JSON.stringify({{ id: connection.id, result }}); }})()"""))
    record("a DuckDB query through the page's API runtime returns 42", "42" in json.dumps(query["result"]), json.dumps(query["result"])[:200])
    unauthorized = page.evaluate("fetch(window.__ENDLESS_DESKTOP__.apiUrl + '/api/connections').then((r) => String(r.status))")
    record("an API call without the launch credential is refused", unauthorized in ("401", "403"), f"status {unauthorized}")

    plugins = json.loads(page.evaluate(f"(async () => {{ {CALL} return JSON.stringify(await call('GET', '/api/plugins')); }})()"))
    for plugin in sorted(plugins, key=lambda item: item["id"]):
        print(f"  connector {plugin['id']}: {'available' if plugin['available'] else 'unavailable: ' + str(plugin.get('unavailableReason'))}")
    record("connectors are discovered", len(plugins) >= 15, f"{len(plugins)} connectors")
    if arguments.snapshot:
        page.snapshot(arguments.snapshot)
        print(f"  page snapshot: {arguments.snapshot}")

    # A second launch reuses the running app: no second host stays and no second backend starts.
    hosts, backends = host_ids(), backend_ids()
    second = subprocess.run(["gio", "launch", str(DESKTOP_ENTRY)], env=environment, cwd=tempfile.gettempdir(),
                            stdout=subprocess.DEVNULL, stderr=stderr, timeout=60)
    print(f"Second gio launch exit={second.returncode}")
    time.sleep(5)
    record("a second launch reuses the running app", host_ids() == hosts and backend_ids() == backends and
           page.evaluate("window.__ENDLESS_DESKTOP__.apiUrl") == desktop["apiUrl"], f"hosts {host_ids()}, backends {backend_ids()}")

    close("close", port)

    # 2. Restart: editor and database state persist; then kill the host.
    page = launch(environment, stderr)
    again = int(page.evaluate("window.__ENDLESS_DESKTOP__.apiUrl").rsplit(":", 1)[1])
    record("restart reuses the saved port", again == port, f"port {again}")
    marker = page.evaluate("localStorage.getItem('sqlstudio2.acceptance')")
    record("page storage persists across restarts", marker == "kept", marker)
    persisted = json.loads(page.evaluate(f"""(async () => {{ {CALL}
      const connections = await call('GET', '/api/connections');
      const session = await call('POST', '/api/sessions', {{ connectionId: {json.dumps(query['id'])} }});
      const result = await call('POST', '/api/sessions/' + session.sessionId + '/execute', {{ sql: 'select answer from answers' }});
      await call('DELETE', '/api/sessions/' + session.sessionId);
      return JSON.stringify({{ listed: connections.some((c) => c.id === {json.dumps(query['id'])}), result }}); }})()"""))
    record("database state persists across restarts (connection and table)", persisted["listed"] and "42" in json.dumps(persisted["result"]))
    shown = wait(lambda: "Acceptance (temporary)" in page.evaluate("document.body.innerText"), 20)
    record("the React UI lists the saved connection", shown)
    close("forced termination", again, kill=True)

    # 3. Clean up: remove the test connection and marker.
    page = launch(environment, stderr)
    page.evaluate(f"(async () => {{ {CALL} await call('DELETE', '/api/connections/' + {json.dumps(query['id'])}); "
                  "localStorage.removeItem('sqlstudio2.acceptance'); return 'ok'; })()")
    close("close after clean-up", again)
    if occupant:
        occupant.close()

    failed = [name for name, ok, _ in results if not ok]
    print(f"\n{len(results) - len(failed)} passed, {len(failed)} failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    with (
        tempfile.TemporaryFile(mode="a+b", buffering=0) as stderr,
        failure_diagnostics(CONFIG, DATA, host_ids, backend_ids, stderr),
    ):
        main(stderr)
