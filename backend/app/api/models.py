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

"""Offline database models: ``/api/models``. No connection or credentials are involved."""

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from app.modeling.engineering import engineer_model
from app.modeling.model_file import ModelDocument, ModelFileError, new_document, summary
from app.models.responses import TableDraftModel
from app.plugins.base import UnsupportedCapabilityError
from app.plugins.table_designer import DesignerContext, TableDesigner
from app.modeling.model_library import ModelLibrary
from app.plugins.loader import PluginRegistry

#: How each file problem is answered: missing → 404, conflicts and existing files → 409, unreadable or invalid → 422.
_STATUS = {"missing": 404, "conflict": 409, "exists": 409, "corrupt": 422, "invalid": 422, "unsupported": 422, "path": 400}

Path = Field(min_length=1, max_length=4096)


class CreateModelRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=10_000)
    author: str = Field(default="", max_length=200)
    engine: str = Field(min_length=1, max_length=64)
    engineVersion: str = Field(min_length=1, max_length=64)
    defaultSchema: str = Field(min_length=1, max_length=512)
    #: Folder for the new file; the models folder when empty.
    directory: str | None = Field(default=None, max_length=4096)


class PathRequest(BaseModel):
    path: str = Path


class SaveRequest(PathRequest):
    document: dict[str, Any]
    #: The revision the editor loaded; null saves without the check (a new file).
    baseRevision: int | None = None


class SaveAsRequest(PathRequest):
    document: dict[str, Any]
    overwrite: bool = False


class RenameRequest(PathRequest):
    name: str = Field(min_length=1, max_length=200)
    renameFile: bool = True


class ImportRequest(BaseModel):
    document: Any
    directory: str | None = Field(default=None, max_length=4096)


class RecoveryRequest(BaseModel):
    document: dict[str, Any]


class OfflineDesignerRequest(BaseModel):
    engine: str = Field(min_length=1, max_length=64)
    version: str = Field(min_length=1, max_length=64)


class OfflinePlanRequest(OfflineDesignerRequest):
    draft: TableDraftModel
    original: TableDraftModel | None = None
    # Model tables the draft's foreign keys reference, so their column types can be checked offline.
    references: list[TableDraftModel] = Field(default_factory=list, max_length=500)


class DiscardRecoveryRequest(BaseModel):
    modelId: str = Field(min_length=1, max_length=64)


class EngineeringRequest(BaseModel):
    document: ModelDocument
    generateSql: bool = False


