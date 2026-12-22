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

from base64 import b64decode, b64encode
from binascii import Error as Base64Error
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, Literal, TypeVar
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool
from starlette.responses import FileResponse

from app.database.session import SqlSession
from app.diagnostics import Operation
from app.database.session_manager import ProfileChangedError, SessionManager, UnknownConnectionError, UnsupportedEngineError
from app.migration.jobs import JobConflict, JobControl, JobRunner
from app.models.responses import (DesignerCapabilitiesRequest, DesignerPlanRequest, DesignerRenameRequest, DesignerTableRequest, MetadataRequestModel,
                                  SessionCreateRequest, SqlExecuteRequest, SqlSessionResponse, TimeSeriesQueryRequest)
from app.plugins.administration import AdministrationPage, AdministrationTable
from app.plugins.base import MetadataRequest, TimeSeriesQuerySpec, UnsupportedCapabilityError
from app.plugins.keyspace import KeyspaceProvider
from app.services.metadata_service import fetch_metadata
from app.services.mysql_export import ExportError, ExportRequest, create_export
from app.services.mysql_restore import MAX_UPLOAD, RestoreError, restore_dump
from app.services.sql_executor import execute_sql
from app.services.table_designer_service import designer_capabilities, designer_ddl, designer_definition, designer_plan, designer_rename

T = TypeVar("T")


class InstrumentationChange(BaseModel):
    action: Literal["enable", "disable", "reset", "clear"]


class KeyScanRequest(BaseModel):
    #: Continuation token from the previous batch; "0" starts a new iteration.
    cursor: str = Field(default="0", pattern=r"^\d{1,20}$")
    #: Glob-style key pattern, sent to the server as an argument.
    match: str | None = Field(default=None, max_length=1024)
    count: int = Field(default=200, ge=10, le=1000)


class KeyDetailsRequest(BaseModel):
    #: Base64 of the key's bytes, as returned by a scan.
    key: str = Field(max_length=700_000)


def _key_json(key: bytes) -> dict[str, str]:
    return {"id": b64encode(key).decode("ascii"), "name": key.decode("utf-8", "backslashreplace")}


