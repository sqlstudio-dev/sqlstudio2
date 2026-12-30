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

"""Desktop-only external tools and the window's consent long poll."""

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

import anyio
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt

from app.database.connection_store import ConnectionStore
from app.mcp_db.access import configured_connection, find_configured_profile, sharing_problem
from app.mcp_db.cancel import CancelToken
from app.mcp_db.consent import Consent
from app.mcp_db.errors import McpToolError
from app.mcp_db.limits import MAX_EXTERNAL_CALLS, MAX_SQL_CHARS
from app.mcp_db.service import McpDatabaseService

Watched = Callable[[Request, Callable[[], Awaitable[Response]]], Awaitable[Response]]
Execute = Callable[[Callable[[CancelToken], dict[str, Any]], CancelToken], JSONResponse]


class ConfiguredCall(BaseModel):
    model_config = ConfigDict(extra="forbid")
    #: The secret key of the client configuration. Without a valid one a call reaches nothing.
    key: str = Field(default="", repr=False)


class ExternalCall(ConfiguredCall):
    session: str = Field(pattern=r"^[0-9a-f]{32}$")
    client: str = Field(max_length=120)
    connection_id: str = Field(max_length=256)


class Inspect(ExternalCall):
    schema_name: str | None = Field(default=None, alias="schema", max_length=256)
    table: str | None = Field(default=None, max_length=256)


class Query(ExternalCall):
    sql: str = Field(max_length=MAX_SQL_CHARS)
    max_rows: StrictInt | None = None


class Decision(BaseModel):
    id: str
    allow: StrictBool


async def require_agent(request: Request) -> None:
    if request.scope.get("sqlstudio.mcp") != "agent":
        raise HTTPException(401)


async def require_page(request: Request) -> None:
    if request.scope.get("sqlstudio.mcp") != "page":
        raise HTTPException(401)


def create_mcp_router(database: McpDatabaseService, store: ConnectionStore, watched: Watched, execute: Execute) -> APIRouter:
    router = APIRouter(prefix="/api/mcp")
    agent = APIRouter(prefix="/agent", dependencies=[Depends(require_agent)])
    consent = Consent()
    workers: set[asyncio.Future[Any]] = set()
    # One worker and at most one disconnect cancel per call, independent of the page's thread budget.
    threads = anyio.CapacityLimiter(2 * MAX_EXTERNAL_CALLS)

    def finished(worker: asyncio.Future[Any]) -> None:
        workers.discard(worker)
        if not worker.cancelled():
            worker.exception()  # A disconnected caller may no longer be awaiting this result.

    async def external_work[T](work: Callable[[], T], token: CancelToken | None = None) -> T:
        # asyncio.run waits for the default executor at shutdown. AnyIO workers can outlive
        # the loop. Shield their tasks so a disconnect doesn't release capacity early.
        if len(workers) >= MAX_EXTERNAL_CALLS:
            raise McpToolError("Too many database calls are running at once. Please try again.")
        worker: asyncio.Future[Any] = asyncio.create_task(
            anyio.to_thread.run_sync(work, abandon_on_cancel=True, limiter=threads))
        workers.add(worker)
        try:
            return await asyncio.shield(worker)
        except asyncio.CancelledError:
            if token is not None:
                # Either operation can finish first. Keep both in the same slot without
                # making the HTTP handler (and therefore desktop shutdown) wait for either.
                cancel = anyio.to_thread.run_sync(token.request, "client", abandon_on_cancel=True, limiter=threads)
                workers.remove(worker)
                worker = asyncio.gather(worker, cancel, return_exceptions=True)
                workers.add(worker)
            raise
        finally:
            if worker.done():
                finished(worker)
            else:
                worker.add_done_callback(finished)

    @router.get("/consent", dependencies=[Depends(require_page)])
    async def poll(request: Request, current: str = "") -> Response:
        async def wait() -> Response:
            return JSONResponse(await consent.poll(current), headers={"Cache-Control": "no-store"})

        return await watched(request, wait)

    @router.post("/consent", dependencies=[Depends(require_page)])
    async def answer(body: Decision) -> Response:
        return Response(status_code=204 if consent.decide(body.id, body.allow) else 409)

    @agent.post("/list_connections")
    async def list_connections(body: ConfiguredCall) -> JSONResponse:
        try:
            return await external_work(lambda: JSONResponse(configured_connection(store, body.key)))
        except McpToolError as error:
            return JSONResponse({"detail": str(error)}, status_code=403)

    async def run(body: Inspect | Query) -> Response:
        grant = body.connection_id

        def call(token: CancelToken) -> dict[str, Any]:
            if isinstance(body, Query):
                return database.run_query(grant, body.sql, body.max_rows, token, external=True)
            return database.inspect_schema(grant, body.schema_name, body.table, token, external=True)

        def read(token: CancelToken) -> JSONResponse:
            # The key may have been withdrawn while the user was deciding, or during a read that was then refused.
            find_configured_profile(store, body.key, grant)
            response = execute(call, token)
            if response.status_code == 403:
                find_configured_profile(store, body.key, grant)
            return response

        try:
            profile = await external_work(lambda: find_configured_profile(store, body.key, grant))
            if problem := sharing_problem(profile):
                raise McpToolError(problem)
            await consent.request(body.session, grant, {
                "client": body.client, "name": profile.name, "type": profile.type, "host": profile.host,
                "port": profile.port, "username": profile.username, "database": profile.database,
                "tool": "run_query" if isinstance(body, Query) else "inspect_schema",
                "input": body.model_dump(by_alias=True, exclude={"key", "session", "client", "connection_id"}),
            })
            token = CancelToken()
            return await external_work(lambda: read(token), token)
        except McpToolError as error:
            return JSONResponse({"detail": str(error)}, status_code=403)

    @agent.post("/inspect_schema")
    async def inspect_schema(body: Inspect, request: Request) -> Response:
        return await watched(request, lambda: run(body))

    @agent.post("/run_query")
    async def run_query(body: Query, request: Request) -> Response:
        return await watched(request, lambda: run(body))

    router.include_router(agent)
    return router
