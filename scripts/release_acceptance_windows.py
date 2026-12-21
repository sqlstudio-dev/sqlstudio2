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

"""Release acceptance of the installed Windows MSI (doc/release-acceptance.md).

Launches the app through its Start menu shortcut, from outside the repository, with port 8000 held by another socket.
It checks the port it saved and runs a DuckDB query through the page's API runtime. It then restarts the app to check
that page storage and database state persist, closes it normally and after a forced kill, and confirms the backend
exits each time. A temporary user environment variable and WebView2 policies (per user and, if writable, per machine) enable the
DevTools port for the shortcut launch; run it from an elevated shell.
Processes are read through PowerShell. The test connection and storage marker are removed at the end.

Run with a Python that has ``websockets`` (backend/.venv has it), with SQLStudio2 installed and not running::

    backend\\.venv\\Scripts\\python scripts\\release_acceptance_windows.py
"""

import asyncio
import ctypes
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import winreg
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from ctypes import wintypes
from pathlib import Path

import websockets

from release_acceptance import CALL, PAGE_STATE, failure_diagnostics, inspector_error, page_state, wait

SHORTCUT = Path(r"C:\ProgramData\Microsoft\Windows\Start Menu\Programs\SQLStudio2.lnk")
INSTALL = Path(r"C:\Program Files\SQLStudio2")
STATE = Path(os.environ["APPDATA"]) / "SQLStudio2"
PREVIOUS = Path(os.environ["APPDATA"]) / "EndlessControl"
DEVTOOLS = 9339
POLICY = r"Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments"
HOST = "WindowsHost.exe"
APP_USER_MODEL_ID = "com.endlesscontrol.desktop"
ENVIRONMENT_VARIABLE = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"
HWND_BROADCAST = 0xFFFF
WM_SETTINGCHANGE = 0x001A
SMTO_ABORTIFHUNG = 0x0002
APPLIED: list[str] = []
results: list[tuple[str, bool, str]] = []


class RegistryWriteError(OSError):
    """Creating a key or setting a value failed; whatever was created has been rolled back."""


def create_missing_keys(root: int, path: str, created: list[str]) -> None:
    built = ""
    for part in path.split("\\"):
        built = f"{built}\\{part}" if built else part
        try:
            with winreg.OpenKey(root, built):
                pass
        except FileNotFoundError:
            with winreg.CreateKey(root, built):
                created.append(built)


@contextmanager
def registry_value(root: int, path: str, name: str, value: str) -> Iterator[None]:
    """Sets a string value, creating missing keys, and restores the previous value or removes what it created.

    Failing to create or set raises RegistryWriteError after the rollback. A failure of the rollback itself, or of the
    restore on exit, propagates as it is: it leaves the machine changed and must not be mistaken for a denied write.
    """
    created: list[str] = []
    try:
        try:
            create_missing_keys(root, path, created)
            key_handle = winreg.OpenKey(root, path, 0, winreg.KEY_QUERY_VALUE | winreg.KEY_SET_VALUE)
        except OSError as error:
            raise RegistryWriteError(type(error).__name__) from error

        with key_handle as key:
            try:
                previous = winreg.QueryValueEx(key, name)
            except FileNotFoundError:
                previous = None
            try:
                winreg.SetValueEx(key, name, 0, winreg.REG_SZ, value)
            except OSError as error:
                raise RegistryWriteError(type(error).__name__) from error
            try:
                yield
            finally:
                if previous is None:
                    winreg.DeleteValue(key, name)
                else:
                    old, kind = previous
                    winreg.SetValueEx(key, name, 0, kind, old)
    finally:
        for built in reversed(created):
            with winreg.OpenKey(root, built) as key:
                subkeys, values, _ = winreg.QueryInfoKey(key)
            if subkeys or values:
                break
            winreg.DeleteKey(root, built)


def broadcast_environment_change() -> None:
    """Tells Explorer, which launches the shortcut, to reread the user's environment variables."""
    send = ctypes.windll.user32.SendMessageTimeoutW
    # LRESULT, WPARAM and the result are pointer-sized; the default int conversion would truncate them on 64-bit Windows.
    send.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPCWSTR, wintypes.UINT, wintypes.UINT,
                     ctypes.POINTER(ctypes.c_size_t)]
    send.restype = ctypes.c_ssize_t
    if not send(HWND_BROADCAST, WM_SETTINGCHANGE, 0, "Environment", SMTO_ABORTIFHUNG, 5000, ctypes.byref(ctypes.c_size_t())):
        print("environment change broadcast failed", flush=True)


