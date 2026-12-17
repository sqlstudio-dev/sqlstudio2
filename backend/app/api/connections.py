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

import secrets
import sys
from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from app.database import mcp_secrets
from app.database.connection_import import ConnectionImportError, parse_connections_xml
from app.database.connection_store import ConnectionProfile, ConnectionStore
from app.models.responses import ConnectionCreateRequest, ConnectionImportRequest, McpAccessRequest, McpExpectedEndpoint
from app.plugins.loader import PluginRegistry
from app.plugins.tls import VerifiedTLS


MCP_SERVER_SCRIPT = Path(__file__).resolve().parents[2] / "mcp_server.py"


def create_connections_router(store: ConnectionStore, plugins: PluginRegistry) -> APIRouter:
    router = APIRouter(prefix="/api", tags=["connections"])

    @router.get("/plugins")
    async def list_plugins() -> list[dict[str, object]]:
        return plugins.to_json()

    @router.get("/connections")
    async def list_connections() -> list[dict[str, object]]:
        return [profile.to_json() for profile in await run_in_threadpool(store.list)]

    def profile_from(request: ConnectionCreateRequest, connection_id: str) -> ConnectionProfile:
        plugin = plugins.for_type(request.type)
        if plugin is None:
            raise HTTPException(status_code=400, detail=f"No connector plugin is loaded for '{request.type}'.")
        file_based = plugin.id in {"sqlite", "duckdb", "access"}
        try:
            plugin.driver_options(request.parameters)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        if request.tls is not None and plugin.tls_mode != "configurable":
            raise HTTPException(status_code=422, detail=f"{plugin.name} does not accept per-profile TLS settings.")
        if request.tls is not None and plugin.id == "influxdb" and request.host.strip().lower().startswith("http://"):
            raise HTTPException(status_code=422, detail="Use https:// or a hostname for verified InfluxDB connections.")
        if (request.port == 0) != file_based:
            raise HTTPException(status_code=422, detail="File profiles use port zero. Server profiles require a positive port.")
        if not file_based and not request.host.strip():
            raise HTTPException(status_code=422, detail="A server connection requires a host or account identifier.")
        problem = plugin.database_error(request.database.strip())
        if problem:
            raise HTTPException(status_code=422, detail=problem)
        if (file_based or plugin.id in {"influxdb", "oracle", "h2", "databricks"}) and not request.database.strip():
            field = {"oracle": "service name", "databricks": "warehouse HTTP path"}.get(plugin.id, "database path" if file_based else "database name")
            raise HTTPException(status_code=422, detail=f"{plugin.name} requires a {field}.")
        return ConnectionProfile(id=connection_id, name=request.name.strip(), type=request.type.lower(),
                                 host="localhost" if file_based else request.host.strip(), port=request.port,
                                 username=request.username.strip(), database=request.database.strip(),
                                 tls=VerifiedTLS(request.tls.caFile.strip()) if request.tls is not None else None,
                                 parameters=request.parameters)

    @router.post("/connections", status_code=201)
    async def add_connection(request: ConnectionCreateRequest) -> dict[str, object]:
        profile = profile_from(request, str(uuid4()))
        await run_in_threadpool(store.add, profile)
        return profile.to_json()

    @router.put("/connections/{connection_id}")
    async def edit_connection(connection_id: str, request: ConnectionCreateRequest) -> dict[str, object]:
        new_profile = profile_from(request, connection_id)

        def edit() -> ConnectionProfile | None:
            with store.mcp_lock:
                previous = store.get(connection_id)
                profile = store.update(new_profile, update_tls="tls" in request.model_fields_set,
                                       update_parameters="parameters" in request.model_fields_set)
                if previous is not None and profile is not None and previous.mcpId and previous.mcpId != profile.mcpId:
                    mcp_secrets.delete_password(previous.mcpId)  # the endpoint changed: the grant is gone
                return profile

        try:
            profile = await run_in_threadpool(edit)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        if profile is None:
            raise HTTPException(status_code=404, detail="Connection not found.")
        return profile.to_json()

    def endpoint_matches(profile: ConnectionProfile, expected: McpExpectedEndpoint) -> bool:
        return ((profile.host, profile.port, profile.username, profile.database, profile.parameters) ==
                (expected.host, expected.port, expected.username, expected.database, expected.parameters)
                and (profile.tls.caFile if profile.tls else None) == (expected.tls.caFile if expected.tls else None))

    def change_mcp_access(connection_id: str, request: McpAccessRequest) -> ConnectionProfile:
        """One serialized grant/revoke: the keychain entry is stored before the grant is published and removed
        again if publishing fails; the previous entry is deleted only after the new grant is saved."""
        with store.mcp_lock:
            previous = store.get(connection_id)
            if previous is None:
                raise HTTPException(status_code=404, detail="Connection not found.")
            mcp_id: str | None = None
            if request.access == "read":
                if request.expected is None or not endpoint_matches(previous, request.expected):
                    raise HTTPException(status_code=409, detail="The connection changed; reopen the dialog.")
                mcp_id = secrets.token_hex(8)
                if request.password:
                    try:
                        mcp_secrets.store_password(mcp_id, request.password)
                    except mcp_secrets.KeychainUnavailableError as error:
                        outcome = ("The previous grant is unchanged." if previous.mcpAccess != "none"
                                   else "The connection was not shared.")
                        raise HTTPException(status_code=503, detail=f"{error} {outcome}") from error
            try:
                profile = store.set_mcp_access(connection_id, request.access, request.label, mcp_id)
            except BaseException:
                if mcp_id and request.password:
                    mcp_secrets.delete_password(mcp_id)
                raise
            if profile is None:
                if mcp_id and request.password:
                    mcp_secrets.delete_password(mcp_id)
                raise HTTPException(status_code=404, detail="Connection not found.")
            if previous.mcpId:
                mcp_secrets.delete_password(previous.mcpId)
            return profile

    @router.put("/connections/{connection_id}/mcp")
    async def set_mcp_access(connection_id: str, http_request: Request) -> dict[str, object]:
        # Validated by hand: FastAPI's 422 body echoes the rejected input, which here may be the password.
        try:
            request = McpAccessRequest.model_validate(await http_request.json())
        except (ValidationError, ValueError):
            raise HTTPException(status_code=422, detail="Invalid sharing request.") from None
        if request.access == "write":
            raise HTTPException(status_code=422, detail="Write access for AI agents is not available yet.")
        profile = await run_in_threadpool(change_mcp_access, connection_id, request)
        return profile.to_json()

    @router.get("/mcp/client-config")
    async def mcp_client_config() -> dict[str, object]:
        """Configuration to paste into an MCP client; it contains paths only, never a password."""
        return {"mcpServers": {"sqlstudio2": {
            "command": sys.executable, "args": [str(MCP_SERVER_SCRIPT)],
            "env": {"ENDLESS_CONNECTIONS_FILE": str(store.path.resolve())}}}}

    @router.delete("/connections/{connection_id}", status_code=204)
    async def remove_connection(connection_id: str) -> Response:
        def remove() -> bool:
            with store.mcp_lock:
                previous = store.get(connection_id)
                if not store.remove(connection_id):
                    return False
                if previous is not None and previous.mcpId:
                    mcp_secrets.delete_password(previous.mcpId)
                return True

        if not await run_in_threadpool(remove):
            raise HTTPException(status_code=404, detail="Connection not found.")
        return Response(status_code=204)

    @router.post("/connections/import")
    async def import_connections(request: ConnectionImportRequest) -> dict[str, object]:
        try:
            profiles, skipped = parse_connections_xml(request.xml)
        except ConnectionImportError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        supported = [p for p in profiles if plugins.for_type(p.type) is not None]
        added = await run_in_threadpool(store.add_many, supported)
        return {"imported": len(added), "duplicates": len(supported) - len(added),
                "skipped": skipped + len(profiles) - len(supported), "connections": [p.to_json() for p in added]}

    return router
