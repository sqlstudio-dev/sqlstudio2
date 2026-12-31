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

from datetime import date, datetime, time, timedelta
from decimal import Decimal
from math import isfinite
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationInfo, field_validator, model_validator

from app.database.connection_store import valid_grant_username
from app.plugins.table_designer import (ColumnDraft, Computed, DefaultValue, ForeignKeyColumn, ForeignKeyDraft, IndexColumn, IndexDraft,
                                        PartitionDefinition, PartitioningDraft, TableDraft, TriggerDraft)


class SqlExecuteRequest(BaseModel):
    sql: str = Field(min_length=1, max_length=1_000_000)


class SessionCreateRequest(BaseModel):
    expectedParameters: dict[str, str] | None = None
    connectionId: str = Field(min_length=1, max_length=200)
    password: str = Field(default="", max_length=1024)
    expectedEndpoint: tuple[str, str, int, str, str] | tuple[str, str, int, str, str, str | None] | None = None


class SqlSessionResponse(BaseModel):
    sessionId: str
    connectionId: str
    name: str
    database: str | None
    host: str
    port: int
    username: str
    type: str


class VerifiedTLSRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    caFile: str = Field(default="", max_length=4096)


class ConnectionCreateRequest(BaseModel):
    parameters: dict[str, str] = Field(default_factory=dict, max_length=32)
    name: str = Field(min_length=1, max_length=120)
    type: str = Field(min_length=1, max_length=40)
    host: str = Field(min_length=1, max_length=255)
    port: int = Field(ge=0, le=65535)
    username: str = Field(default="", max_length=128)
    database: str = Field(default="", max_length=4096)
    tls: VerifiedTLSRequest | None = None


class McpExpectedEndpoint(BaseModel):
    """The endpoint the user saw when opening the sharing dialog; a grant is refused if it changed since."""

    # Compared for equality only, so no length or count limits: imported profiles may exceed the create limits.
    model_config = ConfigDict(extra="forbid")
    host: str
    port: int = Field(ge=0, le=65535)
    username: str = ""
    database: str = ""
    tls: VerifiedTLSRequest | None = None
    parameters: dict[str, str] = Field(default_factory=dict)


class McpAccessRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    access: Literal["none", "read", "write"]
    label: str = Field(default="", max_length=4096)
    username: str = Field(default="", max_length=128, repr=False)
    expected: McpExpectedEndpoint | None = None
    password: str | None = Field(default=None, max_length=4096, repr=False)
    #: Required without a new password when the grant exists: carry its saved password over (True) or drop it (False).
    keepPassword: bool | None = None

    @field_validator("username", mode="before")
    @classmethod
    def clean_username(cls, value: object, info: ValidationInfo) -> str:
        if info.data.get("access") == "none":
            return ""
        if not isinstance(value, str) or not valid_grant_username(value):
            raise ValueError("Invalid database user.")
        return value.strip()

    @model_validator(mode="after")
    def keep_or_replace(self) -> "McpAccessRequest":
        if self.keepPassword and (self.password or self.access != "read"):
            raise ValueError("Only a grant without a new password can keep the saved one.")
        return self


class ConnectionImportRequest(BaseModel):
    xml: str = Field(min_length=1, max_length=5_000_000)


class MetadataRequestModel(BaseModel):
    """One level of the schema tree. Names are passed to the driver as parameters, never interpolated."""

    model_config = ConfigDict(populate_by_name=True)

    kind: Literal["schemas", "tables", "views", "procedures", "functions", "columns", "indexes", "foreignKeys", "triggers"]
    # ``schema`` would shadow a BaseModel attribute, hence the alias.
    schema_name: str | None = Field(default=None, alias="schema", min_length=1, max_length=256)
    table: str | None = Field(default=None, min_length=1, max_length=256)
    filter: str | None = Field(default=None, max_length=256)
    offset: int = Field(default=0, ge=0, le=10_000_000)
    limit: int = Field(default=500, ge=1, le=1000)

    @model_validator(mode="after")
    def owners_present(self) -> "MetadataRequestModel":
        if self.kind != "schemas" and not self.schema_name:
            raise ValueError(f"Listing {self.kind} needs a schema.")
        if self.kind in ("columns", "indexes", "foreignKeys", "triggers") and not self.table:
            raise ValueError(f"Listing {self.kind} needs a table.")
        return self


