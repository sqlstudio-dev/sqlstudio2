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

import socket
import time
from collections.abc import Callable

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
