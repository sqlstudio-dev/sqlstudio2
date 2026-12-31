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

import os
import re
import secrets
import sys
from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from app.api.mcp import require_page
from app.database import mcp_secrets
from app.database.connection_import import ConnectionImportError, parse_connections_xml
from app.database.connection_store import GRANT_USER_ENGINES, ConnectionProfile, ConnectionStore
from app.mcp_channel import KEY_VARIABLE
from app.mcp_db.access import shared_profiles, sharing_problem
from app.models.responses import ConnectionCreateRequest, ConnectionImportRequest, McpAccessRequest, McpExpectedEndpoint
from app.plugins.loader import PluginRegistry
from app.plugins.tls import VerifiedTLS

SHARING_CHANGED = "Sharing of this connection changed; reopen the dialog."
REENTER_PASSWORD = "Enter it again, or switch access off and back on to save without one."


def _slug(text: str) -> str:
    """Short ASCII. Clients join server and tool names and accept at most 64 characters in all."""
    return re.sub(r"[^a-z0-9]+", "-", text.lower())[:16].strip("-")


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
                if previous is not None and profile is not None:
                    if previous.mcpId != profile.mcpId:
                        mcp_secrets.delete_password(previous.mcpId)
                    if previous.assistantId != profile.assistantId:
                        mcp_secrets.delete_password(previous.assistantId)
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

    def grant_of(profile: ConnectionProfile, external: bool) -> tuple[str, str, bool]:
        """Access level, grant id and whether a password was saved with the grant."""
        if external:
            return profile.mcpAccess, profile.mcpId, profile.mcpPasswordSaved
        return profile.assistantAccess, profile.assistantId, profile.assistantPasswordSaved

    def checked_profile(connection_id: str, request: McpAccessRequest, external: bool) -> ConnectionProfile:
        """The profile this request may change, as it is now; call with ``mcp_lock`` held."""
        profile = store.get(connection_id)
        if profile is None:
            raise HTTPException(status_code=404, detail="Connection not found.")
        if request.access != "read":
            return profile
        if request.username and profile.type.lower() not in GRANT_USER_ENGINES:
            raise HTTPException(status_code=422, detail="This engine does not support a separate AI database user.")
        if request.expected is None or not endpoint_matches(profile, request.expected):
            raise HTTPException(status_code=409, detail="The connection changed; reopen the dialog.")
        if problem := sharing_problem(profile):
            raise HTTPException(status_code=422, detail=problem)
        shared = grant_of(profile, external)[0] != "none"
        # A missing password must never silently mean "keep" or "drop".
        if (shared and not request.password and request.keepPassword is None) or (request.keepPassword and not shared):
            raise HTTPException(status_code=409, detail=SHARING_CHANGED)
        if request.keepPassword:
            proposed = profile.for_grant(external=external, username=request.username)
            if proposed.username != profile.for_grant(external=external).username:
                raise HTTPException(status_code=409, detail="The database user changed. Enter that user's password.")
        # A damaged or copied grant is unusable, and its password may belong to another endpoint.
        if request.keepPassword and all(p.id != connection_id for p in shared_profiles(store, external=external)):
            raise HTTPException(status_code=422, detail=f"The saved password cannot be kept. {REENTER_PASSWORD}")
        return profile

    def change_mcp_access(connection_id: str, request: McpAccessRequest, external: bool) -> ConnectionProfile:
        """One serialized grant/revoke: the keychain entry is stored before the grant is published and removed
        again if publishing fails; the previous entry is deleted only after the new grant is saved.

        A kept password is read first, without the lock: the keychain may prompt, and a revoke must not wait for that."""
        password = request.password or None
        kept_profile: ConnectionProfile | None = None
        unreadable: mcp_secrets.KeychainUnavailableError | None = None
        if request.keepPassword:
            with store.mcp_lock:
                kept_profile = checked_profile(connection_id, request, external)
                _, kept_id, saved = grant_of(kept_profile, external)
            # Without any keychain, a grant not known to have a password has nothing to keep.
            if saved or mcp_secrets.usable_backend():
                try:
                    password = mcp_secrets.load_password(kept_id, kept_profile.for_grant(external=external))
                except mcp_secrets.PasswordBindingError as error:
                    raise HTTPException(status_code=422, detail=str(error)) from None
                except mcp_secrets.KeychainUnavailableError as error:
                    unreadable = error
        with store.mcp_lock:
            current = checked_profile(connection_id, request, external)
            _, previous_id, saved = grant_of(current, external)
            if kept_profile is not None:
                if previous_id != kept_id or not current.same_endpoint(kept_profile):
                    raise HTTPException(status_code=409, detail=SHARING_CHANGED)
                if unreadable is not None:
                    raise HTTPException(status_code=503, detail=f"{unreadable} The previous grant is unchanged. "
                                                                f"{REENTER_PASSWORD}") from unreadable
                if saved and password is None:
                    raise HTTPException(status_code=422, detail="The saved password is no longer in the system keychain. "
                                                                f"The previous grant is unchanged. {REENTER_PASSWORD}")
            grant_id: str | None = None
            if request.access == "read":
                grant_id = secrets.token_hex(8)
                if password:
                    try:
                        login = current.for_grant(external=external, username=request.username)
                        mcp_secrets.store_password(grant_id, login, password)
                    except mcp_secrets.KeychainUnavailableError as error:
                        outcome = ("The previous grant is unchanged." if previous_id
                                   else "The connection was not shared.")
                        raise HTTPException(status_code=503, detail=f"{error} {outcome}") from error
            try:
                if external:
                    profile = store.set_mcp_access(connection_id, request.access, request.label, grant_id,
                                                   password_saved=password is not None, username=request.username)
                else:
                    profile = store.set_assistant_access(connection_id, request.access, assistant_id=grant_id,
                                                         password_saved=password is not None, username=request.username)
            except BaseException:
                if grant_id and password:
                    mcp_secrets.delete_password(grant_id)
                raise
            if profile is None:
                if grant_id and password:
                    mcp_secrets.delete_password(grant_id)
                raise HTTPException(status_code=404, detail="Connection not found.")
            if previous_id:
                mcp_secrets.delete_password(previous_id)
            return profile

    async def set_access(connection_id: str, http_request: Request, *, external: bool) -> dict[str, object]:
        # Validated by hand: FastAPI's 422 body echoes the rejected input, which here may be the password.
        try:
            request = McpAccessRequest.model_validate(await http_request.json())
        except (ValidationError, ValueError):
            raise HTTPException(status_code=422, detail="Invalid sharing request.") from None
        if request.access == "write":
            raise HTTPException(status_code=422, detail="The assistant only supports read access.")
        profile = await run_in_threadpool(change_mcp_access, connection_id, request, external)
        return profile.to_json()

    @router.put("/connections/{connection_id}/mcp")
    async def set_mcp_access(connection_id: str, http_request: Request) -> dict[str, object]:
        return await set_access(connection_id, http_request, external=True)

    @router.put("/connections/{connection_id}/assistant")
    async def set_assistant_access(connection_id: str, http_request: Request) -> dict[str, object]:
        return await set_access(connection_id, http_request, external=False)

    @router.post("/connections/{connection_id}/mcp/client-config", dependencies=[Depends(require_page)])
    def create_mcp_client_config(connection_id: str) -> dict[str, object]:
        """A new configuration with its own key, which only this response contains."""
        with store.mcp_lock:
            profile = store.get(connection_id)
            if profile is None:
                raise HTTPException(status_code=404, detail="Connection not found.")
            usable = any(p.id == connection_id for p in shared_profiles(store, external=True))
            key = store.add_mcp_key(connection_id) if usable else None
        if key is None:
            raise HTTPException(status_code=409, detail="External access is off. Turn it on and save, then copy the configuration.")
        environment = {KEY_VARIABLE: key}
        if folder := os.getenv("ENDLESS_DATA_DIR"):
            environment["ENDLESS_DATA_DIR"] = str(Path(folder).resolve())
        script = Path(__file__).resolve().parents[2] / "mcp_server.py"
        name = _slug(profile.mcpLabel) or _slug(profile.type) or "connection"
        # The suffix is unrelated to the key, because clients show and log server names.
        return {"mcpServers": {f"sqlstudio2-{name}-{secrets.token_hex(6)}": {
            "command": sys.executable, "args": ["-I", str(script)], "env": environment}}}

    @router.delete("/connections/{connection_id}", status_code=204)
    async def remove_connection(connection_id: str) -> Response:
        def remove() -> bool:
            with store.mcp_lock:
                previous = store.get(connection_id)
                if not store.remove(connection_id):
                    return False
                if previous is not None:
                    mcp_secrets.delete_password(previous.mcpId)
                    mcp_secrets.delete_password(previous.assistantId)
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
