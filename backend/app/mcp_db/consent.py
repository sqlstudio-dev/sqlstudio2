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

"""Desktop consent, owned by the backend event loop for one launch."""

import secrets
from dataclasses import dataclass, field

import anyio

from app.mcp_db.errors import McpToolError

CONSENT_SECONDS = 120
DENIAL_SECONDS = 60
MAX_WAITERS = 32
POLL_SECONDS = 20
RECONNECT_SECONDS = 6  # The page retries a failed poll after two seconds.
NO_WINDOW = "Open the SQL Studio 2 app window and try again."
DECLINED = "The user declined access to this connection."
EXPIRED = "The request for permission expired."

Key = tuple[str, str]  # stdio session, external grant


@dataclass
class Pending:
    deadline: float
    requests: dict[str, dict[str, object]] = field(default_factory=dict)
    finished: anyio.Event = field(default_factory=anyio.Event)
    error: str | None = None


class Consent:
    """One visible prompt per session and grant, in arrival order. Only its current ID can be answered."""

    def __init__(self) -> None:
        self._allowed: set[Key] = set()
        self._denied: dict[str, float] = {}
        self._pending: dict[Key, Pending] = {}
        self._changed = anyio.Event()
        self._polls = 0
        self._reconnect_until = 0.0

    def _notify(self) -> None:
        self._changed.set()
        self._changed = anyio.Event()

    def _current(self) -> tuple[str, dict[str, object]] | None:
        if not self._pending:
            return None
        first = next(iter(self._pending.values()))
        return next(iter(first.requests.items()))

    async def poll(self, current: str) -> dict[str, object] | None:
        """Wait for a new prompt or withdrawal. Allow a brief gap even after a dropped poll."""
        self._polls += 1
        self._notify()
        try:
            with anyio.move_on_after(POLL_SECONDS):
                while True:
                    prompt = self._current()
                    if (prompt[0] if prompt else "") != current:
                        break
                    await self._changed.wait()
            prompt = self._current()
            return {"id": prompt[0], **prompt[1]} if prompt else None
        finally:
            self._polls -= 1
            if not self._polls:
                self._reconnect_until = anyio.current_time() + RECONNECT_SECONDS
            self._notify()

    def decide(self, request_id: str, allow: bool) -> bool:
        prompt = self._current()
        if not prompt or prompt[0] != request_id:
            return False
        key = next(iter(self._pending))
        pending = self._pending.pop(key)
        now = anyio.current_time()
        if now >= pending.deadline:
            pending.error = EXPIRED
        elif allow:
            self._allowed.add(key)
        else:
            grant = key[1]
            self._denied[grant] = now + DENIAL_SECONDS
            pending.error = DECLINED
            for other in list(self._pending):
                if other[1] == grant:
                    queued = self._pending.pop(other)
                    queued.error = DECLINED
                    queued.finished.set()
        pending.finished.set()
        self._notify()
        return pending.error != EXPIRED

    async def request(self, session: str, grant: str, details: dict[str, object]) -> None:
        key = session, grant
        now = anyio.current_time()
        self._denied = {k: until for k, until in self._denied.items() if until > now}
        if grant in self._denied and key not in self._allowed:
            raise McpToolError(DECLINED)
        if not self._polls and now >= self._reconnect_until:
            raise McpToolError(NO_WINDOW)
        if key in self._allowed:
            return
        if sum(len(item.requests) for item in self._pending.values()) >= MAX_WAITERS:
            raise McpToolError("Too many requests are waiting for permission.")
        pending = self._pending.setdefault(key, Pending(now + CONSENT_SECONDS))
        request_id = secrets.token_hex(16)
        pending.requests[request_id] = details
        self._notify()
        try:
            while not pending.finished.is_set():
                now = anyio.current_time()
                if now >= pending.deadline:
                    raise McpToolError(EXPIRED)
                if not self._polls and now >= self._reconnect_until:
                    raise McpToolError(NO_WINDOW)
                until = pending.deadline if self._polls else min(pending.deadline, self._reconnect_until)
                with anyio.move_on_after(until - now):
                    await self._changed.wait()
            if pending.error:
                raise McpToolError(pending.error)
        finally:
            # If the displayed caller disconnects, show the next caller's exact request with a fresh ID.
            del pending.requests[request_id]
            if not pending.requests and self._pending.get(key) is pending:
                del self._pending[key]
            self._notify()
