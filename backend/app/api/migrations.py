"""Migration wizard: ``/api/migrations``. Projects, read-only server probes and metadata jobs.

Connections are the existing SQL sessions (``/api/sessions``) that the wizard opens with the user's password; nothing here
stores credentials. Jobs run in the backend and outlive the page that started them; the wizard polls their status.
"""

import threading
from typing import Any, Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from app.database.session import SqlSession
from app.database.session_manager import SessionManager
from app.migration import conversion, discovery, execution
from app.migration.execution import ExecutionRefused, ExecutionStore
from app.migration.jobs import FINAL_STATUSES, JobConflict, JobRunner
from app.migration.projects import ProjectError, ProjectStore
from app.models.responses import TableDraftModel
from app.plugins.base import UnsupportedCapabilityError
from app.plugins.loader import PluginRegistry
from app.services.table_designer_service import DesignerUnavailable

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


class EndpointSpec(BaseModel):
    """A server by what its probe reported; ``sessionId`` uses the live session's discovered catalog when it is open."""

    engine: str = Field(min_length=1, max_length=64)
    product: str = Field(default="", max_length=64)
    versionNumbers: list[int] = Field(default_factory=list, max_length=6)
    sessionId: str | None = Field(default=None, max_length=64)


class TableEntry(BaseModel):
    name: str = Field(max_length=512)
    definition: TableDraftModel
    checks: list[dict[str, Any]] = Field(default_factory=list, max_length=500)


class ModuleEntry(BaseModel):
    name: str = Field(max_length=512)
    kind: Literal["view", "procedure", "function"]
    definition: str | None = Field(default=None, max_length=4_000_000)


class SequenceEntry(BaseModel):
    name: str = Field(max_length=512)
    dataType: str = Field(max_length=128)
    start: str = Field(max_length=64)
    increment: str = Field(max_length=64)
    minimum: str = Field(max_length=64)
    maximum: str = Field(max_length=64)
    cycle: bool = False


class SchemaEntry(BaseModel):
    name: str = Field(max_length=512)
    tables: list[TableEntry] = Field(default_factory=list, max_length=20_000)
    views: list[ModuleEntry] = Field(default_factory=list, max_length=20_000)
    routines: list[ModuleEntry] = Field(default_factory=list, max_length=20_000)
    sequences: list[SequenceEntry] = Field(default_factory=list, max_length=5_000)


class MappingEntry(BaseModel):
    source: str = Field(max_length=512)
    target: str = Field(min_length=1, max_length=512)


class OverrideModel(BaseModel):
    draft: TableDraftModel | None = None
    sql: str | None = Field(default=None, max_length=4_000_000)
    excluded: bool = False
    basis: str | None = Field(default=None, max_length=64)


class ConvertRequest(BaseModel):
    source: EndpointSpec
    target: EndpointSpec
    mappings: list[MappingEntry] = Field(max_length=1000)
    schemas: list[SchemaEntry] = Field(max_length=1000)
    existingTargetSchemas: list[str] = Field(default_factory=list, max_length=50_000)
    overrides: dict[str, OverrideModel] = Field(default_factory=dict, max_length=100_000)


class TargetDesignerRequest(BaseModel):
    target: EndpointSpec


class TargetPlanRequest(TargetDesignerRequest):
    draft: TableDraftModel
    references: list[TableDraftModel] = Field(default_factory=list, max_length=5000)


class TargetIdentity(BaseModel):
    instance: str = Field(min_length=1, max_length=512)
    database: str | None = Field(default=None, max_length=512)


class PreflightRequest(BaseModel):
    sessionId: str = Field(min_length=1, max_length=64)
    expected: TargetIdentity
    phases: list[dict[str, Any]] = Field(max_length=20)


class CreationOptions(BaseModel):
    existing: Literal["fail", "skip", "drop"] = "fail"
    errors: Literal["stop", "continue"] = "stop"
    verify: bool = True


