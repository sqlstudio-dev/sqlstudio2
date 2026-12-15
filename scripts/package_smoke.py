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

"""Smoke test of a staged release package, run by build.ps1 -Target Package with the package's own interpreter.

Run it as ``<runtime python> -I package_smoke.py <application folder> <scratch folder>``. It checks, from a working
directory outside the package and with per-user state in a folder whose name contains spaces:

* the interpreter is the bundled one and isolated from the user's site-packages;
* every ``*_connector.py`` is discovered and every connector whose driver is bundled can import it;
* the API starts, answers ``/api/health``, the modeling and migration homes, and runs a DuckDB query;
* the assistant helper starts on the same interpreter and answers a request.

Connectors that need a separately installed component are reported, not failed (see doc/packaging.md).
"""

import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

#: Connectors whose driver needs something outside the package: what to install.
EXTERNAL_PREREQUISITES = {
    "h2": "a Java runtime (JVM) and the H2 JAR (H2_JAR)",
    "access": "the Microsoft Access Database Engine ODBC driver (Windows only)",
}


def fail(message: str) -> None:
    print(f"FAIL: {message}", file=sys.stderr)
    raise SystemExit(1)


def request(base: str, method: str, path: str, body: object | None = None) -> object:
    data = None if body is None else json.dumps(body).encode("utf-8")
    call = urllib.request.Request(base + path, data=data, method=method, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(call, timeout=30) as response:
        text = response.read().decode("utf-8")
    return json.loads(text) if text else None


def check_interpreter(application: Path) -> None:
    executable = Path(sys.executable).resolve()
    if not executable.is_relative_to((application / "runtime").resolve()):
        fail(f"the smoke test must run on the bundled interpreter, not {executable}")
    if not sys.flags.isolated:
        fail("run the bundled interpreter with -I so the user's environment cannot change it")


def check_plugins(backend: Path) -> list[str]:
    from app.plugins.loader import load_plugins

    expected = sorted(path.name.removesuffix("_connector.py") for path in (backend / "plugins").glob("*_connector.py"))
    registry = load_plugins(backend / "plugins")
    if len(registry) != len(expected):
        fail(f"{len(registry)} of {len(expected)} connector plugins loaded")
    missing = []
    for plugin in registry:
        reason = plugin.availability()
        if reason is None:
            print(f"  connector {plugin.id}: driver bundled")
        elif plugin.id in EXTERNAL_PREREQUISITES:
            print(f"  connector {plugin.id}: needs {EXTERNAL_PREREQUISITES[plugin.id]} ({reason})")
        else:
            missing.append(f"{plugin.id}: {reason}")
    if missing:
        fail("bundled drivers do not load: " + "; ".join(missing))
    return expected


def check_api(scratch: Path) -> None:
    import uvicorn

    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(("127.0.0.1", 0))
    base = f"http://127.0.0.1:{listener.getsockname()[1]}"
    from app.main import app  # imports with ENDLESS_DATA_DIR pointing into the scratch folder

    server = uvicorn.Server(uvicorn.Config(app, log_level="warning", lifespan="on"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, name="smoke-api")
    thread.start()
    try:
        deadline = time.monotonic() + 30
        while not server.started:
            if not thread.is_alive() or time.monotonic() > deadline:
                fail("the API did not start")
            time.sleep(0.05)
        if request(base, "GET", "/api/health") != {"status": "ok"}:
            fail("/api/health did not answer ok")
        request(base, "GET", "/api/models")
        request(base, "GET", "/api/migrations")
        fixture = scratch / "fixture database.duckdb"
        profile = request(base, "POST", "/api/connections",
                          {"name": "Smoke", "type": "duckdb", "host": "localhost", "port": 0, "database": str(fixture)})
        session = request(base, "POST", "/api/sessions", {"connectionId": profile["id"]})
        result = request(base, "POST", f"/api/sessions/{session['sessionId']}/execute", {"sql": "select 40 + 2 as answer"})
        if "42" not in json.dumps(result):
            fail(f"the DuckDB query returned {result!r}")
        request(base, "DELETE", f"/api/sessions/{session['sessionId']}")
        print("  API: health, models, migrations and a DuckDB query answered")
    finally:
        server.should_exit = True
        thread.join(30)
    state = Path(os.environ["ENDLESS_DATA_DIR"])
    if not (state / "connection.json").is_file():
        fail(f"connection.json was not written into the per-user folder {state}")


def check_assistant(backend: Path) -> None:
    frame = json.dumps({"id": "smoke", "op": "open",
                        "args": {"provider": "fixture", "target": {"kind": "model", "workspace": "tab", "document": "model"}}})
    environment = {**os.environ, "ENDLESS_ASSISTANT_TEST_PROVIDER": "1"}
    completed = subprocess.run([sys.executable, "-I", str(backend / "assistant_helper.py")], input=frame + "\n",
                               capture_output=True, text=True, encoding="utf-8", timeout=30, env=environment, check=False)
    lines = completed.stdout.splitlines()
    if completed.returncode != 0 or not lines or "events" not in json.loads(lines[0]):
        fail(f"the assistant helper did not answer (exit {completed.returncode}): {completed.stderr.strip()[:500]}")
    print("  assistant helper: answered on the bundled interpreter")


def main() -> None:
    if len(sys.argv) != 3:
        fail("usage: package_smoke.py <application folder> <scratch folder>")
    application, scratch = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    backend = application / "backend"
    scratch.mkdir(parents=True, exist_ok=True)
    os.chdir(scratch)  # nothing may depend on the working directory
    os.environ["ENDLESS_DATA_DIR"] = str(scratch / "per user state")
    for variable in ("ENDLESS_CONNECTIONS_FILE", "ENDLESS_MODELING_FILE", "ENDLESS_MIGRATIONS_DIR", "ENDLESS_PLUGINS_DIR"):
        os.environ.pop(variable, None)
    sys.path.insert(0, str(backend))

    check_interpreter(application)
    print(f"Package smoke test of {application} on Python {sys.version.split()[0]}")
    check_plugins(backend)
    check_api(scratch)
    check_assistant(backend)
    print("PASS: package smoke test")


if __name__ == "__main__":
    main()
