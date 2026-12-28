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

"""Exercise real ASGI cancellation while an assistant database query is running."""

import asyncio
import json
from collections.abc import Callable

from fastapi import FastAPI
from starlette.types import ASGIApp, Message, Scope

from app.api.agent import create_agent_router
from app.desktop_credential import HEADER
from app.mcp_db.service import McpDatabaseService


async def interrupt_query(app: ASGIApp, path: str, body: dict[str, object], wait_running: Callable[[], None],
                          credential: str = "", shutdown: Callable[[], None] | None = None) -> int:
    headers = [(b"host", b"127.0.0.1:8000"), (b"content-type", b"application/json")]
    if credential:
        headers.append((HEADER.lower().encode(), credential.encode()))
    scope: Scope = {
        "type": "http", "method": "POST", "scheme": "http", "path": path, "query_string": b"",
        "server": ("127.0.0.1", 8000), "headers": headers,
    }
    messages: asyncio.Queue[Message] = asyncio.Queue()
    await messages.put({"type": "http.request", "body": json.dumps(body).encode()})
    status = 0

    async def send(message: Message) -> None:
        nonlocal status
        if message["type"] == "http.response.start":
            status = message["status"]

    async with asyncio.timeout(15), asyncio.TaskGroup() as group:
        group.create_task(app(scope, messages.get, send))
        await asyncio.to_thread(wait_running)
        if shutdown:
            shutdown()
        else:
            await messages.put({"type": "http.disconnect"})
    return status


async def disconnect_query(service: McpDatabaseService, profile_id: str, sql: str, wait_running: Callable[[], None]) -> int:
    app = FastAPI()
    app.include_router(create_agent_router(service))
    body = {"sql": sql, "assistant_id": service._store.get(profile_id).assistantId}
    return await interrupt_query(app, f"/api/agent/connections/{profile_id}/query", body, wait_running)
