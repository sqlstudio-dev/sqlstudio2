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

"""Check an installed SQLStudio2.app using Launch Services and its private backend.

Run with Python 3.12+ and SQLStudio2 closed. The first launch uses a temporary
copy of the packaged page with a query probe. Only the result and port leave
WebKit. The second launch loads the unmodified bundle.
"""

import argparse
import json
import os
import platform
import shutil
import signal
import socket
import subprocess
import tempfile
import urllib.error
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from uuid import uuid4

if __package__:
    from .release_acceptance import CALL, can_bind, wait
else:
    from release_acceptance import CALL, can_bind, wait

CONFIG = Path.home() / "Library/Application Support/SQLStudio2/config.json"


@contextmanager
def temporary_config(config: Path) -> Iterator[None]:
    """Start with the default port and restore the original file, including its permissions."""
    backup = config.with_name(f".{config.name}.{uuid4().hex}")
    try:
        config.rename(backup)
    except FileNotFoundError:
        backup = None
    try:
        yield
    finally:
        if backup is None:
            config.unlink(missing_ok=True)
        else:
            backup.replace(config)


def saved_port(config: object) -> int:
    backend = config.get("backend") if isinstance(config, dict) else None
    port = backend.get("port") if isinstance(backend, dict) else None
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535 or port == 8000:
        raise ValueError("Expected a saved backend port other than 8000")
    return port


def app_processes(app: Path, listing: str) -> tuple[list[int], list[int]]:
    """Match the exact installed host and launcher, including paths with spaces."""
    executable = str(app / "Contents/MacOS/endless-control-mac")
    launcher = f" -I {app}/Contents/Resources/backend/desktop_backend.py --config "
    hosts, backends = [], []
    for line in listing.splitlines():
        fields = line.split(maxsplit=1)
        if len(fields) != 2:
            continue
        pid, command = fields
        if command == executable or command.startswith(executable + " "):
            hosts.append(int(pid))
        elif launcher in command:
            backends.append(int(pid))
    return hosts, backends


def processes(app: Path) -> tuple[list[int], list[int]]:
    listing = subprocess.run(
        ["ps", "-axww", "-o", "pid=,command="], check=True, capture_output=True, text=True, timeout=5
    )
    return app_processes(app, listing.stdout)


def ready(app: Path) -> bool:
    hosts, backends = processes(app)
    if len(hosts) != 1 or len(backends) != 1:
        return False
    try:
        port = saved_port(json.loads(CONFIG.read_text(encoding="utf-8")))
        # Even /health requires the per-launch credential. Only the page has it.
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=1):
            raise RuntimeError("Backend accepted a request without the launch credential")
    except urllib.error.HTTPError as error:
        with error:
            return error.code == 401
    except (OSError, ValueError):
        return False


def query_page(web: Path, database: Path, callback: int) -> None:
    # Use the host's supported web root override without changing the signed app.
    probe = """
<script>
(async () => {
    __CALL__
    const connection = await call('POST', '/api/connections', {
        name: 'Acceptance (temporary)', type: 'duckdb', host: 'localhost', port: 0, database: __DATABASE__
    });
    try {
        const session = await call('POST', '/api/sessions', {connectionId: connection.id});
        const path = '/api/sessions/' + session.sessionId;
        try {
            const result = await call('POST', path + '/execute', {sql: 'select 40 + 2 as answer'});
            if (JSON.stringify(result.rows) !== '[[42]]') throw Error();
            return new URL(d.apiUrl).port;
        } finally {
            await call('DELETE', path);
        }
    } finally {
        await call('DELETE', '/api/connections/' + connection.id);
    }
})().catch(() => 'failed').then(value =>
    fetch('http://127.0.0.1:__CALLBACK__/' + value, {mode: 'no-cors'}));
</script>
"""
    probe = probe.replace("__CALL__", CALL).replace("__CALLBACK__", str(callback))
    with (web / "index.html").open("a", encoding="utf-8") as page:
        page.write(probe.replace("__DATABASE__", json.dumps(str(database)).replace("<", "\\u003c")))


def check_launch(app: Path, scratch: Path, *, kill: bool) -> int:
    result: list[str] = []

    class Report(BaseHTTPRequestHandler):
        timeout = 5

        def do_GET(self) -> None:
            result.append(self.path)
            self.send_response_only(204)
            self.end_headers()

    with HTTPServer(("127.0.0.1", 0), Report) as server:
        args = ["open"]
        if not kill:
            web = scratch / "web"
            shutil.copytree(app / "Contents/Resources/web/dist", web)
            query_page(web, scratch / "fixture.duckdb", server.server_port)
            args.extend(["--env", f"ENDLESS_CONTROL_WEB_ROOT={web}"])
        args.extend(["--env", f"ENDLESS_DATA_DIR={scratch / 'state'}", str(app)])
        # Launch Services inherits the caller's environment. Ignore development
        # overrides so that both launches use the installed runtime and backend.
        environment = {key: value for key, value in os.environ.items() if not key.startswith("ENDLESS_")}
        subprocess.run(args, cwd=scratch, env=environment, check=True, timeout=15)
        if not wait(lambda: ready(app), 90):
            raise RuntimeError("Private backend did not become ready on a saved fallback port")
        port = saved_port(json.loads(CONFIG.read_text(encoding="utf-8")))
        (host,), (backend,) = processes(app)
        print(f"PASS host {host}, private backend {backend}, saved port {port}", flush=True)
        if kill:
            os.kill(host, signal.SIGKILL)
        else:
            server.timeout = 60
            server.handle_request()
            if result != [f"/{port}"]:
                raise RuntimeError("DuckDB query failed or page used a different port")
            print("PASS DuckDB returned 42 through the installed app", flush=True)
            # Ask AppKit to quit the exact process, without UI scripting or focus.
            subprocess.run(
                [
                    "osascript", "-l", "JavaScript", "-e", "ObjC.import('AppKit')",
                    "-e", f"$.NSRunningApplication.runningApplicationWithProcessIdentifier({host}).terminate",
                ],
                stdout=subprocess.DEVNULL,
                check=True,
                timeout=10,
            )
        if not wait(lambda: processes(app) == ([], []) and can_bind(port), 30):
            raise RuntimeError(f"Host or backend still running or port {port} still occupied")
        print(f"PASS {'SIGKILL' if kill else 'normal quit'} released both processes and port {port}")
        return port


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path, nargs="?", default=Path("/Applications/SQLStudio2.app"))
    app = parser.parse_args().app.resolve(strict=True)
    print(f"macOS {platform.mac_ver()[0]} {platform.machine()}, {app}")
    if processes(app) != ([], []):
        raise SystemExit("Close SQLStudio2 before running acceptance")
    with (
        socket.socket() as occupant,
        tempfile.TemporaryDirectory(prefix="sqlstudio2 acceptance ") as temp,
        temporary_config(CONFIG),
    ):
        occupant.bind(("127.0.0.1", 8000))
        occupant.listen()
        print("PASS holding port 8000")
        try:
            port = check_launch(app, Path(temp), kill=False)
            if check_launch(app, Path(temp), kill=True) != port:
                raise RuntimeError("Relaunch did not reuse the saved port")
            print("PASS restart reused the saved port")
        finally:
            for pid in processes(app)[0]:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if not wait(lambda: processes(app) == ([], []), 30):
                raise RuntimeError("SQLStudio2 processes still running during cleanup")


if __name__ == "__main__":
    main()