@contextmanager
def user_environment_variable(value: str) -> Iterator[None]:
    """The variable in HKCU\\Environment, for processes Explorer starts, and in this process."""
    previous = os.environ.get(ENVIRONMENT_VARIABLE)
    os.environ[ENVIRONMENT_VARIABLE] = value
    try:
        try:
            with registry_value(winreg.HKEY_CURRENT_USER, "Environment", ENVIRONMENT_VARIABLE, value):
                broadcast_environment_change()
                yield
        finally:
            broadcast_environment_change()
    finally:
        if previous is None:
            os.environ.pop(ENVIRONMENT_VARIABLE, None)
        else:
            os.environ[ENVIRONMENT_VARIABLE] = previous


@contextmanager
def debug_port_policy() -> Iterator[None]:
    """Explorer can launch the shortcut without inheriting the test's environment, so several mechanisms are applied at once.

    The policy is set for the executable name and, as a hypothesis to test, for the app's AppUserModelID, per user and per
    machine. Each one is undone on exit, also after a failure. A hard kill leaves them behind: see
    doc/release-acceptance.md.
    """
    argument = f"--remote-debugging-port={DEVTOOLS}"
    with ExitStack() as stack:
        stack.enter_context(user_environment_variable(argument))
        APPLIED.append("user environment variable")
        for root, scope in ((winreg.HKEY_CURRENT_USER, "HKCU"), (winreg.HKEY_LOCAL_MACHINE, "HKLM")):
            for name, label in ((HOST, "WindowsHost.exe"), (APP_USER_MODEL_ID, "AppUserModelID")):
                try:
                    stack.enter_context(registry_value(root, POLICY, name, argument))
                except RegistryWriteError as error:
                    # Only a denied write to the machine hive is expected from a non-elevated shell.
                    if root != winreg.HKEY_LOCAL_MACHINE:
                        raise
                    print(f"{scope} policy {label} not applied: {error}", flush=True)
                else:
                    APPLIED.append(f"{scope} policy {label}")
        yield


def record(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, ok, detail))
    print(("PASS " if ok else "FAIL ") + name + (f" - {detail}" if detail else ""), flush=True)


def powershell(command: str) -> str:
    return subprocess.run(["powershell", "-NoProfile", "-Command", command], capture_output=True, text=True).stdout.strip()


def host_ids() -> list[int]:
    out = powershell(f"Get-Process WindowsHost -ErrorAction SilentlyContinue | Where-Object Path -eq '{INSTALL / HOST}' | "
                     "Select-Object -ExpandProperty Id")
    return [int(x) for x in out.split()]


def backend_ids() -> list[int]:
    out = powershell("Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object CommandLine -like "
                     f"'*{INSTALL}*desktop_backend.py*' | Select-Object -ExpandProperty ProcessId")
    return [int(x) for x in out.split()]


def webview_debug_flag() -> tuple[int, int] | None:
    """Counts the msedgewebview2.exe processes descended from the installed host and those with the DevTools argument.

    The argument must be a whole command-line token. Returns None if the process lookup failed. Never returns command lines.
    """
    token = re.escape(f"--remote-debugging-port={DEVTOOLS}")
    out = powershell("$ErrorActionPreference = 'Stop'; "
                     "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | ForEach-Object { "
                     "[pscustomobject]@{Id = $_.ProcessId; Parent = $_.ParentProcessId; Name = $_.Name; "
                     f"Host = ($_.ExecutablePath -eq '{INSTALL / HOST}'); "
                     f"Flag = ($_.CommandLine -match '(^|\\s)\\x22?{token}\\x22?(\\s|$)') }})")
    try:
        entries = json.loads(out)
        if isinstance(entries, dict):
            entries = [entries]
        processes = {int(e["Id"]): e for e in entries}
    except (ValueError, KeyError, TypeError):
        return None

    def under_host(entry: dict) -> bool:
        seen: set[int] = set()
        while entry["Parent"] in processes and entry["Parent"] not in seen:
            seen.add(entry["Parent"])
            entry = processes[entry["Parent"]]
            if entry["Host"]:
                return True
        return False

    webviews = [e for e in processes.values() if str(e["Name"]).lower() == "msedgewebview2.exe" and under_host(e)]
    return len(webviews), sum(bool(e["Flag"]) for e in webviews)