def create_sql_router(session_manager: SessionManager, restore_jobs: JobRunner | None = None) -> APIRouter:
    router = APIRouter(prefix="/api/sessions", tags=["sql"])
    jobs = restore_jobs if restore_jobs is not None else JobRunner()

    @router.post("", response_model=SqlSessionResponse)
    async def create_session(request: SessionCreateRequest, http: Request) -> dict[str, object]:
        operation = Operation(http)
        operation.record("ConnectionOpening")
        try:
            session = await run_in_threadpool(session_manager.create, request.connectionId, request.password,
                                              request.expectedEndpoint, request.expectedParameters)
        except ProfileChangedError as error:
            operation.record("ConnectionFailed")
            raise HTTPException(status_code=409, detail=str(error)) from error
        except UnknownConnectionError as error:
            operation.record("ConnectionFailed")
            raise HTTPException(status_code=404, detail=str(error)) from error
        except UnsupportedEngineError as error:
            operation.record("ConnectionFailed")
            raise HTTPException(status_code=400, detail=str(error)) from error
        except Exception as error:
            operation.record("ConnectionFailed")
            details = session_manager.describe_error(request.connectionId, error)
            raise HTTPException(status_code=503, detail=f"Could not open the database session: {details}") from error
        operation.record("ConnectionOpened")
        profile = session.profile
        return {"sessionId": session.session_id, "connectionId": profile.id, "name": profile.name,
                "database": profile.database or None, "host": profile.host, "port": profile.port,
                "username": profile.username, "type": profile.type}

    @router.delete("/{session_id}", status_code=204)
    async def close_session(session_id: str) -> Response:
        await run_in_threadpool(session_manager.close, session_id)
        return Response(status_code=204)

    def require_sql(session: SqlSession) -> None:
        if not session.plugin.sql:
            raise HTTPException(status_code=400, detail=f"{session.plugin.name} connections do not run SQL.")

    @router.post("/{session_id}/execute")
    async def execute(session_id: str, request: SqlExecuteRequest, http: Request) -> dict[str, object]:
        session = session_manager.get(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="SQL session not found. Reload to start a new session.")
        require_sql(session)
        if not request.sql.strip():
            raise HTTPException(status_code=400, detail="SQL statement must not be empty.")
        operation = Operation(http)
        result = await run_in_threadpool(execute_sql, session, request.sql)
        operation.record("QueryFailed" if result["type"] == "error" else "QueryExecuted")
        return result

    @router.post("/{session_id}/cancel")
    async def cancel(session_id: str) -> dict[str, object]:
        session = session_manager.get(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="SQL session not found.")
        try:
            cancelled = await run_in_threadpool(session.cancel)
        except UnsupportedCapabilityError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        except Exception as error:
            details = session.plugin.error_details(error)
            raise HTTPException(status_code=503, detail=str(details["message"]) if details else "Cancel request failed.") from error
        return {"cancelled": bool(cancelled)}

    @router.post("/{session_id}/time-series")
    async def time_series(session_id: str, request: TimeSeriesQueryRequest) -> dict[str, object]:
        """Run a plugin-generated window/bucket query derived from the user's read-only SQL."""
        session = session_manager.get(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="SQL session not found. Reload to start a new session.")
        require_sql(session)
        spec = TimeSeriesQuerySpec(sql=request.sql, time_column=request.timeColumn, value_columns=tuple(request.valueColumns),
                                   group_column=request.groupColumn, aggregation=request.aggregation,
                                   interval_seconds=request.intervalSeconds, since=request.since, until=request.until,
                                   since_exclusive=request.sinceExclusive, limit=request.limit or session_manager.time_series_limit)
        if spec.interval_seconds and not spec.value_columns:
            raise HTTPException(status_code=400, detail="Aggregation needs at least one value column.")
        try:
            sql = session.plugin.time_series_query(spec)
        except UnsupportedCapabilityError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        return {"sql": sql, "result": await run_in_threadpool(execute_sql, session, sql, spec.limit)}

    def administration_session(session_id: str) -> SqlSession:
        session = session_manager.get(session_id)
        if session is None or session.closed:
            raise HTTPException(404, "Session closed. Reconnect to view administration.")
        return session

    @router.get("/{session_id}/administration")
    def administration_catalog(session_id: str) -> tuple[AdministrationPage, ...]:
        provider = administration_session(session_id).plugin.administration
        return provider.pages if provider else ()

    @router.post("/{session_id}/administration/export")
    def download_export(session_id: str, request: ExportRequest) -> FileResponse:
        session = administration_session(session_id)
        if not session.lock.acquire(timeout=2):
            raise HTTPException(409, "Session busy. Try again after the running query finishes.")
        directory = None
        try:
            if session.closed:
                raise HTTPException(404, "Session closed. Reconnect to export.")
            directory = TemporaryDirectory()
            path = create_export(session, request, Path(directory.name))
            return FileResponse(path, filename=path.name, background=BackgroundTask(directory.cleanup))
        except Exception as error:
            if directory is not None:
                directory.cleanup()
            if isinstance(error, HTTPException):
                raise
            if isinstance(error, ExportError):
                raise HTTPException(400, str(error)) from error
            raise HTTPException(502, "Export failed. Check source access and available disk space.") from error
        finally:
            session.lock.release()

    @router.post("/{session_id}/administration/restore")
    async def restore(session_id: str, request: Request, schema: str, confirm: str,
                      format: Literal["sql", "zip"], attempt: UUID) -> dict[str, str]:
        session = administration_session(session_id)
        if session.plugin.id != "mysql" or confirm != schema or not schema.strip():
            raise HTTPException(400, "Confirm the target schema before starting the restore.")
        if request.headers.get("content-type", "").split(";")[0] != "application/octet-stream":
            raise HTTPException(415, "Upload a SQL file or a dump project.")
        upload = TemporaryDirectory()
        try:
            path = Path(upload.name) / "upload"
            size = 0
            with path.open("wb") as file:
                async for chunk in request.stream():
                    size += len(chunk)
                    if size > MAX_UPLOAD:
                        raise HTTPException(413, "Maximum upload size is 256 MiB.")
                    if chunk:
                        await run_in_threadpool(file.write, chunk)
            if not size:
                raise HTTPException(400, "The selected file is empty.")

            def execute(control: JobControl) -> dict[str, int]:
                with upload:
                    if not session.lock.acquire(timeout=2):
                        raise RestoreError("Session busy. Try again after the running query finishes.")
                    try:
                        if session.closed:
                            raise RestoreError("Session closed.")
                        return {"files": restore_dump(session, schema, path, format == "zip", control)}
                    finally:
                        session.lock.release()

            job, created = jobs.start("restore", f"{session_id}/{attempt}", [session_id], execute)
            if not created:
                upload.cleanup()
            return {"id": job.id}
        except JobConflict as error:
            upload.cleanup()
            raise HTTPException(409, str(error)) from error
        except BaseException:
            upload.cleanup()
            raise

    def restore_status(session_id: str, job_id: str) -> dict[str, object]:
        state = jobs.status(job_id)
        if not state or state["key"].partition("/")[0] != session_id:
            raise HTTPException(404, "Restore job not found.")
        return state

    @router.get("/{session_id}/administration/restore/{job_id}")
    def read_restore(session_id: str, job_id: str) -> dict[str, object]:
        return restore_status(session_id, job_id)

    @router.post("/{session_id}/administration/restore/{job_id}/cancel")
    def cancel_restore(session_id: str, job_id: str) -> dict[str, object]:
        restore_status(session_id, job_id)
        return jobs.cancel(job_id) or restore_status(session_id, job_id)

    @router.post("/{session_id}/administration/performance-schema")
    def configure_instrumentation(session_id: str, request: InstrumentationChange) -> dict[str, bool]:
        session = administration_session(session_id)
        configure = getattr(session.plugin.administration, "configure_instrumentation", None)
        if configure is None:
            raise HTTPException(404, "Instrumentation setup is unavailable.")
        if not session.lock.acquire(timeout=2):
            raise HTTPException(409, "Session busy. Try again after the running query finishes.")
        try:
            if session.closed:
                raise HTTPException(404, "Session closed.")
            # Use a separate connection: TRUNCATE must never commit a query tab's transaction.
            p = session.profile
            db = session.plugin.connect(p.host, p.port, p.username, session.password, p.database, **p.transport_kwargs(session.plugin))
            try:
                configure(db, request.action)
            finally:
                session.plugin.close(db)
        except HTTPException:
            raise
        except Exception as error:
            denied = session.plugin.metadata_failure(error) == "unauthorized"
            raise HTTPException(403 if denied else 502, "Change did not finish. Refresh to inspect the current settings and check account privileges.") from error
        finally:
            session.lock.release()
        return {"applied": True}

    @router.get("/{session_id}/administration/pages/{page_id}")
    def administration_page(session_id: str, page_id: str, view: str | None = None) -> dict[str, object]:
        session = administration_session(session_id)
        provider = session.plugin.administration
        page = next((p for p in provider.pages if p.id == page_id and p.kind != "planned"), None) if provider else None
        if provider is None or page is None or (view is not None and view not in dict(page.views)):
            raise HTTPException(404, "This connector does not provide that administration page.")
        if not session.lock.acquire(timeout=2):
            raise HTTPException(409, "Session busy. Refresh after the running query finishes.")
        try:
            if session.closed:
                raise HTTPException(404, "Session closed. Reconnect to view administration.")
            try:
                sample = provider.read(session.connection, view or page_id)
            except Exception as error:
                reason = session.plugin.metadata_failure(error)
                if reason == "unauthorized":
                    raise HTTPException(403, "This account cannot read this administration page.") from error
                if reason == "disconnected":
                    raise HTTPException(503, "Connection lost. Reconnect to view administration.") from error
                raise HTTPException(502, "Could not read this administration page. Try refreshing.") from error
            key = "table" if isinstance(sample, AdministrationTable) else "metrics"
            return {"sampledAt": datetime.now(timezone.utc), key: sample}
        finally:
            session.lock.release()

    def keyspace_call(session_id: str, call: Callable[[KeyspaceProvider, Any], T]) -> T:
        session = administration_session(session_id)
        provider = session.plugin.keyspace
        if provider is None:
            raise HTTPException(404, f"{session.plugin.name} connections have no key browser.")
        if not session.lock.acquire(timeout=2):
            raise HTTPException(409, "Session busy. Try again in a moment.")
        try:
            if session.closed:
                raise HTTPException(404, "Session closed. Reconnect to browse keys.")
            return call(provider, session.connection)
        except HTTPException:
            raise
        except Exception as error:
            reason = session.plugin.metadata_failure(error)
            if reason == "unauthorized":
                raise HTTPException(403, "This account is not permitted to browse keys.") from error
            if reason == "disconnected":
                raise HTTPException(503, "Connection lost. Reconnect to browse keys.") from error
            raise HTTPException(502, "Could not read keys. Try again.") from error
        finally:
            session.lock.release()

    @router.post("/{session_id}/keyspace/scan")
    def scan_keys(session_id: str, request: KeyScanRequest) -> dict[str, object]:
        """One cursor step of a key iteration. Batches can be empty or repeat keys; the client de-duplicates and caps them."""
        match = request.match.encode("utf-8") if request.match else None
        batch = keyspace_call(session_id, lambda provider, connection: provider.scan(connection, request.cursor, match, request.count))
        return {"cursor": batch.cursor, "done": batch.cursor == "0", "keys": [_key_json(key) for key in batch.keys]}

    @router.post("/{session_id}/keyspace/key")
    def describe_key(session_id: str, request: KeyDetailsRequest) -> dict[str, object]:
        try:
            key = b64decode(request.key, validate=True)
        except (Base64Error, ValueError) as error:
            raise HTTPException(422, "Invalid key reference.") from error
        details = keyspace_call(session_id, lambda provider, connection: provider.describe(connection, key))
        return {"key": _key_json(key), "exists": details.exists, "type": details.type, "ttlMs": details.ttl_ms,
                "sampledAt": datetime.now(timezone.utc)}

    @router.post("/{session_id}/metadata")
    async def metadata(session_id: str, request: MetadataRequestModel) -> dict[str, object]:
        """One lazily loaded level of the schema browser, read on this session's connection."""
        session = session_manager.get(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="SQL session not found. Reconnect to browse schemas.")
        spec = MetadataRequest(kind=request.kind, schema=request.schema_name, table=request.table, filter=request.filter or None,
                               offset=request.offset, limit=request.limit)
        return await run_in_threadpool(fetch_metadata, session, spec)

    @router.post("/{session_id}/table-designer/capabilities")
    async def table_designer_capabilities(session_id: str, request: DesignerCapabilitiesRequest) -> dict[str, object]:
        """Data types, column attributes and table options the session's server supports for Create Table."""
        session = session_manager.get(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="SQL session not found. Reconnect to create tables.")
        return await run_in_threadpool(designer_capabilities, session, request.refresh)

    @router.post("/{session_id}/table-designer/plan")
    async def table_designer_plan(session_id: str, request: DesignerPlanRequest) -> dict[str, object]:
        """Validates a Create Table draft and, when it has no issues, returns the statements that create it. Runs nothing."""
        session = session_manager.get(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="SQL session not found. Reconnect to create tables.")
        original = request.original.to_draft() if request.original else None
        return await run_in_threadpool(designer_plan, session, request.draft.to_draft(), original)

    def designer_session(session_id: str):
        session = session_manager.get(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="SQL session not found. Reconnect to design tables.")
        return session

    @router.post("/{session_id}/table-designer/definition")
    async def table_designer_definition(session_id: str, request: DesignerTableRequest) -> dict[str, object]:
        """An existing table's definition as a draft, for Alter Table."""
        return await run_in_threadpool(designer_definition, designer_session(session_id), request.schema_name, request.table)

    @router.post("/{session_id}/table-designer/ddl")
    async def table_designer_ddl(session_id: str, request: DesignerTableRequest) -> dict[str, object]:
        """The CREATE statements of an existing table, for Show Create Statement and Copy DDL."""
        return await run_in_threadpool(designer_ddl, designer_session(session_id), request.schema_name, request.table)

    @router.post("/{session_id}/table-designer/rename")
    async def table_designer_rename(session_id: str, request: DesignerRenameRequest) -> dict[str, object]:
        """The statements that rename a table. Runs nothing."""
        return await run_in_threadpool(designer_rename, designer_session(session_id), request.schema_name, request.table, request.newName)

    return router
