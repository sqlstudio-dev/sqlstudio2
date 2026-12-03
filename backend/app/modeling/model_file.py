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

"""The ``.sqlmodel`` file: a versioned JSON document describing an offline database model.

Layout (version 1)::

    {"format": "endless.sqlmodel", "version": 1,
     "model": {"id", "name", "description", "author", "engine": {"plugin", "version"}, "defaultSchema", "settings",
               "createdAt", "modifiedAt", "revision"},
     "schemas": [{"id", "name", "tables": [{"id", "definition": <table designer draft>}]}],
     "diagrams": [{"id", "name", "placements": [...], "viewport": {"x", "y", "zoom"}}]}

Every object has a stable id that never derives from its name. Files never contain passwords or connection details.
Writes are atomic: a temporary file in the same folder is flushed, synced and moved over the target.
"""

import json
import os
import tempfile
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from app.models.responses import TableDraftModel

FORMAT = "endless.sqlmodel"
VERSION = 1
EXTENSION = ".sqlmodel"
#: Larger files are refused before parsing; a model is structure only, never data.
MAX_FILE_BYTES = 50 * 1024 * 1024

Reason = Literal["missing", "corrupt", "unsupported", "invalid", "conflict", "exists", "path"]


class ModelFileError(Exception):
    """A model file that cannot be used, with a reason the editor shows and acts on."""

    def __init__(self, reason: Reason, message: str) -> None:
        super().__init__(message)
        self.reason = reason


Id = Field(min_length=1, max_length=64)


class EngineModel(BaseModel):
    plugin: str = Field(min_length=1, max_length=64)
    version: str = Field(min_length=1, max_length=64)


class ModelInfo(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Id
    name: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=10_000)
    author: str = Field(default="", max_length=200)
    engine: EngineModel
    defaultSchema: str = Field(min_length=1, max_length=512)
    #: Model-wide defaults (character set, collation …) as the target plugin names them.
    settings: dict[str, bool | int | str] = Field(default_factory=dict, max_length=64)
    createdAt: str = Field(max_length=40)
    modifiedAt: str = Field(max_length=40)
    #: Increases with every save; a save based on an older revision is refused (another window saved meanwhile).
    revision: int = Field(default=0, ge=0)