def report_debug_flag(final: bool = False) -> bool:
    """Logs which mechanisms were applied and whether the installed host's WebView2 processes got the flag.

    Reports as soon as such processes exist; with ``final`` it also reports a failed lookup or no processes. Returns
    whether it logged.
    """
    applied = f"DevTools flag mechanisms applied: {', '.join(APPLIED) or 'none'}; "
    counts = webview_debug_flag()
    if counts is None:
        if final:
            print(applied + "process lookup failed", flush=True)
        return final
    total, flagged = counts
    if total:
        print(applied + f"installed host's msedgewebview2.exe processes: {total}, debug flag present: {bool(flagged)}", flush=True)
    elif final:
        print(applied + "no msedgewebview2.exe process under the installed host", flush=True)
    return bool(total) or final


def can_bind(port: int) -> bool:
    try:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", port))
        return True
    except OSError:
        return False


def launch() -> str:
    """Opens the Start menu shortcut, as the Start menu does; returns the page's DevTools socket once configured."""
    os.startfile(str(SHORTCUT))
    print(f"Start menu shortcut opened, waiting for WebView2 DevTools on {DEVTOOLS}", flush=True)
    previous = ""
    reported = False
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        stage = "DevTools /json/list"
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{DEVTOOLS}/json/list", timeout=2) as response:
                pages = json.load(response)
                stage += f" HTTP {response.status}, {len(pages)} targets"
            page = next((p for p in pages if p.get("type") == "page" and p["url"].startswith("https://appassets.example/")), None)
            if page:
                stage += ", appassets page, WebSocket evaluation"
                state = page_state(evaluate(page["webSocketDebuggerUrl"], PAGE_STATE))
                stage += f": {state}"
                if state == "complete":
                    print(stage, flush=True)
                    if not reported:
                        report_debug_flag(final=True)
                    return page["webSocketDebuggerUrl"]
            else:
                stage += ", no appassets page"
        except OSError as error:
            stage += f": {inspector_error(error)}"
        if stage != previous:
            print(stage, flush=True)
            previous = stage
        if not reported:
            reported = report_debug_flag()
        time.sleep(0.5)
    if not reported:
        report_debug_flag(final=True)
    raise SystemExit("the installed app's page did not load")


def evaluate(socket_url: str, expression: str) -> str:
    async def run() -> str:
        async with websockets.connect(socket_url, max_size=None) as ws:
            await ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate",
                                      "params": {"expression": expression, "awaitPromise": True, "returnByValue": True}}))
            while True:
                message = json.loads(await ws.recv())
                if message.get("id") == 1:
                    if "exceptionDetails" in message["result"]:
                        raise RuntimeError("WebView2 page evaluation failed")
                    return str(message["result"]["result"].get("value"))
    return asyncio.run(run())


def close(page_hosts: list[int], how: str, port: int) -> None:
    backends = backend_ids()
    if how == "close":
        powershell(f"(Get-Process -Id {page_hosts[0]}).CloseMainWindow() | Out-Null")
    else:
        powershell(f"Stop-Process -Id {page_hosts[0]} -Force")
    exited = wait(lambda: not host_ids(), 30)
    released = wait(lambda: not any(pid in backend_ids() for pid in backends) and can_bind(port), 30)
    record(f"{how}: host exits, its backend exits and port {port} is released", exited and released,
           f"backends before {backends}, after {backend_ids()}")


