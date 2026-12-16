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

import sys
from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Response
from starlette.concurrency import run_in_threadpool

from app.database import mcp_secrets
from app.database.connection_import import ConnectionImportError, parse_connections_xml
from app.database.connection_store import ConnectionProfile, ConnectionStore
from app.models.responses import ConnectionCreateRequest, ConnectionImportRequest, McpAccessRequest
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
        previous = await run_in_threadpool(store.get, connection_id)
        try:
            profile = await run_in_threadpool(store.update, profile_from(request, connection_id),
                                              update_tls="tls" in request.model_fields_set,
                                              update_parameters="parameters" in request.model_fields_set)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        if profile is None:
            raise HTTPException(status_code=404, detail="Connection not found.")
        if previous is not None and previous.mcpId and previous.mcpId != profile.mcpId:
            await run_in_threadpool(mcp_secrets.delete_password, previous.mcpId)  # the endpoint changed: the grant is gone
        return profile.to_json()

    @router.put("/connections/{connection_id}/mcp")
    async def set_mcp_access(connection_id: str, request: McpAccessRequest) -> dict[str, object]:
        if request.access == "write":
            raise HTTPException(status_code=422, detail="Write access for AI agents is not available yet.")
        previous = await run_in_threadpool(store.get, connection_id)
        if previous is None:
            raise HTTPException(status_code=404, detail="Connection not found.")
        profile = await run_in_threadpool(store.set_mcp_access, connection_id, request.access, request.label)
        if profile is None:
            raise HTTPException(status_code=404, detail="Connection not found.")
        if previous.mcpId:
            await run_in_threadpool(mcp_secrets.delete_password, previous.mcpId)
        if request.access == "read" and request.password:
            try:
                await run_in_threadpool(mcp_secrets.store_password, profile.mcpId, request.password)
            except mcp_secrets.KeychainUnavailableError as error:
                await run_in_threadpool(store.set_mcp_access, connection_id, "none")
                raise HTTPException(status_code=503, detail=f"{error} The connection was not shared.") from error
        return profile.to_json()

    @router.get("/mcp/client-config")
    async def mcp_client_config() -> dict[str, object]:
        """Configuration to paste into an MCP client; it contains paths only, never a password."""
        return {"mcpServers": {"sqlstudio2": {
            "command": sys.executable, "args": [str(MCP_SERVER_SCRIPT)],
            "env": {"ENDLESS_CONNECTIONS_FILE": str(store.path.resolve())}}}}

    @router.delete("/connections/{connection_id}", status_code=204)
    async def remove_connection(connection_id: str) -> Response:
        previous = await run_in_threadpool(store.get, connection_id)
        if not await run_in_threadpool(store.remove, connection_id):
            raise HTTPException(status_code=404, detail="Connection not found.")
        if previous is not None and previous.mcpId:
            await run_in_threadpool(mcp_secrets.delete_password, previous.mcpId)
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
