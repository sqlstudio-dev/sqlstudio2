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

"""Read-only database tools for the built-in assistant, called by the authenticated page."""

import logging
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any

import anyio
from fastapi import APIRouter, FastAPI, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field, StrictInt

from app.mcp_db.cancel import CancelToken, run_cancellable
from app.mcp_db.errors import McpToolError, UnknownConnectionError
from app.mcp_db.service import McpDatabaseService

logger = logging.getLogger(__name__)


class AgentRequest(BaseModel):
    """What the page adds to a tool call; the agent supplies neither."""

    #: The grant the user allowed. A call for any other grant of the connection is refused.
    mcp_id: str
    #: The tab's default schema, so unqualified names resolve as they do in the tab.
    default_schema: str | None = None


class SchemaRequest(AgentRequest):
    schema_name: str | None = Field(default=None, alias="schema")
    table: str | None = None


class QueryRequest(AgentRequest):
    sql: str
    max_rows: StrictInt | None = None


def _execute(call: Callable[[CancelToken], dict[str, Any]], token: CancelToken) -> JSONResponse:
    """Keep both database work and result serialization on the worker."""
    try:
        return JSONResponse(call(token))
    except UnknownConnectionError:
        return JSONResponse({"detail": "Turn on AI agent sharing for this connection."}, status_code=403)
    except McpToolError as error:
        return JSONResponse({"detail": str(error)}, status_code=422)
    except Exception as error:  # Driver and keychain exceptions may contain credentials.
        logger.error("Agent database request failed (%s).", type(error).__name__)
        return JSONResponse({"detail": "The database request failed."}, status_code=500)


async def _watch_disconnect(request: Request, scope: anyio.CancelScope) -> None:
    # FastAPI has already consumed the body. A normal handler is not cancelled on disconnect.
    while (await request.receive())["type"] != "http.disconnect":
        pass
    scope.cancel()


def create_agent_router(database: McpDatabaseService) -> APIRouter:
    """Share one concurrency limit across the app's agent calls."""
    active: set[anyio.CancelScope] = set()

    def cancel_calls() -> None:
        for scope in active:
            scope.cancel()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.cancel_agent_calls = cancel_calls
        try:
            yield
        finally:
            cancel_calls()

    router = APIRouter(prefix="/api/agent/connections/{connection_id}", lifespan=lifespan)

    async def run(request: Request, call: Callable[[CancelToken], dict[str, Any]]) -> Response:
        async with anyio.create_task_group() as group:
            active.add(group.cancel_scope)
            try:
                group.start_soon(_watch_disconnect, request, group.cancel_scope)
                return await run_cancellable(lambda token: _execute(call, token))
            finally:
                active.remove(group.cancel_scope)
                group.cancel_scope.cancel()
        return Response(status_code=499)  # Disconnected or shutting down.

    @router.post("/schema")
    async def inspect_schema(connection_id: str, body: SchemaRequest, request: Request) -> Response:
        return await run(request, lambda token: database.inspect_schema(
            connection_id, body.schema_name, body.table, token, approved_grant=body.mcp_id,
            default_schema=body.default_schema))

    @router.post("/query")
    async def run_query(connection_id: str, body: QueryRequest, request: Request) -> Response:
        return await run(request, lambda token: database.run_query(
            connection_id, body.sql, body.max_rows, token, approved_grant=body.mcp_id,
            default_schema=body.default_schema))

    return router
