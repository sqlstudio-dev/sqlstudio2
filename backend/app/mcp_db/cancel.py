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

"""Cancelling the database work of one tool call from another thread (client watchdog or MCP client cancellation)."""

from __future__ import annotations

import functools
from collections.abc import Callable
from threading import Lock
from typing import TypeVar

import anyio
import anyio.to_thread

from app.mcp_db.errors import McpToolError

T = TypeVar("T")


class CancelToken:
    """Remembers why a call was cancelled and runs the driver cancel once the connection exists."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._cancel: Callable[[], object] | None = None
        self.reason: str | None = None

    def attach(self, cancel: Callable[[], object]) -> None:
        with self._lock:
            self._cancel = cancel
            pending = self.reason is not None
        if pending:
            self._run(cancel)

    def detach(self) -> None:
        with self._lock:
            self._cancel = None

    def request(self, reason: str) -> None:
        """Ask for a cancel (first reason wins). Safe to call from any thread, repeatedly, and after the work ended."""
        with self._lock:
            if self.reason is None:
                self.reason = reason
            cancel = self._cancel
        if cancel is not None:
            self._run(cancel)

    def raise_if_cancelled(self) -> None:
        if self.reason is not None:
            raise McpToolError("The call was cancelled." if self.reason == "client" else "The call exceeded its time limit.")

    @staticmethod
    def _run(cancel: Callable[[], object]) -> None:
        try:
            cancel()
        except Exception:  # noqa: BLE001 - the connection may be gone already; the worker closes it either way
            pass


async def run_cancellable(call: Callable[[CancelToken], T]) -> T:
    """Run blocking database work on a worker thread; when the MCP request is cancelled, cancel the database work too.

    The SDK's default thread offload is not cancellable: a client disconnect would wait for the whole query. Here the
    awaiting task is released at once and the worker is told to cancel; it closes its own connection when it unwinds.
    """
    token = CancelToken()
    try:
        return await anyio.to_thread.run_sync(functools.partial(call, token), abandon_on_cancel=True)
    except anyio.get_cancelled_exc_class():
        with anyio.CancelScope(shield=True):
            await anyio.to_thread.run_sync(functools.partial(token.request, "client"))
        raise
