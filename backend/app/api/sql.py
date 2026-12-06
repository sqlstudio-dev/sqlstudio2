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

from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal
from pydantic import BaseModel

from fastapi import APIRouter, HTTPException, Response
from starlette.background import BackgroundTask
from starlette.responses import FileResponse
from app.services.mysql_export import ExportError, ExportRequest, create_export
from app.database.session import SqlSession
from app.plugins.administration import AdministrationPage, AdministrationTable
from starlette.concurrency import run_in_threadpool

from app.database.session_manager import ProfileChangedError, SessionManager, UnknownConnectionError, UnsupportedEngineError
from app.models.responses import (DesignerCapabilitiesRequest, DesignerPlanRequest, DesignerRenameRequest, DesignerTableRequest, MetadataRequestModel,
                                  SessionCreateRequest, SqlExecuteRequest, SqlSessionResponse, TimeSeriesQueryRequest)
from app.plugins.base import MetadataRequest, TimeSeriesQuerySpec, UnsupportedCapabilityError
from app.services.metadata_service import fetch_metadata
from app.services.sql_executor import execute_sql
from app.services.table_designer_service import designer_capabilities, designer_ddl, designer_definition, designer_plan, designer_rename


class InstrumentationChange(BaseModel):
    action: Literal["enable", "disable", "reset", "clear"]


def create_sql_router(session_manager: SessionManager) -> APIRouter:
    router = APIRouter(prefix="/api/sessions", tags=["sql"])

    @router.post("", response_model=SqlSessionResponse)
    async def create_session(request: SessionCreateRequest) -> dict[str, object]:
        try:
            session = await run_in_threadpool(session_manager.create, request.connectionId, request.password,
                                              request.expectedEndpoint, request.expectedParameters)
        except ProfileChangedError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        except UnknownConnectionError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except UnsupportedEngineError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        except Exception as error:
            details = session_manager.describe_error(request.connectionId, error)
            raise HTTPException(status_code=503, detail=f"Could not open the database session: {details}") from error
        profile = session.profile
        return {"sessionId": session.session_id, "connectionId": profile.id, "name": profile.name,
                "database": profile.database or None, "host": profile.host, "port": profile.port,
                "username": profile.username, "type": profile.type}

    @router.delete("/{session_id}", status_code=204)
    async def close_session(session_id: str) -> Response:
        await run_in_threadpool(session_manager.close, session_id)
        return Response(status_code=204)

    @router.post("/{session_id}/execute")
    async def execute(session_id: str, request: SqlExecuteRequest) -> dict[str, object]:
        session = session_manager.get(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="SQL session not found. Reload to start a new session.")
        if not request.sql.strip():
            raise HTTPException(status_code=400, detail="SQL statement must not be empty.")
        return await run_in_threadpool(execute_sql, session, request.sql)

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
    def administration_page(session_id: str, page_id: str) -> dict[str, object]:
        session = administration_session(session_id)
        provider = session.plugin.administration
        if provider is None or not any(page.id == page_id and page.kind != "planned" for page in provider.pages):
            raise HTTPException(404, "This connector does not provide that administration page.")
        if not session.lock.acquire(timeout=2):
            raise HTTPException(409, "Session busy. Refresh after the running query finishes.")
        try:
            if session.closed:
                raise HTTPException(404, "Session closed. Reconnect to view administration.")
            try:
                sample = provider.read(session.connection, page_id)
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
