"""Migration wizard: ``/api/migrations``. Projects, read-only server probes and metadata jobs.

Connections are the existing SQL sessions (``/api/sessions``) that the wizard opens with the user's password; nothing here
stores credentials. Jobs run in the backend and outlive the page that started them; the wizard polls their status.
"""

from typing import Any, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from app.database.session import SqlSession
from app.database.session_manager import SessionManager
from app.migration import discovery
from app.migration.jobs import JobConflict, JobRunner
from app.migration.projects import ProjectError, ProjectStore
from app.plugins.loader import PluginRegistry

_STATUS = {"missing": 404, "conflict": 409, "invalid": 422, "corrupt": 422}


class NameRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)


class SaveRequest(BaseModel):
    document: dict[str, Any]
    baseRevision: int = Field(ge=0)


class ProbeRequest(BaseModel):
    sessionId: str = Field(min_length=1, max_length=64)
    role: Literal["source", "target"]


class ListSchemasJob(BaseModel):
    kind: Literal["list-schemas"]
    #: Identifies one logical request (project, step and revision); starting the same key again returns the same job.
    key: str = Field(min_length=1, max_length=300)
    sourceSessionId: str = Field(min_length=1, max_length=64)
    targetSessionId: str | None = Field(default=None, max_length=64)


class IntrospectJob(BaseModel):
    kind: Literal["introspect"]
    key: str = Field(min_length=1, max_length=300)
    sourceSessionId: str = Field(min_length=1, max_length=64)
    schemas: list[str] = Field(min_length=1, max_length=1000)


def create_migrations_router(store: ProjectStore, sessions: SessionManager, jobs: JobRunner, plugins: PluginRegistry) -> APIRouter:
    router = APIRouter(prefix="/api/migrations", tags=["migrations"])

    async def call(function, *args):
        try:
            return await run_in_threadpool(function, *args)
        except ProjectError as error:
            raise HTTPException(status_code=_STATUS[error.reason], detail=str(error)) from error
        except OSError as error:
            raise HTTPException(status_code=500, detail=f"The file system refused the operation: {error.strerror or error}.") from error

    def session(session_id: str) -> SqlSession:
        found = sessions.get(session_id)
        if found is None:
            raise HTTPException(status_code=404, detail="The database session has ended. Test the connection again.")
        return found

    @router.get("")
    async def home() -> dict[str, Any]:
        engines = [{"id": plugin.id, "name": plugin.name, "available": plugin.availability() is None}
                   for plugin in plugins if plugin.migration_support()]
        return {"directory": str(store.directory), "projects": await call(store.list), "engines": engines}

    @router.get("/history")
    async def history() -> list[dict[str, Any]]:
        return await call(store.history)

    @router.post("/projects", status_code=201)
    async def create(request: NameRequest) -> dict[str, Any]:
        return await call(store.create, request.name.strip())

    @router.get("/projects/{project_id}")
    async def open_project(project_id: str) -> dict[str, Any]:
        return await call(store.open, project_id)

    @router.put("/projects/{project_id}")
    async def save(project_id: str, request: SaveRequest) -> dict[str, Any]:
        return await call(store.save, project_id, request.document, request.baseRevision)

    @router.post("/projects/{project_id}/rename")
    async def rename(project_id: str, request: NameRequest) -> dict[str, Any]:
        return await call(store.rename, project_id, request.name.strip())

    @router.post("/projects/{project_id}/duplicate", status_code=201)
    async def duplicate(project_id: str) -> dict[str, Any]:
        return await call(store.duplicate, project_id)

    @router.delete("/projects/{project_id}", status_code=204)
    async def delete(project_id: str) -> None:
        await call(store.delete, project_id)

    @router.post("/probe")
    async def probe(request: ProbeRequest) -> dict[str, Any]:
        """Version, capabilities, identity and privileges of a session's server. Read-only."""
        try:
            return {"type": "probe", "probe": await run_in_threadpool(discovery.probe, session(request.sessionId), request.role)}
        except discovery.ProbeFailed as error:
            return {"type": "error", "error": {"reason": error.reason, "message": str(error)}}

    @router.post("/jobs", status_code=202)
    async def start_job(request: ListSchemasJob | IntrospectJob) -> dict[str, Any]:
        source = session(request.sourceSessionId)
        if isinstance(request, ListSchemasJob):
            target = session(request.targetSessionId) if request.targetSessionId else None
            work = discovery.list_schemas(source, target)
            used = [source.session_id] + ([target.session_id] if target else [])
        else:
            work = discovery.introspect(source, list(dict.fromkeys(request.schemas)))
            used = [source.session_id]
        try:
            job, created = jobs.start(request.kind, request.key, used, work)
        except JobConflict as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        return {"created": created, "job": jobs.status(job.id)}

    @router.get("/jobs/{job_id}")
    async def job_status(job_id: str, result: bool = False) -> dict[str, Any]:
        """A job's progress and log; with ``result=true`` also its result once it has finished."""
        found = jobs.get(job_id) if result else jobs.status(job_id)
        if found is None:
            raise HTTPException(status_code=404, detail="The backend no longer knows this job; it was interrupted by a restart.")
        return found

    @router.post("/jobs/{job_id}/cancel")
    async def cancel_job(job_id: str) -> dict[str, Any]:
        found = jobs.cancel(job_id)
        if found is None:
            raise HTTPException(status_code=404, detail="The backend no longer knows this job.")
        return found

    return router