class ModelTable(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Id
    definition: TableDraftModel


class ModelSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Id
    name: str = Field(min_length=1, max_length=512)
    tables: list[ModelTable] = Field(default_factory=list, max_length=20_000)


class Viewport(BaseModel):
    x: float = 0
    y: float = 0
    zoom: float = Field(default=1, gt=0, le=10)


class Diagram(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Id
    name: str = Field(min_length=1, max_length=200)
    #: Positions of model objects on this diagram; each references an object id (milestone 2 fills them).
    placements: list[dict[str, Any]] = Field(default_factory=list, max_length=50_000)
    viewport: Viewport = Field(default_factory=Viewport)


class ModelDocument(BaseModel):
    model_config = ConfigDict(extra="forbid")

    format: Literal["endless.sqlmodel"]
    version: Literal[1]
    model: ModelInfo
    schemas: list[ModelSchema] = Field(min_length=1, max_length=1000)
    diagrams: list[Diagram] = Field(min_length=1, max_length=1000)

    @model_validator(mode="after")
    def ids_unique(self) -> "ModelDocument":
        ids = [self.model.id, *(schema.id for schema in self.schemas), *(table.id for schema in self.schemas for table in schema.tables),
               *(diagram.id for diagram in self.diagrams)]
        if len(ids) != len(set(ids)):
            raise ValueError("Object ids must be unique within a model.")
        names = [schema.name.casefold() for schema in self.schemas]
        if len(names) != len(set(names)):
            raise ValueError("Schema names must be unique within a model.")
        return self


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def new_id() -> str:
    return str(uuid4())


def new_document(name: str, engine: str, engine_version: str, default_schema: str, description: str = "", author: str = "",
                 settings: dict[str, bool | int | str] | None = None) -> dict[str, Any]:
    """An empty model with its default schema and one diagram."""
    stamp = now()
    document = {
        "format": FORMAT, "version": VERSION,
        "model": {"id": new_id(), "name": name, "description": description, "author": author, "engine": {"plugin": engine, "version": engine_version},
                  "defaultSchema": default_schema, "settings": settings or {}, "createdAt": stamp, "modifiedAt": stamp, "revision": 0},
        "schemas": [{"id": new_id(), "name": default_schema, "tables": []}],
        "diagrams": [{"id": new_id(), "name": "Main diagram", "placements": [], "viewport": {"x": 0, "y": 0, "zoom": 1}}],
    }
    return validate_document(document)


#: Upgrades from an older file version to the next one. Version 1 is the first; later versions add their step here.
MIGRATIONS: dict[int, Callable[[dict[str, Any]], dict[str, Any]]] = {}


def migrate(data: dict[str, Any]) -> dict[str, Any]:
    version = data.get("version")
    if not isinstance(version, int) or version < 1:
        raise ModelFileError("corrupt", "The file has no valid format version.")
    if version > VERSION:
        raise ModelFileError("unsupported", f"The model was saved by a newer version of the application (file version {version}).")
    while version < VERSION:
        data = MIGRATIONS[version](data)
        version = data["version"]
    return data


def validate_document(data: Any) -> dict[str, Any]:
    """The document checked and normalised; raises ``ModelFileError('invalid')`` with the first problem."""
    if not isinstance(data, dict) or data.get("format") != FORMAT:
        raise ModelFileError("invalid", "This is not an Endless model file.")
    try:
        return ModelDocument.model_validate(migrate(data)).model_dump(mode="json", by_alias=True)
    except ValidationError as error:
        first = error.errors()[0]
        location = ".".join(str(part) for part in first["loc"])
        raise ModelFileError("invalid", f"The model is not valid: {location}: {first['msg']}") from error


def check_path(path: str | Path) -> Path:
    """An absolute ``.sqlmodel`` path; anything else is refused before the file system is touched."""
    candidate = Path(path).expanduser()
    if not candidate.is_absolute():
        raise ModelFileError("path", "Give the model file's full path.")
    if candidate.suffix.lower() != EXTENSION:
        raise ModelFileError("path", f"Model files end with {EXTENSION}.")
    return candidate.resolve()


def read_model(path: str | Path) -> dict[str, Any]:
    target = check_path(path)
    try:
        size = target.stat().st_size
    except FileNotFoundError as error:
        raise ModelFileError("missing", f"{target} does not exist.") from error
    if size > MAX_FILE_BYTES:
        raise ModelFileError("corrupt", f"{target.name} is larger than {MAX_FILE_BYTES // (1024 * 1024)} MB and is not a model file.")
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ModelFileError("corrupt", f"{target.name} is damaged and cannot be read ({error}).") from error
    return validate_document(data)


def write_model(path: str | Path, document: dict[str, Any]) -> None:
    """Writes atomically: the target is either the old or the new complete file, never a partial one."""
    target = check_path(path)
    content = json.dumps(document, ensure_ascii=False, indent=2) + "\n"
    target.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(prefix=f".{target.stem}.", suffix=".tmp", dir=target.parent)
    try:
        with os.fdopen(handle, "w", encoding="utf-8", newline="\n") as file:
            file.write(content)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, target)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


def summary(path: Path, document: dict[str, Any]) -> dict[str, Any]:
    """What a model card shows."""
    model = document["model"]
    return {"path": str(path), "id": model["id"], "name": model["name"], "description": model["description"],
            "engine": model["engine"]["plugin"], "engineVersion": model["engine"]["version"], "modifiedAt": model["modifiedAt"],
            "schemaCount": len(document["schemas"]), "tableCount": sum(len(schema["tables"]) for schema in document["schemas"]),
            "diagramCount": len(document["diagrams"])}