def create_models_router(library: ModelLibrary, plugins: PluginRegistry) -> APIRouter:
    router = APIRouter(prefix="/api/models", tags=["models"])

    async def call(function, *args):
        try:
            return await run_in_threadpool(function, *args)
        except ModelFileError as error:
            raise HTTPException(status_code=_STATUS[error.reason], detail=str(error)) from error
        except OSError as error:
            raise HTTPException(status_code=500, detail=f"The file system refused the operation: {error.strerror or error}.") from error

    def opened(path, document, recovery=None) -> dict[str, Any]:
        return {"path": str(path), "document": document, "summary": summary(path, document), "recovery": recovery}

    def engines() -> list[dict[str, Any]]:
        # Engines a model can target: installed plugins with a table designer and declared offline versions.
        return [{"id": plugin.id, "name": plugin.name, "versions": list(plugin.modeling_versions())}
                for plugin in plugins if plugin.table_designer() is not None and plugin.modeling_versions()]

    @router.get("")
    async def home() -> dict[str, Any]:
        return {"directory": str(library.models_dir), "recents": await call(library.recents), "engines": engines()}

    @router.get("/files")
    async def files() -> list[dict[str, Any]]:
        return await call(library.files)

    @router.post("", status_code=201)
    async def create(request: CreateModelRequest) -> dict[str, Any]:
        engine = next((item for item in engines() if item["id"] == request.engine), None)
        if engine is None:
            raise HTTPException(status_code=400, detail=f"No installed plugin can model {request.engine} databases.")
        if request.engineVersion not in {version["id"] for version in engine["versions"]}:
            raise HTTPException(status_code=400, detail=f"{engine['name']} does not offer the version {request.engineVersion}.")
        document = new_document(request.name.strip(), request.engine, request.engineVersion, request.defaultSchema.strip(),
                                request.description, request.author.strip())
        path, document = await call(library.create, document, request.directory or None)
        return opened(path, document)

    @router.post("/open")
    async def open_model(request: PathRequest) -> dict[str, Any]:
        return opened(*await call(library.open, request.path))

    @router.post("/read")
    async def read(request: PathRequest) -> dict[str, Any]:
        document = await call(library.read, request.path)
        return {"path": request.path, "document": document}

    @router.post("/save")
    async def save(request: SaveRequest) -> dict[str, Any]:
        document = await call(library.save, request.path, request.document, request.baseRevision)
        return {"path": request.path, "document": document}

    @router.post("/save-as")
    async def save_as(request: SaveAsRequest) -> dict[str, Any]:
        return opened(*await call(library.save_as, request.path, request.document, request.overwrite))

    @router.post("/rename")
    async def rename(request: RenameRequest) -> dict[str, Any]:
        return opened(*await call(library.rename, request.path, request.name.strip(), request.renameFile))

    @router.post("/duplicate")
    async def duplicate(request: PathRequest) -> dict[str, Any]:
        return opened(*await call(library.duplicate, request.path))

    @router.post("/import", status_code=201)
    async def import_model(request: ImportRequest) -> dict[str, Any]:
        return opened(*await call(library.import_document, request.document, request.directory or None))

    @router.post("/delete")
    async def delete(request: PathRequest) -> dict[str, str]:
        await call(library.delete, request.path)
        return {"status": "deleted"}

    @router.post("/recents/remove")
    async def remove_recent(request: PathRequest) -> dict[str, str]:
        await call(library.remove_recent, request.path)
        return {"status": "removed"}

    @router.post("/reveal")
    async def reveal(request: PathRequest) -> dict[str, str]:
        await call(library.reveal, request.path)
        return {"status": "shown"}

    @router.put("/recovery")
    async def write_recovery(request: RecoveryRequest) -> dict[str, str]:
        await call(library.write_recovery, request.document)
        return {"status": "saved"}

    @router.post("/recovery/discard")
    async def discard_recovery(request: DiscardRecoveryRequest) -> dict[str, str]:
        await call(library.discard_recovery, request.modelId)
        return {"status": "discarded"}

    def offline(engine: str, version: str) -> tuple[TableDesigner, DesignerContext]:
        plugin = plugins.for_type(engine)
        designer = plugin.table_designer() if plugin else None
        if designer is None or version not in {item["id"] for item in plugin.modeling_versions()}:
            raise HTTPException(status_code=400, detail=f"No installed plugin can model {engine} {version}.")
        try:
            return designer, designer.offline_context(version)
        except (UnsupportedCapabilityError, ValueError) as error:
            raise HTTPException(status_code=400, detail=str(error)) from error

    @router.post("/engineering")
    async def engineering(request: EngineeringRequest) -> dict[str, Any]:
        target = request.document.model.engine
        designer, context = offline(target.plugin, target.version)
        try:
            return await run_in_threadpool(engineer_model, request.document, designer, context, request.generateSql)
        except UnsupportedCapabilityError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error

    @router.post("/designer/capabilities")
    async def offline_capabilities(request: OfflineDesignerRequest) -> dict[str, Any]:
        """The table designer's capabilities for a model's target engine and version, resolved without a server."""
        designer, context = offline(request.engine, request.version)
        return {"type": "capabilities", "capabilities": designer.capabilities(context).to_json()}

    @router.post("/designer/plan")
    async def offline_plan(request: OfflinePlanRequest) -> dict[str, Any]:
        """Validates a model table with the target plugin and returns the SQL it would produce; runs nothing."""
        designer, context = offline(request.engine, request.version)
        references = designer.model_references(designer.capabilities(context), (table.to_draft() for table in request.references))
        plan = designer.plan(context, request.draft.to_draft(), request.original.to_draft() if request.original else None, references)
        return {"type": "plan", "issues": [issue.to_json() for issue in plan.issues], "statements": plan.statements,
                "warnings": [warning.to_json() for warning in plan.warnings], "script": plan.script}

    return router