class ExecuteRequest(BaseModel):
    #: One logical start (project, plan, attempt); repeating it returns the same execution.
    key: str = Field(min_length=1, max_length=300)
    projectId: str = Field(min_length=1, max_length=64)
    sessionId: str = Field(min_length=1, max_length=64)
    mode: Literal["schema-and-data", "schema-only", "data-only", "sql-export"]
    expected: TargetIdentity
    phases: list[dict[str, Any]] = Field(max_length=20)
    approvedFingerprint: str = Field(min_length=64, max_length=64)
    options: CreationOptions
    #: Keys of existing objects the user confirmed may be dropped; nothing else is ever dropped.
    confirmedDrops: list[str] = Field(default_factory=list, max_length=100_000)
    #: Plan item ids to run (a retry); all items when absent.
    only: list[str] | None = Field(default=None, max_length=100_000)
    retryOf: str | None = Field(default=None, max_length=64)


def create_migrations_router(store: ProjectStore, sessions: SessionManager, jobs: JobRunner, plugins: PluginRegistry,
                             executions: ExecutionStore | None = None) -> APIRouter:
    router = APIRouter(prefix="/api/migrations", tags=["migrations"])
    journals = executions or ExecutionStore(store.directory / "executions")
    #: Executions this backend started: id → (job id, execution); keys → execution id for repeated starts.
    running: dict[str, tuple[str, execution.Execution]] = {}
    by_key: dict[str, str] = {}
    registry_lock = threading.Lock()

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

    def endpoint(spec: EndpointSpec) -> conversion.Endpoint:
        plugin = plugins.for_type(spec.engine)
        if plugin is None or not plugin.migration_support():
            raise HTTPException(status_code=400, detail=f"No installed plugin can migrate {spec.engine} databases.")
        live = sessions.get(spec.sessionId) if spec.sessionId else None
        try:
            return conversion.resolve_endpoint(plugin, live, spec.product, tuple(spec.versionNumbers))
        except (UnsupportedCapabilityError, ValueError) as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        except DesignerUnavailable as error:
            raise HTTPException(status_code=409 if error.reason == "busy" else 503, detail=str(error)) from error

    def convert(request: ConvertRequest) -> dict[str, Any]:
        source, target = endpoint(request.source), endpoint(request.target)
        schemas = [{"name": schema.name,
                    "tables": [{"name": table.name, "definition": table.definition.to_draft(), "checks": table.checks} for table in schema.tables],
                    "views": [module.model_dump() for module in schema.views], "routines": [module.model_dump() for module in schema.routines],
                    "sequences": [sequence.model_dump() for sequence in schema.sequences]} for schema in request.schemas]
        overrides = {key: conversion.Override(draft=value.draft.to_draft() if value.draft else None, sql=value.sql, excluded=value.excluded,
                                              basis=value.basis) for key, value in request.overrides.items()}
        return conversion.Converter(conversion.Request(
            source=source, target=target, schema_map={mapping.source: mapping.target for mapping in request.mappings}, schemas=schemas,
            existing_target_schemas={name.casefold() for name in request.existingTargetSchemas}, overrides=overrides)).run()

    @router.post("/convert")
    async def convert_objects(request: ConvertRequest) -> dict[str, Any]:
        """Converts the chosen source objects for the target and plans their creation. Reads catalogs only; runs nothing."""
        return await run_in_threadpool(convert, request)

    @router.post("/designer/capabilities")
    async def target_capabilities(request: TargetDesignerRequest) -> dict[str, Any]:
        """The target's table designer capabilities, for editing converted tables."""
        target = await run_in_threadpool(endpoint, request.target)
        return {"type": "capabilities", "capabilities": target.capabilities.to_json()}

    @router.post("/designer/plan")
    async def target_plan(request: TargetPlanRequest) -> dict[str, Any]:
        """Validates an edited target table and returns the SQL it would produce. Runs nothing."""
        def build() -> dict[str, Any]:
            target = endpoint(request.target)
            references = target.designer.model_references(target.capabilities, (table.to_draft() for table in request.references))
            plan = target.designer.plan(target.context, request.draft.to_draft(), None, references)
            return {"type": "plan", "issues": [issue.to_json() for issue in plan.issues], "statements": plan.statements,
                    "warnings": [warning.to_json() for warning in plan.warnings], "script": plan.script}
        return await run_in_threadpool(build)

    def live_session(session_id: str) -> SqlSession:
        found = sessions.get(session_id)
        if found is None:
            raise HTTPException(status_code=404, detail="The target session has ended. Connect to the target again (step 03).")
        return found

    @router.post("/preflight")
    async def preflight(request: PreflightRequest) -> dict[str, Any]:
        """Identity, privileges and existing objects of the target for the plan. Reads catalogs only."""
        target = live_session(request.sessionId)
        try:
            return await run_in_threadpool(execution.check_target, target, request.expected.model_dump(), execution.plan_entries(request.phases))
        except DesignerUnavailable as error:
            raise HTTPException(status_code=409 if error.reason == "busy" else 503, detail=str(error)) from error

    @router.post("/executions", status_code=202)
    async def start_execution(request: ExecuteRequest) -> dict[str, Any]:
        """Runs an approved plan on the target. Checks the target again immediately before the first write."""
        if request.mode == "sql-export":
            raise HTTPException(status_code=400, detail="SQL script export never executes statements.")
        try:
            entries = execution.prepare(request.phases, request.approvedFingerprint)
        except ExecutionRefused as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        target = live_session(request.sessionId)
        identity = (request.expected.instance.casefold(), (request.expected.database or "").casefold())
        with registry_lock:
            if request.key in by_key:
                existing_id = by_key[request.key]
                return {"created": False, "execution": summary(existing_id)}
            for job_id, other in running.values():
                status = jobs.status(job_id)
                if status and status["status"] not in FINAL_STATUSES and (other.expected.get("instance", "").casefold(),
                                                                         (other.expected.get("database") or "").casefold()) == identity:
                    raise HTTPException(status_code=409, detail="Another execution is running against this target. Wait for it to finish.")
            execution_id = str(uuid4())
            work = execution.Execution(
                execution_id=execution_id, project_id=request.projectId, session=target, store=journals, entries=entries,
                fingerprint=request.approvedFingerprint, expected=request.expected.model_dump(), mode=request.mode,
                existing_policy=request.options.existing, error_policy=request.options.errors, verify=request.options.verify,
                confirmed_drops=frozenset(request.confirmedDrops), only=frozenset(request.only) if request.only is not None else None,
                retry_of=request.retryOf)
            try:
                job, _ = jobs.start("create-target", request.key, [target.session_id], work)
            except JobConflict as error:
                raise HTTPException(status_code=409, detail=str(error)) from error
            running[execution_id] = (job.id, work)
            by_key[request.key] = execution_id
        return {"created": True, "execution": {"id": execution_id, "status": "running"}}

    def summary(execution_id: str) -> dict[str, Any]:
        live = running.get(execution_id)
        job = jobs.status(live[0]) if live else None
        try:
            records = journals.read(execution_id)
        except KeyError as error:
            if job is not None:  # started, journal not written yet
                return {"id": execution_id, "status": job["status"], "items": [], "counts": {}, "progress": job["progress"]}
            raise HTTPException(status_code=404, detail="Unknown execution.") from error
        if not records:
            return {"id": execution_id, "status": "running", "items": [], "counts": {}}
        result = execution.summarize(records, job["status"] if job and job["status"] not in FINAL_STATUSES else None)
        if job is not None:
            result["progress"] = job["progress"]
            result["log"] = job["log"]
        return result

    @router.get("/executions/{execution_id}")
    async def execution_status(execution_id: str) -> dict[str, Any]:
        """The execution as its journal records it: per object and statement, verification, outcome. Works after restarts."""
        try:
            return await run_in_threadpool(summary, execution_id)
        except KeyError as error:
            raise HTTPException(status_code=404, detail="Unknown execution.") from error

    @router.post("/executions/{execution_id}/cancel")
    async def cancel_execution(execution_id: str) -> dict[str, Any]:
        """Stops after the running statement, and asks the server to abort that statement. Applied statements stay."""
        live = running.get(execution_id)
        if live is None:
            raise HTTPException(status_code=404, detail="This execution is not running in this backend.")
        job_id, work = live
        jobs.cancel(job_id)
        if work.running.is_set():
            try:
                await run_in_threadpool(work.session.cancel)
            except Exception:  # noqa: BLE001 - the cooperative cancel still stops before the next statement
                pass
        return await run_in_threadpool(summary, execution_id)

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