def main() -> None:
    os.chdir(tempfile.gettempdir())
    scratch = Path(tempfile.mkdtemp(prefix="sqlstudio2 acceptance "))
    print(f"OS: {powershell('(Get-CimInstance Win32_OperatingSystem).Caption + \" \" + (Get-CimInstance Win32_OperatingSystem).Version')}, "
          f"arch: {os.environ.get('PROCESSOR_ARCHITECTURE')}; state folder existed before: {STATE.exists()}; "
          f"earlier folder exists: {PREVIOUS.exists()}")
    if host_ids():
        raise SystemExit("SQLStudio2 is already running; close it first")

    occupant = None
    if can_bind(8000):
        occupant = socket.socket()
        occupant.bind(("127.0.0.1", 8000))
        occupant.listen()
    record("default port 8000 is occupied by another program during the run", not can_bind(8000))

    # 1. First launch through the Start menu, with 8000 occupied.
    page = launch()
    hosts = host_ids()
    desktop = json.loads(evaluate(page, "JSON.stringify({ origin: location.origin, apiUrl: window.__ENDLESS_DESKTOP__.apiUrl })"))
    port = int(desktop["apiUrl"].rsplit(":", 1)[1])
    record("launched through the Start menu shortcut, page origin", desktop["origin"] == "https://appassets.example", str(desktop))
    record("backend moved past the occupied default port", port != 8000, f"port {port}")
    saved = json.loads((STATE / "config.json").read_text(encoding="utf-8"))["backend"]["port"]
    record("the port in use is saved to %APPDATA%\\SQLStudio2\\config.json", saved == port, f"saved {saved}")

    database = scratch / "acceptance fixture.duckdb"
    query = evaluate(page, f"""(async () => {{ {CALL}
      const connection = await call('POST', '/api/connections', {{ name: 'Acceptance (temporary)', type: 'duckdb', host: 'localhost', port: 0,
        database: {json.dumps(str(database))} }});
      const session = await call('POST', '/api/sessions', {{ connectionId: connection.id }});
      await call('POST', '/api/sessions/' + session.sessionId + '/execute', {{ sql: 'create table answers as select 42 as answer' }});
      const result = await call('POST', '/api/sessions/' + session.sessionId + '/execute', {{ sql: 'select answer from answers' }});
      await call('DELETE', '/api/sessions/' + session.sessionId);
      localStorage.setItem('sqlstudio2.acceptance', 'kept');
      return JSON.stringify({{ id: connection.id, result }}); }})()""")
    query = json.loads(query)
    record("a DuckDB query through the page's API runtime returns 42", "42" in json.dumps(query["result"]), json.dumps(query["result"])[:200])

    plugins = json.loads(evaluate(page, f"(async () => {{ {CALL} return JSON.stringify(await call('GET', '/api/plugins')); }})()"))
    for plugin in sorted(plugins, key=lambda item: item["id"]):
        print(f"  connector {plugin['id']}: {'available' if plugin['available'] else 'unavailable: ' + str(plugin.get('unavailableReason'))}")
    record("connectors are discovered", len(plugins) >= 15, f"{len(plugins)} connectors")

    close(hosts, "close", port)

    # 2. Restart: editor and database state persist; then force the host down.
    page = launch()
    hosts = host_ids()
    again = int(evaluate(page, "window.__ENDLESS_DESKTOP__.apiUrl").rsplit(":", 1)[1])
    record("restart reuses the saved port", again == port, f"port {again}")
    marker = evaluate(page, "localStorage.getItem('sqlstudio2.acceptance')")
    record("page storage persists across restarts", marker == "kept", marker)
    persisted = json.loads(evaluate(page, f"""(async () => {{ {CALL}
      const connections = await call('GET', '/api/connections');
      const session = await call('POST', '/api/sessions', {{ connectionId: {json.dumps(query['id'])} }});
      const result = await call('POST', '/api/sessions/' + session.sessionId + '/execute', {{ sql: 'select answer from answers' }});
      await call('DELETE', '/api/sessions/' + session.sessionId);
      return JSON.stringify({{ listed: connections.some((c) => c.id === {json.dumps(query['id'])}), result }}); }})()"""))
    record("database state persists across restarts (connection and table)", persisted["listed"] and "42" in json.dumps(persisted["result"]))
    shown = wait(lambda: "Acceptance (temporary)" in evaluate(page, "document.body.innerText"), 20)
    record("the React UI lists the saved connection", shown)
    close(hosts, "forced termination", again)

    # 3. Clean up: remove the test connection and marker.
    page = launch()
    hosts = host_ids()
    evaluate(page, f"(async () => {{ {CALL} await call('DELETE', '/api/connections/' + {json.dumps(query['id'])}); "
                   "localStorage.removeItem('sqlstudio2.acceptance'); return 'ok'; })()")
    close(hosts, "close after clean-up", again)
    if occupant:
        occupant.close()

    failed = [name for name, ok, _ in results if not ok]
    print(f"\n{len(results) - len(failed)} passed, {len(failed)} failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    with failure_diagnostics(STATE / "config.json", STATE, host_ids, backend_ids), debug_port_policy():
        main()