class TimeSeriesQueryRequest(BaseModel):
    """Server-side window or bucket aggregation over a read-only user query."""

    sql: str = Field(min_length=1, max_length=1_000_000)
    timeColumn: str = Field(min_length=1, max_length=255)
    valueColumns: list[str] = Field(default_factory=list, max_length=64)
    groupColumn: str | None = Field(default=None, max_length=255)
    aggregation: Literal["avg", "sum", "min", "max", "count"] = "avg"
    intervalSeconds: int | None = Field(default=None, ge=1, le=31_536_000)
    since: str | None = Field(default=None, max_length=64)
    until: str | None = Field(default=None, max_length=64)
    sinceExclusive: bool = False
    limit: int | None = Field(default=None, ge=1, le=1_000_000)


def cell_to_json(value: Any) -> Any:
    if value is None or isinstance(value, (str, bool)):
        return value
    if isinstance(value, int):
        # JavaScript numbers cannot represent all BIGINT values exactly.
        return value if abs(value) <= 2**53 - 1 else str(value)
    if isinstance(value, float):
        return value if isfinite(value) else str(value)
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {"binary": True, "size": len(value)}
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    if isinstance(value, timedelta):
        # MySQL TIME also represents durations outside the 24-hour clock.
        return str(value)
    return str(value)


# --- table designer -------------------------------------------------------------------------------------------------

Text = Annotated[str, Field(max_length=1024)]
LongText = Annotated[str, Field(max_length=65536)]
Id = Annotated[str, Field(min_length=1, max_length=64)]
ParamValueModel = int | Text | Annotated[list[Text], Field(max_length=65535)]
AttributeValueModel = bool | int | Text
#: Facts a designer read from the server (constraint names …), returned unchanged; small JSON values only.
OriginModel = Annotated[dict[str, Any], Field(max_length=16)]


class DefaultValueModel(BaseModel):
    kind: Literal["none", "null", "literal", "expression"] = "none"
    value: str = Field(default="", max_length=8000)


class ComputedModel(BaseModel):
    expression: str = Field(max_length=8000)
    persisted: bool = False


class ColumnDraftModel(BaseModel):
    id: Id
    name: str = Field(max_length=512)
    typeId: str | None = Field(default=None, max_length=512)
    params: dict[str, ParamValueModel] = Field(default_factory=dict, max_length=16)
    primaryKey: bool = False
    notNull: bool = False
    unique: bool = False
    default: DefaultValueModel = Field(default_factory=DefaultValueModel)
    comment: str = Field(default="", max_length=8000)
    attributes: dict[str, AttributeValueModel] = Field(default_factory=dict, max_length=32)
    computed: ComputedModel | None = None
    origin: OriginModel = Field(default_factory=dict)


class IndexColumnModel(BaseModel):
    columnId: Id
    descending: bool = False
    length: int | None = Field(default=None, ge=0, le=65535)


class IndexDraftModel(BaseModel):
    id: Id
    name: str = Field(max_length=512)
    typeId: str = Field(max_length=64)
    columns: list[IndexColumnModel] = Field(default_factory=list, max_length=64)
    unique: bool = False
    constraint: bool = False
    included: list[Id] = Field(default_factory=list, max_length=1024)
    filter: str = Field(default="", max_length=8000)
    comment: str = Field(default="", max_length=2048)
    origin: OriginModel = Field(default_factory=dict)


class ForeignKeyColumnModel(BaseModel):
    columnId: Id
    referencedColumn: str = Field(default="", max_length=512)


class ForeignKeyDraftModel(BaseModel):
    id: Id
    name: str = Field(max_length=512)
    referencedSchema: str = Field(default="", max_length=512)
    referencedTable: str = Field(default="", max_length=512)
    columns: list[ForeignKeyColumnModel] = Field(default_factory=list, max_length=64)
    onDelete: str = Field(default="", max_length=32)
    onUpdate: str = Field(default="", max_length=32)
    origin: OriginModel = Field(default_factory=dict)


class TriggerDraftModel(BaseModel):
    id: Id
    name: str = Field(max_length=512)
    timing: str = Field(max_length=32)
    events: list[Annotated[str, Field(max_length=32)]] = Field(default_factory=list, max_length=8)
    body: str = Field(default="", max_length=1_000_000)
    origin: OriginModel = Field(default_factory=dict)


class PartitionDefinitionModel(BaseModel):
    id: Id
    name: str = Field(default="", max_length=512)
    values: str = Field(default="", max_length=8000)


class PartitioningDraftModel(BaseModel):
    strategy: str = Field(max_length=64)
    expression: str = Field(default="", max_length=8000)
    columns: list[Id] = Field(default_factory=list, max_length=16)
    count: int | None = Field(default=None, ge=0, le=1_000_000)
    partitions: list[PartitionDefinitionModel] = Field(default_factory=list, max_length=15000)
    settings: dict[str, AttributeValueModel] = Field(default_factory=dict, max_length=16)


def _unique(items: list, what: str) -> None:
    if len({item.id for item in items}) != len(items):
        raise ValueError(f"{what} ids must be unique.")


class TableDraftModel(BaseModel):
    """A table definition: a new table's draft, or an existing table as read and as edited. Names are checked by the designer."""

    model_config = ConfigDict(populate_by_name=True)

    schema_name: str = Field(alias="schema", max_length=512)
    name: str = Field(max_length=512)
    comment: str = Field(default="", max_length=8000)
    options: dict[str, AttributeValueModel] = Field(default_factory=dict, max_length=32)
    columns: list[ColumnDraftModel] = Field(default_factory=list, max_length=4096)
    indexes: list[IndexDraftModel] = Field(default_factory=list, max_length=1000)
    foreignKeys: list[ForeignKeyDraftModel] = Field(default_factory=list, max_length=1000)
    triggers: list[TriggerDraftModel] = Field(default_factory=list, max_length=200)
    partitioning: PartitioningDraftModel | None = None
    origin: OriginModel = Field(default_factory=dict)

    @model_validator(mode="after")
    def ids_unique(self) -> "TableDraftModel":
        for items, what in ((self.columns, "Column"), (self.indexes, "Index"), (self.foreignKeys, "Foreign key"), (self.triggers, "Trigger")):
            _unique(items, what)
        return self

    def to_draft(self) -> TableDraft:
        partitioning = self.partitioning
        return TableDraft(
            schema=self.schema_name, name=self.name, comment=self.comment, options=dict(self.options), origin=dict(self.origin),
            columns=tuple(ColumnDraft(
                id=column.id, name=column.name, type_id=column.typeId, params=dict(column.params), primary_key=column.primaryKey,
                not_null=column.notNull, unique=column.unique, default=DefaultValue(column.default.kind, column.default.value),
                comment=column.comment, attributes=dict(column.attributes), origin=dict(column.origin),
                computed=Computed(column.computed.expression, column.computed.persisted) if column.computed else None)
                for column in self.columns),
            indexes=tuple(IndexDraft(id=index.id, name=index.name, type_id=index.typeId, unique=index.unique, constraint=index.constraint,
                                     columns=tuple(IndexColumn(part.columnId, part.descending, part.length) for part in index.columns),
                                     included=tuple(index.included), filter=index.filter, comment=index.comment, origin=dict(index.origin))
                          for index in self.indexes),
            foreign_keys=tuple(ForeignKeyDraft(id=key.id, name=key.name, referenced_schema=key.referencedSchema, referenced_table=key.referencedTable,
                                               columns=tuple(ForeignKeyColumn(pair.columnId, pair.referencedColumn) for pair in key.columns),
                                               on_delete=key.onDelete, on_update=key.onUpdate, origin=dict(key.origin))
                               for key in self.foreignKeys),
            triggers=tuple(TriggerDraft(id=trigger.id, name=trigger.name, timing=trigger.timing, events=tuple(trigger.events), body=trigger.body,
                                        origin=dict(trigger.origin)) for trigger in self.triggers),
            partitioning=None if partitioning is None else PartitioningDraft(
                strategy=partitioning.strategy, expression=partitioning.expression, columns=tuple(partitioning.columns), count=partitioning.count,
                partitions=tuple(PartitionDefinition(item.id, item.name, item.values) for item in partitioning.partitions),
                settings=dict(partitioning.settings)))


def draft_to_json(draft: TableDraft) -> dict[str, Any]:
    """A designer's draft in the API's JSON shape (the inverse of :meth:`TableDraftModel.to_draft`)."""
    partitioning = draft.partitioning
    return {
        "schema": draft.schema, "name": draft.name, "comment": draft.comment, "options": dict(draft.options), "origin": dict(draft.origin),
        "columns": [{"id": c.id, "name": c.name, "typeId": c.type_id, "params": dict(c.params), "primaryKey": c.primary_key, "notNull": c.not_null,
                     "unique": c.unique, "default": {"kind": c.default.kind, "value": c.default.value}, "comment": c.comment,
                     "attributes": dict(c.attributes), "origin": dict(c.origin),
                     "computed": {"expression": c.computed.expression, "persisted": c.computed.persisted} if c.computed else None}
                    for c in draft.columns],
        "indexes": [{"id": i.id, "name": i.name, "typeId": i.type_id, "unique": i.unique, "constraint": i.constraint,
                     "columns": [{"columnId": p.column_id, "descending": p.descending, "length": p.length} for p in i.columns],
                     "included": list(i.included), "filter": i.filter, "comment": i.comment, "origin": dict(i.origin)} for i in draft.indexes],
        "foreignKeys": [{"id": k.id, "name": k.name, "referencedSchema": k.referenced_schema, "referencedTable": k.referenced_table,
                         "columns": [{"columnId": p.column_id, "referencedColumn": p.referenced_column} for p in k.columns],
                         "onDelete": k.on_delete, "onUpdate": k.on_update, "origin": dict(k.origin)} for k in draft.foreign_keys],
        "triggers": [{"id": t.id, "name": t.name, "timing": t.timing, "events": list(t.events), "body": t.body, "origin": dict(t.origin)}
                     for t in draft.triggers],
        "partitioning": None if partitioning is None else {
            "strategy": partitioning.strategy, "expression": partitioning.expression, "columns": list(partitioning.columns),
            "count": partitioning.count, "settings": dict(partitioning.settings),
            "partitions": [{"id": d.id, "name": d.name, "values": d.values} for d in partitioning.partitions]},
    }


class DesignerCapabilitiesRequest(BaseModel):
    refresh: bool = False


class DesignerPlanRequest(BaseModel):
    draft: TableDraftModel
    #: The table as read from the server; present when altering an existing table.
    original: TableDraftModel | None = None


class DesignerTableRequest(BaseModel):
    """An existing table, for reading its definition or DDL."""

    model_config = ConfigDict(populate_by_name=True)

    schema_name: str = Field(alias="schema", min_length=1, max_length=512)
    table: str = Field(min_length=1, max_length=512)


class DesignerRenameRequest(DesignerTableRequest):
    newName: str = Field(max_length=512)
