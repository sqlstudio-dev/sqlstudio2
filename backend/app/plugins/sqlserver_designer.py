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

"""Microsoft SQL Server table designer: type catalog, constraints, indexes, temporal and memory-optimized tables, ALTER."""

import re
from collections.abc import Callable, Iterable, Sequence
from dataclasses import replace
from typing import Any

from app.plugins.table_designer import (Attribute, Capabilities, ChangeWarning, ColumnDraft, Computed, ComputedColumns, DataType,
                                        DefaultValue, DesignerContext, ExpressionSyntax, ForeignKeyColumn, ForeignKeyDraft,
                                        ForeignKeySupport, IndexColumn, IndexDraft, IndexSupport, IndexType, Issue, PartitionDefinition,
                                        PartitioningDraft, PartitioningSupport, PartitionStrategy, TableChanges, TableDesigner,
                                        TableDraft, TriggerDraft, TriggerSupport, TypeParameter, is_set, parse_version, type_sql,
                                        unquote_literal)

Query = Callable[[Any, str, tuple[Any, ...]], list[tuple[Any, ...]]]


class TableNotFoundError(LookupError):
    """The table to read does not exist or is not visible to this login."""


_INTEGER = re.compile(r"[+-]?\d+")
_DECIMAL = re.compile(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?")
_GUID = re.compile(r"\{?[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}?")
_INT64 = (-(2 ** 63), 2 ** 63 - 1)
_NAME = r"[A-Za-z0-9_]+"
#: Types that cannot be key columns of a PRIMARY KEY, UNIQUE constraint or index.
_UNKEYABLE = {"text", "ntext", "image", "xml", "geometry", "geography", "json", "vector"}
#: EngineEdition values whose every version supports data compression: Enterprise (incl. Developer), Azure SQL Database, Managed Instance.
_COMPRESSION_EDITIONS = {3, 5, 8}
_ACTIONS = ("NO ACTION", "CASCADE", "SET NULL", "SET DEFAULT")
_LENGTH_TYPES = {"char", "varchar", "nchar", "nvarchar", "binary", "varbinary"}


def _strip_parentheses(text: str) -> str:
    """SQL Server stores defaults and filters wrapped in parentheses: ``((0))`` → ``0``, ``([a]>(1))`` → ``[a]>(1)``."""
    text = text.strip()
    while text.startswith("(") and text.endswith(")"):
        depth = 0
        for index, char in enumerate(text):
            depth += char == "("
            depth -= char == ")"
            if depth == 0 and index < len(text) - 1:
                return text
        text = text[1:-1].strip()
    return text


class SqlServerDesigner(TableDesigner):
    expression_syntax = ExpressionSyntax(quotes=(("'", "'"), ('"', '"'), ("[", "]")))

    def __init__(self, query: Query, driver_error: type[BaseException] | tuple[type[BaseException], ...]) -> None:
        self._query = query
        self._driver_error = driver_error

    # -- discovery ----------------------------------------------------------------------------------------------

    def discover(self, connection: Any) -> DesignerContext:
        version_text, edition, engine_edition, database, collation = self._query(
            connection, "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)), CAST(SERVERPROPERTY('Edition') AS nvarchar(128)), "
                        "CAST(SERVERPROPERTY('EngineEdition') AS int), DB_NAME(), CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS nvarchar(128))", ())[0]
        details: dict[str, Any] = {"engineEdition": int(engine_edition or 0), "database": database, "collation": collation}
        warnings: list[str] = []

        def read(key: str, sql: str, what: str, convert: Callable[[tuple[Any, ...]], Any]) -> None:
            try:
                details[key] = [convert(row) for row in self._query(connection, sql, ())]
            except self._driver_error as error:
                warnings.append(f"{what} could not be listed ({error}); enter names by hand.")

        read("filegroups", "SELECT name, is_default, type FROM sys.filegroups ORDER BY name", "Filegroups",
             lambda row: (str(row[0]), bool(row[1]), str(row[2])))
        # User-defined alias types (CREATE TYPE ... FROM), not table types or CLR types.
        read("aliasTypes", "SELECT s.name, t.name, TYPE_NAME(t.system_type_id), t.max_length, t.precision, t.scale "
                           "FROM sys.types t JOIN sys.schemas s ON s.schema_id = t.schema_id "
                           "WHERE t.is_user_defined = 1 AND t.is_table_type = 0 AND t.is_assembly_type = 0 ORDER BY s.name, t.name",
             "User-defined data types", lambda row: (str(row[0]), str(row[1]), str(row[2]), int(row[3]), int(row[4]), int(row[5])))
        read("collations", "SELECT name FROM sys.fn_helpcollations() ORDER BY name", "Collations", lambda row: str(row[0]))
        # Types that only some servers have are offered when this server reports them, not by version number alone.
        read("types", "SELECT TYPE_ID('json'), TYPE_ID('vector')", "Optional data types",
             lambda row: {"json": row[0] is not None, "vector": row[1] is not None})
        details["types"] = (details.get("types") or [{}])[0]
        return DesignerContext(product="SQL Server", version=parse_version(str(version_text)), version_text=str(version_text),
                               edition=str(edition) if edition else None, details=details, warnings=tuple(warnings))

    # -- catalog ------------------------------------------------------------------------------------------------

    #: Offline versions: the RTM build of each release, so features of later service packs are not assumed.
    OFFLINE_VERSIONS = {"2016": (13, 0, 1601), "2017": (14, 0, 1000), "2019": (15, 0, 2000), "2022": (16, 0, 1000)}

    def offline_context(self, version_id: str) -> DesignerContext:
        version = self.OFFLINE_VERSIONS.get(version_id)
        if version is None:
            raise ValueError(f"Unknown SQL Server version {version_id!r}.")
        return DesignerContext(product="SQL Server", version=version, version_text=f"SQL Server {version_id}", edition=None,
                               details={"engineEdition": 0, "types": {}},
                               warnings=("Offline model: collations and filegroups are typed, and edition-specific options are not offered; "
                                         "the server's lists are used when you connect.",))

    def capabilities(self, context: DesignerContext) -> Capabilities:
        identity = ("identity", "identitySeed", "identityIncrement")
        collation = ("collation",)

        def length(maximum: int, default: int | None, *, required: bool = False, max_keyword: bool = False) -> tuple[TypeParameter, ...]:
            return (TypeParameter("length", "Length", "integer", required=required, min=1, max=maximum, default=default,
                                  choices=("MAX",) if max_keyword else ()),)

        precision = (TypeParameter("precision", "Fractional seconds", "integer", min=0, max=7),)
        types = [
            DataType("tinyint", "TINYINT", "Integer", attributes=identity, literal="integer"),
            DataType("smallint", "SMALLINT", "Integer", attributes=identity, literal="integer"),
            DataType("int", "INT", "Integer", attributes=identity, aliases=("INTEGER",), literal="integer"),
            DataType("bigint", "BIGINT", "Integer", attributes=identity, literal="integer"),
            DataType("bit", "BIT", "Integer", literal="bit"),
            DataType("decimal", "DECIMAL", "Numeric", (TypeParameter("precision", "Precision", "integer", min=1, max=38, default=18),
                                                       TypeParameter("scale", "Scale", "integer", min=0, max=38, default=0)),
                     identity, aliases=("DEC",), literal="decimal"),
            DataType("numeric", "NUMERIC", "Numeric", (TypeParameter("precision", "Precision", "integer", min=1, max=38, default=18),
                                                       TypeParameter("scale", "Scale", "integer", min=0, max=38, default=0)),
                     identity, literal="decimal"),
            DataType("float", "FLOAT", "Numeric", (TypeParameter("precision", "Mantissa bits", "integer", min=1, max=53),), literal="decimal"),
            DataType("real", "REAL", "Numeric", literal="decimal"),
            DataType("money", "MONEY", "Numeric", literal="decimal"),
            DataType("smallmoney", "SMALLMONEY", "Numeric", literal="decimal"),
            DataType("char", "CHAR", "String", length(8000, 1), collation),
            DataType("varchar", "VARCHAR", "String", length(8000, 50, max_keyword=True), collation),
            DataType("nchar", "NCHAR", "String", length(4000, 1), collation, literal="nstring"),
            DataType("nvarchar", "NVARCHAR", "String", length(4000, 50, max_keyword=True), collation, literal="nstring"),
            DataType("text", "TEXT", "String", attributes=collation, deprecated=True, description="Deprecated: use VARCHAR(MAX)."),
            DataType("ntext", "NTEXT", "String", attributes=collation, deprecated=True, description="Deprecated: use NVARCHAR(MAX).",
                     literal="nstring"),
            DataType("binary", "BINARY", "Binary", length(8000, 1), literal="binary"),
            DataType("varbinary", "VARBINARY", "Binary", length(8000, 50, max_keyword=True), literal="binary"),
            DataType("image", "IMAGE", "Binary", deprecated=True, description="Deprecated: use VARBINARY(MAX).", literal="binary"),
            DataType("date", "DATE", "Date and time", literal="temporal"),
            DataType("time", "TIME", "Date and time", precision, literal="temporal"),
            DataType("datetime", "DATETIME", "Date and time", literal="temporal"),
            DataType("datetime2", "DATETIME2", "Date and time", precision, literal="temporal"),
            DataType("smalldatetime", "SMALLDATETIME", "Date and time", literal="temporal"),
            DataType("datetimeoffset", "DATETIMEOFFSET", "Date and time", precision, literal="temporal"),
            DataType("uniqueidentifier", "UNIQUEIDENTIFIER", "Other", literal="guid"),
            DataType("xml", "XML", "Other", literal="nstring"),
            DataType("sql_variant", "SQL_VARIANT", "Other", literal="nstring"),
            DataType("rowversion", "ROWVERSION", "Other", aliases=("TIMESTAMP",), literal="none",
                     description="Automatically generated row version. TIMESTAMP is a deprecated synonym, not a date or time."),
            DataType("geometry", "GEOMETRY", "Spatial", literal="none"),
            DataType("geography", "GEOGRAPHY", "Spatial", literal="none"),
            DataType("hierarchyid", "HIERARCHYID", "Other", literal="none"),
        ]
        optional = context.details.get("types") or {}
        if optional.get("json"):
            types.append(DataType("json", "JSON", "Other", literal="nstring", min_version="SQL Server 2025 (17.x), Azure SQL",
                                  description="Native JSON document, stored in binary form.", availability="Cannot be a key column."))
        if optional.get("vector"):
            types.append(DataType("vector", "VECTOR", "Other", (TypeParameter("dimensions", "Dimensions", "integer", required=True, min=1,
                                                                                max=1998, default=3),), literal="none",
                                  min_version="SQL Server 2025 (17.x), Azure SQL", description="Vector of float32 values for similarity search.",
                                  availability="Cannot be a key column."))
        literal_of = {item.id: item.literal for item in types}
        for schema, name, base, *_ in context.details.get("aliasTypes", []):
            types.append(DataType(f"alias:{schema}.{name}", f"{schema}.{name}", "User-defined",
                                  literal=literal_of.get(base.lower(), "none"), description=f"Alias of {base}."))

        filegroups = context.details.get("filegroups")
        rows = [row for row in filegroups or [] if row[2] == "FG"]
        default_filegroup = next((row[0] for row in rows if row[1]), None)
        memory_filegroup = any(row[2] == "FX" for row in filegroups or [])
        collations = tuple(context.details.get("collations") or ())
        options = [
            Attribute("filegroup", "Filegroup", "choice", choices=tuple(row[0] for row in rows),
                      description=f"The default filegroup ({default_filegroup}) when empty." if default_filegroup else "The default filegroup when empty.")
            if rows else Attribute("filegroup", "Filegroup", "text", pattern=_NAME, description="The default filegroup when empty."),
        ]
        # Compression is in every edition since SQL Server 2016 SP1 (13.0.4001); before that only in Enterprise editions.
        if context.version >= (13, 0, 4001) or context.details.get("engineEdition") in _COMPRESSION_EDITIONS:
            options.append(Attribute("dataCompression", "Data compression", "choice", choices=("NONE", "ROW", "PAGE"), description="NONE when empty."))
        if context.version >= (13,):
            options += [
                Attribute("systemVersioning", "System-versioned (temporal)", "flag", description="Keep the history of every row in a history table."),
                Attribute("periodStart", "Period start column", "column", requires="systemVersioning", description="A DATETIME2 NOT NULL column."),
                Attribute("periodEnd", "Period end column", "column", requires="systemVersioning", description="A DATETIME2 NOT NULL column."),
                Attribute("historyTable", "History table", "text", pattern=r"[^\[\]\x00]{1,128}", requires="systemVersioning",
                          description="Created by the server in the same schema; a generated name when empty."),
            ]
        if memory_filegroup and context.version >= (12,):
            options += [
                Attribute("memoryOptimized", "Memory-optimized", "flag", description="Keep the table in memory (In-Memory OLTP)."),
                Attribute("durability", "Durability", "choice", choices=("SCHEMA_AND_DATA", "SCHEMA_ONLY"), requires="memoryOptimized",
                          description="SCHEMA_AND_DATA when empty."),
            ]
        attributes = (
            Attribute("identity", "Identity", "flag", short="ID", description="Numbers new rows automatically."),
            Attribute("identitySeed", "Identity seed", "integer", default=1, min=_INT64[0], max=_INT64[1], requires="identity"),
            Attribute("identityIncrement", "Identity increment", "integer", default=1, min=_INT64[0], max=_INT64[1], requires="identity"),
            Attribute("collation", "Collation", "choice", choices=collations, description=f"The database collation ({context.details.get('collation')}) when empty.")
            if collations else Attribute("collation", "Collation", "text", pattern=_NAME, description="The database collation when empty."),
        )
        boundary = (
            Attribute("function", "Partition function", "text", pattern=r"[^\[\]\x00]{1,128}", description="Created with the table."),
            Attribute("scheme", "Partition scheme", "text", pattern=r"[^\[\]\x00]{1,128}", description="Created with the table."),
            Attribute("filegroup", "Filegroup for all partitions", "choice", default="PRIMARY", choices=tuple(row[0] for row in rows) or ("PRIMARY",)),
        )
        partitioning = PartitioningSupport(strategies=(
            PartitionStrategy("RANGE RIGHT", "RANGE RIGHT", "column", "boundaries", "Each boundary value starts a partition.",
                              settings=boundary, values_hint="e.g. 100 or '2024-01-01'"),
            PartitionStrategy("RANGE LEFT", "RANGE LEFT", "column", "boundaries", "Each boundary value ends a partition.",
                              settings=boundary, values_hint="e.g. 100 or '2024-01-01'"),
        ), alter=False, max_partitions=15000)
        return Capabilities(
            dialect="SQL Server", server_version=" ".join(filter(None, (context.version_text, context.edition))), data_types=tuple(types),
            default_type="int", column_attributes=attributes, table_options=tuple(options),
            computed=ComputedColumns("Computed", "C", "Persisted", type_required=False,
                                     description="Computed from an expression, which also determines its type."),
            max_identifier_length=128, max_column_comment=3750, max_table_comment=3750, max_columns=1024, case_insensitive_names=True,
            warnings=context.warnings,
            indexes=IndexSupport(types=(
                IndexType("NONCLUSTERED", "Nonclustered", included_columns=True, filter=True),
                IndexType("CLUSTERED", "Clustered", description="One per table; the table is stored in its order."),
            ), default_type="NONCLUSTERED", unique_constraints=True, max_columns=32 if context.version >= (13,) else 16),
            foreign_keys=ForeignKeySupport(on_delete=_ACTIONS, on_update=_ACTIONS, default_action=""),
            triggers=TriggerSupport(timings=("AFTER", "INSTEAD OF"), events=("INSERT", "UPDATE", "DELETE"), multiple_events=True,
                                    body_template="BEGIN\n  SET NOCOUNT ON;\n  \nEND", description="Runs once per statement; use the inserted and deleted tables."),
            partitioning=partitioning, alter=True, column_reorder=False)

    # -- SQL ----------------------------------------------------------------------------------------------------

    def quote_identifier(self, name: str) -> str:
        return "[" + name.replace("]", "]]") + "]"

    @staticmethod
    def string_literal(value: str, national: bool = True) -> str:
        return ("N'" if national else "'") + value.replace("'", "''") + "'"

    def script(self, statements: Sequence[str]) -> str:
        # GO separates batches for the editor and SQL Server tools; CREATE TRIGGER must start its own batch anyway.
        return "\nGO\n\n".join(statements) + ("\nGO" if statements else "")

    def identifier_problem(self, name: str, capabilities: Capabilities, what: str) -> str | None:
        if problem := super().identifier_problem(name, capabilities, what):
            return problem
        if what == "table" and name.startswith("#"):
            return "Names starting with # create temporary tables; choose another name."
        return None

    def _type_sql(self, data_type: DataType, column: ColumnDraft) -> str:
        if data_type.id.startswith("alias:"):
            schema, _, name = data_type.sql_name.partition(".")
            return f"{self.quote_identifier(schema)}.{self.quote_identifier(name)}"
        return type_sql(data_type, column.params, self.string_literal)

    def _literal(self, data_type: DataType, column: ColumnDraft) -> tuple[str | None, str | None]:
        value, kind = column.default.value.strip(), data_type.literal
        if kind == "none":
            return None, f"{data_type.sql_name} columns cannot have a literal default."
        if kind == "integer":
            return (value, None) if _INTEGER.fullmatch(value) else (None, "Enter a whole number.")
        if kind == "decimal":
            return (value, None) if _DECIMAL.fullmatch(value) else (None, "Enter a number.")
        if kind == "bit":
            mapped = {"1": "1", "0": "0", "true": "1", "false": "0"}.get(value.lower())
            return (mapped, None) if mapped else (None, "Enter 1, 0, TRUE or FALSE.")
        if kind == "binary":
            return (value, None) if re.fullmatch(r"0x[0-9A-Fa-f]*", value) else (None, "Enter a hexadecimal value such as 0x1F.")
        if kind == "guid":
            return (self.string_literal(value, national=False), None) if _GUID.fullmatch(value) else (None, "Enter a GUID.")
        # Strings keep their exact text, including surrounding spaces.
        return self.string_literal(column.default.value, national=kind == "nstring"), None

    def literal_problem(self, context: DesignerContext, data_type: DataType, column: ColumnDraft) -> str | None:
        return self._literal(data_type, column)[1]

    def _declared_type(self, column: ColumnDraft, capabilities: Capabilities) -> str:
        data_type = capabilities.data_type(column.type_id)
        return self._type_sql(data_type, column) if data_type is not None else ""

    def reference_problem(self, column: ColumnDraft, data_type: DataType | None, referenced_type: str) -> str | None:
        # SQL Server needs the same type, and the same length or precision and scale (error 1753).
        if data_type is None:
            return None
        local = self._type_sql(data_type, column).lower()
        remote = referenced_type.lower().replace(" ", "")
        local_match = re.match(r"[\w.\[\]]+", local)
        remote_match = re.match(r"[\w.\[\]]+", remote)
        if local_match is None or remote_match is None:
            return "The referenced column type could not be verified."
        local_base, remote_base = local_match.group(0), remote_match.group(0)
        if local_base != remote_base:
            return f"{data_type.sql_name} cannot reference {referenced_type}."
        if (local_base in _LENGTH_TYPES or local_base in ("decimal", "numeric")) and local.replace(" ", "") != remote:
            return f"the length, precision or scale must match ({referenced_type})."
        return None

    def validate_table(self, context: DesignerContext, capabilities: Capabilities, draft: TableDraft) -> Iterable[Issue]:
        flagged = [column for column in draft.columns if column.attributes.get("identity")]
        for column in flagged[1:]:
            yield Issue(f"columns.{column.id}.attributes.identity", "Only one IDENTITY column is allowed per table.")
        versions = [column for column in draft.columns if column.type_id == "rowversion"]
        for column in versions[1:]:
            yield Issue(f"columns.{column.id}.type", "Only one ROWVERSION column is allowed per table.")
        keyed = {part.column_id for index in draft.indexes for part in index.columns}
        for column in draft.columns:
            base = f"columns.{column.id}"
            data_type = capabilities.data_type(column.type_id)
            precision, scale = column.params.get("precision"), column.params.get("scale")
            if isinstance(scale, int) and isinstance(precision, int) and not isinstance(scale, bool) and scale > precision:
                yield Issue(f"{base}.params.scale", "The scale cannot be larger than the precision.")
            if column.attributes.get("identity"):
                if data_type is not None and data_type.id in ("decimal", "numeric") and isinstance(scale, int) and scale:
                    yield Issue(f"{base}.attributes.identity", "An IDENTITY column needs a scale of 0.")
                if column.attributes.get("identityIncrement") == 0:
                    yield Issue(f"{base}.attributes.identityIncrement", "The identity increment cannot be 0.")
                if column.default.kind != "none":
                    yield Issue(f"{base}.default", "An IDENTITY column cannot have a default.")
                if column.computed is not None:
                    yield Issue(f"{base}.attributes.identity", "A computed column cannot be an IDENTITY column.")
            if column.type_id == "rowversion" and column.default.kind != "none":
                yield Issue(f"{base}.default", "A ROWVERSION column cannot have a default.")
            if column.computed is not None:
                if column.type_id is not None:
                    yield Issue(f"{base}.type", "A computed column takes its type from the expression; clear the data type.")
                if column.not_null and not column.computed.persisted:
                    yield Issue(f"{base}.notNull", "Only a persisted computed column can be NOT NULL.")
                if (column.primary_key or column.unique) and not column.computed.persisted:
                    yield Issue(f"{base}.primaryKey" if column.primary_key else f"{base}.unique",
                                "A computed column in a key must be persisted.")
            unkeyable = data_type is not None and (data_type.id in _UNKEYABLE or column.params.get("length") == "MAX")
            if (column.primary_key or column.unique) and unkeyable:
                yield Issue(f"{base}.primaryKey" if column.primary_key else f"{base}.unique",
                            f"{self._type_sql(data_type, column)} columns cannot be in a primary key or unique constraint.")
            if column.id in keyed and unkeyable:
                yield Issue(f"{base}.type", f"{self._type_sql(data_type, column)} columns cannot be index key columns.")
        clustered = [index for index in draft.indexes if index.type_id == "CLUSTERED"]
        for index in clustered[1:]:
            yield Issue(f"indexes.{index.id}.type", "A table can have only one clustered index.")
        yield from self._validate_options(capabilities, draft)

    def _validate_options(self, capabilities: Capabilities, draft: TableDraft) -> Iterable[Issue]:
        options = draft.options
        columns = {column.id: column for column in draft.columns}
        if options.get("systemVersioning"):
            start, end = options.get("periodStart"), options.get("periodEnd")
            if not start or not end or start == end:
                yield Issue("options.periodStart", "Choose two different period columns.")
            for option, column_id in (("periodStart", start), ("periodEnd", end)):
                column = columns.get(str(column_id)) if column_id else None
                if column is not None and (column.type_id != "datetime2" or column.computed is not None or column.default.kind != "none"):
                    yield Issue(f"options.{option}", f"{column.name} must be a DATETIME2 column without default or computation.")
            if not any(column.primary_key for column in draft.columns):
                yield Issue("options.systemVersioning", "A system-versioned table needs a primary key.")
        if options.get("memoryOptimized"):
            if not any(column.primary_key for column in draft.columns):
                yield Issue("options.memoryOptimized", "A memory-optimized table needs a primary key.")
            for option in ("filegroup", "dataCompression"):
                if is_set(options.get(option)):
                    yield Issue(f"options.{option}", "Memory-optimized tables do not use this option.")
            if draft.partitioning is not None:
                yield Issue("partitioning", "Memory-optimized tables cannot be partitioned.")
        partitioning = draft.partitioning
        if partitioning is not None:
            if is_set(options.get("filegroup")):
                yield Issue("options.filegroup", "A partitioned table is stored on its partition scheme, not a filegroup.")
            column_id = partitioning.columns[0] if partitioning.columns else None
            key = [column.id for column in draft.columns if column.primary_key]
            if column_id and key and column_id not in key:
                yield Issue("partitioning.columns", "The partitioning column must be part of the primary key.")
            if column_id and column_id in columns and columns[column_id].type_id is None:
                yield Issue("partitioning.columns", "Partition by a column with a declared data type.")

    def validate_changes(self, context: DesignerContext, capabilities: Capabilities, changes: TableChanges) -> Iterable[Issue]:
        if changes.moved_columns:
            yield Issue("columns", "SQL Server cannot reorder existing columns; put them back in their original order.")
        old_ids = {column.id for column in changes.original.columns}
        new_ids = [column.id for column in changes.modified.columns]
        existing = [column_id for column_id in new_ids if column_id in old_ids]
        if new_ids[:len(existing)] != existing:
            yield Issue("columns", "SQL Server adds new columns at the end; move them after the existing columns.")
        for change in changes.changed_columns:
            if bool(change.old.attributes.get("identity")) != bool(change.new.attributes.get("identity")) or \
                    change.old.attributes.get("identitySeed") != change.new.attributes.get("identitySeed") or \
                    change.old.attributes.get("identityIncrement") != change.new.attributes.get("identityIncrement"):
                yield Issue(f"columns.{change.new.id}.attributes.identity", "SQL Server cannot add, remove or change IDENTITY on an existing column.")
        for option in ("filegroup", "systemVersioning", "periodStart", "periodEnd", "historyTable", "memoryOptimized", "durability"):
            if option in changes.options_changed:
                yield Issue(f"options.{option}", "This option cannot be changed on an existing table here; recreate the table instead.")
        if changes.partitioning_changed:
            yield Issue("partitioning", "Partitioning an existing table means rebuilding its clustered index on a scheme; do that with SQL.")

    def change_warnings(self, context: DesignerContext, capabilities: Capabilities, changes: TableChanges) -> Iterable[ChangeWarning]:
        if "dataCompression" in changes.options_changed:
            yield ChangeWarning("caution", "Changing compression rebuilds the table.")
        for change in changes.changed_columns:
            if change.renamed:
                yield ChangeWarning("caution", f"sp_rename does not update code that refers to {change.old.name}.")

    # -- CREATE ---------------------------------------------------------------------------------------------------

    def _table(self, schema: str, name: str) -> str:
        return f"{self.quote_identifier(schema)}.{self.quote_identifier(name)}"

    def _column_sql(self, capabilities: Capabilities, draft: TableDraft, column: ColumnDraft, default_name: str | None = None) -> str:
        quote = self.quote_identifier
        if column.computed is not None:
            parts = [quote(column.name), f"AS ({column.computed.expression.strip()})"]
            if column.computed.persisted:
                parts.append("PERSISTED")
                if column.not_null or column.primary_key:
                    parts.append("NOT NULL")
            return " ".join(parts)
        data_type = capabilities.data_type(column.type_id)
        assert data_type is not None  # validated before generation
        attributes = column.attributes
        parts = [quote(column.name), self._type_sql(data_type, column)]
        if is_set(collation := attributes.get("collation")):
            parts.append(f"COLLATE {collation}")
        if attributes.get("identity"):
            seed, increment = attributes.get("identitySeed", 1), attributes.get("identityIncrement", 1)
            parts.append(f"IDENTITY({int(seed)},{int(increment)})")
        period = {draft.options.get("periodStart"): "START", draft.options.get("periodEnd"): "END"} if draft.options.get("systemVersioning") else {}
        if column.id in period:
            parts.append(f"GENERATED ALWAYS AS ROW {period[column.id]}")
        parts.append("NOT NULL" if column.not_null or column.primary_key or attributes.get("identity") or column.id in period else "NULL")
        if (default := self._default_sql(data_type, column)) is not None:
            parts.append((f"CONSTRAINT {quote(default_name)} " if default_name else "") + f"DEFAULT {default}")
        return " ".join(parts)

    def _default_sql(self, data_type: DataType, column: ColumnDraft) -> str | None:
        default = column.default
        if default.kind == "null":
            return "NULL"
        if default.kind == "literal":
            return self._literal(data_type, column)[0]
        if default.kind == "expression":
            return f"({default.value.strip()})"
        return None

    def _key_columns(self, draft: TableDraft, index: IndexDraft) -> str:
        names = {column.id: column.name for column in draft.columns}
        return ", ".join(self.quote_identifier(names[part.column_id]) + (" DESC" if part.descending else "") for part in index.columns)

    def _constraint_sql(self, draft: TableDraft, index: IndexDraft) -> str:
        return f"CONSTRAINT {self.quote_identifier(index.name)} UNIQUE {index.type_id} ({self._key_columns(draft, index)})"

    def _index_sql(self, draft: TableDraft, index: IndexDraft) -> str:
        names = {column.id: column.name for column in draft.columns}
        sql = (f"CREATE {'UNIQUE ' if index.unique else ''}{index.type_id} INDEX {self.quote_identifier(index.name)} "
               f"ON {self._table(draft.schema, draft.name)} ({self._key_columns(draft, index)})")
        if index.included:
            sql += f" INCLUDE ({', '.join(self.quote_identifier(names[column_id]) for column_id in index.included)})"
        if index.filter.strip():
            sql += f" WHERE {index.filter.strip()}"
        return sql + ";"

    def _foreign_key_sql(self, draft: TableDraft, key: ForeignKeyDraft) -> str:
        names = {column.id: column.name for column in draft.columns}
        quote = self.quote_identifier
        local = ", ".join(quote(names[pair.column_id]) for pair in key.columns)
        remote = ", ".join(quote(pair.referenced_column) for pair in key.columns)
        sql = (f"CONSTRAINT {quote(key.name)} FOREIGN KEY ({local}) REFERENCES "
               f"{self._table(key.referenced_schema or draft.schema, key.referenced_table)} ({remote})")
        return sql + (f" ON DELETE {key.on_delete}" if key.on_delete else "") + (f" ON UPDATE {key.on_update}" if key.on_update else "")

    def _trigger_sql(self, draft: TableDraft, trigger: TriggerDraft) -> str:
        return (f"CREATE TRIGGER {self._table(draft.schema, trigger.name)} ON {self._table(draft.schema, draft.name)}\n"
                f"{trigger.timing} {', '.join(trigger.events)}\nAS\n{trigger.body.strip()}")

    def _primary_key_sql(self, draft: TableDraft, name: str | None = None) -> str | None:
        key = draft.primary_key_columns()
        if not key:
            return None
        # A clustered index of its own, or a memory-optimized table, makes the primary key nonclustered.
        clustered = not draft.options.get("memoryOptimized") and not any(index.type_id == "CLUSTERED" for index in draft.indexes)
        return (f"CONSTRAINT {self.quote_identifier(name)} " if name else "") + \
            f"PRIMARY KEY {'CLUSTERED' if clustered else 'NONCLUSTERED'} ({', '.join(self.quote_identifier(column.name) for column in key)})"

    def create_model_schema(self, context: DesignerContext, name: str) -> str:
        statement = f"CREATE SCHEMA {self.quote_identifier(name)};"
        return f"IF SCHEMA_ID({self.string_literal(name)}) IS NULL EXEC({self.string_literal(statement)});"

    def create_table(self, context: DesignerContext, capabilities: Capabilities, draft: TableDraft) -> list[str]:
        quote = self.quote_identifier
        statements: list[str] = []
        lines = [f"  {self._column_sql(capabilities, draft, column)}" for column in draft.columns]
        if key := self._primary_key_sql(draft):
            lines.append(f"  {key}")
        unique_single = {index.columns[0].column_id for index in draft.indexes if index.unique and len(index.columns) == 1}
        lines.extend(f"  UNIQUE ({quote(column.name)})" for column in draft.columns
                     if column.unique and not column.primary_key and column.id not in unique_single)
        lines.extend(f"  {self._constraint_sql(draft, index)}" for index in draft.indexes if index.constraint)
        lines.extend(f"  {self._foreign_key_sql(draft, key)}" for key in draft.foreign_keys)
        options = draft.options
        if options.get("systemVersioning"):
            names = {column.id: column.name for column in draft.columns}
            lines.append(f"  PERIOD FOR SYSTEM_TIME ({quote(names[str(options['periodStart'])])}, {quote(names[str(options['periodEnd'])])})")
        sql = f"CREATE TABLE {self._table(draft.schema, draft.name)} (\n" + ",\n".join(lines) + "\n)"
        partitioning = draft.partitioning
        if partitioning is not None:
            column = draft.column(partitioning.columns[0])
            data_type = capabilities.data_type(column.type_id) if column else None
            settings = partitioning.settings
            function, scheme = str(settings["function"]), str(settings["scheme"])
            boundaries = ", ".join(definition.values.strip() for definition in partitioning.partitions)
            statements.append(f"CREATE PARTITION FUNCTION {quote(function)} ({self._type_sql(data_type, column)}) "
                              f"AS {partitioning.strategy} FOR VALUES ({boundaries});")
            statements.append(f"CREATE PARTITION SCHEME {quote(scheme)} AS PARTITION {quote(function)} "
                              f"ALL TO ({quote(str(settings.get('filegroup') or 'PRIMARY'))});")
            sql += f" ON {quote(scheme)} ({quote(column.name)})"
        elif is_set(filegroup := options.get("filegroup")):
            sql += f" ON {quote(str(filegroup))}"
        settings_sql = []
        if options.get("memoryOptimized"):
            settings_sql += ["MEMORY_OPTIMIZED = ON"] + ([f"DURABILITY = {options['durability']}"] if is_set(options.get("durability")) else [])
        if options.get("systemVersioning"):
            history = f" (HISTORY_TABLE = {self._table(draft.schema, str(options['historyTable']))})" if is_set(options.get("historyTable")) else ""
            settings_sql.append(f"SYSTEM_VERSIONING = ON{history}")
        if is_set(compression := options.get("dataCompression")):
            settings_sql.append(f"DATA_COMPRESSION = {compression}")
        if settings_sql:
            sql += f" WITH ({', '.join(settings_sql)})"
        statements.append(sql + ";")
        statements.extend(self._index_sql(draft, index) for index in draft.indexes if not index.constraint)
        statements.extend(self._trigger_sql(draft, trigger) for trigger in draft.triggers)
        # SQL Server keeps descriptions as MS_Description extended properties, added after the table exists.
        if draft.comment:
            statements.append(self._description("add", draft.schema, draft.name, draft.comment))
        statements.extend(self._description("add", draft.schema, draft.name, column.comment, column.name)
                          for column in draft.columns if column.comment)
        return statements

    def _description(self, action: str, schema: str, table: str, text: str | None, column: str | None = None) -> str:
        literal = self.string_literal
        target = f"@level0type = N'SCHEMA', @level0name = {literal(schema)}, @level1type = N'TABLE', @level1name = {literal(table)}"
        if column is not None:
            target += f", @level2type = N'COLUMN', @level2name = {literal(column)}"
        value = "" if action == "drop" else f", @value = {literal(text or '')}"
        return f"EXEC sys.sp_{action}extendedproperty @name = N'MS_Description'{value}, {target};"

    # -- ALTER ----------------------------------------------------------------------------------------------------

    def alter_table(self, context: DesignerContext, capabilities: Capabilities, changes: TableChanges) -> list[str]:
        old, new = changes.original, changes.modified
        quote = self.quote_identifier
        table = self._table(old.schema, old.name)
        statements: list[str] = [f"ALTER TABLE {table} DROP CONSTRAINT {quote(key.name)};" for key in changes.dropped_foreign_keys]
        statements += [f"DROP TRIGGER {self._table(old.schema, trigger.name)};" for trigger in changes.dropped_triggers]
        statements += [f"ALTER TABLE {table} DROP CONSTRAINT {quote(index.name)};" if index.constraint or index.origin.get("constraint")
                       else f"DROP INDEX {quote(index.name)} ON {table};" for index in changes.dropped_indexes]
        primary_name = str(old.origin.get("primaryKey") or f"PK_{new.name}")
        if changes.primary_key_changed and old.origin.get("primaryKey"):
            statements.append(f"ALTER TABLE {table} DROP CONSTRAINT {quote(str(old.origin['primaryKey']))};")
        for column in changes.dropped_columns:
            if column.origin.get("defaultConstraint"):
                statements.append(f"ALTER TABLE {table} DROP CONSTRAINT {quote(str(column.origin['defaultConstraint']))};")
            statements.append(f"ALTER TABLE {table} DROP COLUMN {quote(column.name)};")
        for change in changes.changed_columns:
            before, after = change.old, change.new
            if change.renamed:
                path = self.string_literal(f"{quote(old.schema)}.{quote(old.name)}.{quote(before.name)}")
                statements.append(f"EXEC sp_rename {path}, {self.string_literal(after.name)}, N'COLUMN';")
            if not change.definition_changed:
                pass
            elif before.computed is not None or after.computed is not None:
                # A computed column is changed by dropping and adding it again.
                statements.append(f"ALTER TABLE {table} DROP COLUMN {quote(after.name)};")
                statements.append(f"ALTER TABLE {table} ADD {self._column_sql(capabilities, new, after)};")
            else:
                if before.default != after.default and before.origin.get("defaultConstraint"):
                    statements.append(f"ALTER TABLE {table} DROP CONSTRAINT {quote(str(before.origin['defaultConstraint']))};")
                definition = (before.type_id, before.params, before.not_null or before.primary_key, before.attributes.get("collation"))
                if definition != (after.type_id, after.params, after.not_null or after.primary_key, after.attributes.get("collation")):
                    data_type = capabilities.data_type(after.type_id)
                    collation = f" COLLATE {after.attributes['collation']}" if is_set(after.attributes.get("collation")) else ""
                    nullability = "NOT NULL" if after.not_null or after.primary_key else "NULL"
                    statements.append(f"ALTER TABLE {table} ALTER COLUMN {quote(after.name)} {self._type_sql(data_type, after)}{collation} {nullability};")
                if before.default != after.default and (value := self._default_sql(capabilities.data_type(after.type_id), after)) is not None:
                    statements.append(f"ALTER TABLE {table} ADD CONSTRAINT {quote(f'DF_{new.name}_{after.name}')} DEFAULT {value} FOR {quote(after.name)};")
            if change.comment_changed:
                action = "drop" if not after.comment else "update" if before.comment else "add"
                statements.append(self._description(action, old.schema, old.name, after.comment, after.name))
        for column in changes.added_columns:
            statements.append(f"ALTER TABLE {table} ADD {self._column_sql(capabilities, new, column, f'DF_{new.name}_{column.name}' if column.default.kind != 'none' else None)};")
            if column.comment:
                statements.append(self._description("add", old.schema, old.name, column.comment, column.name))
        if changes.primary_key_changed and (key := self._primary_key_sql(new, primary_name)):
            statements.append(f"ALTER TABLE {table} ADD {key};")
        for index in changes.added_indexes:
            statements.append(f"ALTER TABLE {table} ADD {self._constraint_sql(new, index)};" if index.constraint
                              else self._index_sql(TableDraft(schema=old.schema, name=old.name, columns=new.columns), index))
        if "dataCompression" in changes.options_changed:
            statements.append(f"ALTER TABLE {table} REBUILD WITH (DATA_COMPRESSION = {new.options.get('dataCompression') or 'NONE'});")
        statements += [f"ALTER TABLE {table} ADD {self._foreign_key_sql(new, key)};" for key in changes.added_foreign_keys]
        current = TableDraft(schema=old.schema, name=old.name, columns=new.columns)
        statements += [self._trigger_sql(current, trigger) for trigger in changes.added_triggers]
        if changes.comment_changed:
            action = "drop" if not new.comment else "update" if old.comment else "add"
            statements.append(self._description(action, old.schema, old.name, new.comment))
        if changes.renamed:
            statements.extend(self.rename_table(context, old.schema, old.name, new.name))
        return statements

    def rename_table(self, context: DesignerContext, schema: str, table: str, new_name: str) -> list[str]:
        return [f"EXEC sp_rename {self.string_literal(self._table(schema, table))}, {self.string_literal(new_name)};"]

    # -- reading ----------------------------------------------------------------------------------------------------

    def read_table(self, connection: Any, context: DesignerContext, schema: str, table: str) -> TableDraft:
        capabilities = self.capabilities(context)
        modern = context.version >= (13,)
        found = self._query(
            connection, "SELECT t.object_id, ds.name, ds.type, CAST(ep.value AS nvarchar(4000)), "
                        + ("t.temporal_type, OBJECT_NAME(t.history_table_id), " if modern else "0, NULL, ")
                        + ("t.is_memory_optimized, t.durability_desc " if context.version >= (12,) else "0, NULL ")
                        + "FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id "
                          "LEFT JOIN sys.indexes i ON i.object_id = t.object_id AND i.index_id IN (0, 1) "
                          "LEFT JOIN sys.data_spaces ds ON ds.data_space_id = i.data_space_id "
                          "LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = t.object_id AND ep.minor_id = 0 "
                          "AND ep.name = 'MS_Description' WHERE s.name = %s AND t.name = %s", (schema, table))
        if not found:
            raise TableNotFoundError(f"Table {schema}.{table} does not exist or is not visible to this login.")
        object_id, data_space, space_type, comment, temporal, history, memory, durability = found[0]
        options: dict[str, Any] = {}
        notes: list[str] = []
        if space_type == "FG" and data_space:
            options["filegroup"] = str(data_space)
        compression = self._query(connection, "SELECT TOP 1 data_compression_desc FROM sys.partitions WHERE object_id = %s AND index_id IN (0, 1)",
                                  (object_id,))
        if compression and str(compression[0][0]) not in ("NONE", "None") and capabilities.table_option("dataCompression"):
            options["dataCompression"] = str(compression[0][0])
        if memory:
            options["memoryOptimized"] = True
            if durability:
                options["durability"] = str(durability)

        vector = bool((context.details.get("types") or {}).get("vector"))
        column_rows = self._query(
            connection, "SELECT c.column_id, c.name, TYPE_NAME(c.user_type_id), TYPE_NAME(c.system_type_id), ut.is_user_defined, "
                        "SCHEMA_NAME(ut.schema_id), c.max_length, c.precision, c.scale, c.is_nullable, c.collation_name, c.is_identity, "
                        "CAST(ic.seed_value AS bigint), CAST(ic.increment_value AS bigint), cc.definition, cc.is_persisted, dc.name, dc.definition, "
                        "CAST(ep.value AS nvarchar(4000)), " + ("c.vector_dimensions " if vector else "NULL ")
                        + "FROM sys.columns c JOIN sys.types ut ON ut.user_type_id = c.user_type_id "
                          "LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id "
                          "LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id "
                          "LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id "
                          "LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id "
                          "AND ep.name = 'MS_Description' WHERE c.object_id = %s ORDER BY c.column_id", (object_id,))
        database_collation = context.details.get("collation")
        columns = [self._read_column(row, database_collation) for row in column_rows]
        by_name = {column.name.casefold(): column for column in columns}
        by_number = {int(row[0]): columns[index].id for index, row in enumerate(column_rows)}

        key_rows = self._query(connection, "SELECT kc.name, col.name FROM sys.key_constraints kc "
                                           "JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id "
                                           "JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id "
                                           "WHERE kc.parent_object_id = %s AND kc.type = 'PK' ORDER BY ic.key_ordinal", (object_id,))
        origin: dict[str, Any] = {}
        if key_rows:
            origin["primaryKey"] = str(key_rows[0][0])
            primary = {str(row[1]).casefold() for row in key_rows}
            columns = [replace(column, primary_key=True, not_null=True) if column.name.casefold() in primary else column for column in columns]
            by_name = {column.name.casefold(): column for column in columns}
            if len(key_rows) > 1:
                origin["primaryKeyOrder"] = [by_name[str(row[1]).casefold()].id for row in key_rows]

        index_rows = self._query(connection, "SELECT i.index_id, i.name, i.type_desc, i.is_unique, i.is_unique_constraint, i.filter_definition, "
                                             "col.name, ic.is_descending_key, ic.is_included_column FROM sys.indexes i "
                                             "JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id "
                                             "JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id "
                                             "WHERE i.object_id = %s AND i.is_primary_key = 0 AND i.is_hypothetical = 0 "
                                             "ORDER BY i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id", (object_id,))
        grouped: dict[int, list[tuple[Any, ...]]] = {}
        for row in index_rows:
            grouped.setdefault(int(row[0]), []).append(row)
        indexes: list[IndexDraft] = []
        for number, rows in grouped.items():
            first = rows[0]
            if str(first[2]) not in ("CLUSTERED", "NONCLUSTERED"):
                notes.append(f"Index {first[1]} ({str(first[2]).lower()}) is outside the editable table definition.")
                continue
            keys = [row for row in rows if not row[8]]
            indexes.append(IndexDraft(
                id=f"idx-{number}", name=str(first[1]), type_id=str(first[2]), unique=bool(first[3]), constraint=bool(first[4]),
                columns=tuple(IndexColumn(by_name[str(row[6]).casefold()].id, descending=bool(row[7])) for row in keys),
                included=tuple(by_name[str(row[6]).casefold()].id for row in rows if row[8]),
                filter=_strip_parentheses(str(first[5])) if first[5] else "", origin={"constraint": bool(first[4])}))

        fk_rows = self._query(connection, "SELECT fk.name, pc.name, rs.name, ro.name, rc.name, fk.delete_referential_action_desc, "
                                          "fk.update_referential_action_desc FROM sys.foreign_keys fk "
                                          "JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id "
                                          "JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id "
                                          "JOIN sys.objects ro ON ro.object_id = fkc.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = ro.schema_id "
                                          "JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id "
                                          "WHERE fk.parent_object_id = %s ORDER BY fk.name, fkc.constraint_column_id", (object_id,))
        keys_by_name: dict[str, list[tuple[Any, ...]]] = {}
        for row in fk_rows:
            keys_by_name.setdefault(str(row[0]), []).append(row)
        foreign_keys = [ForeignKeyDraft(id=f"fk-{number}", name=name, referenced_schema=str(rows[0][2]), referenced_table=str(rows[0][3]),
                                        columns=tuple(ForeignKeyColumn(by_name[str(row[1]).casefold()].id, str(row[4])) for row in rows),
                                        on_delete=str(rows[0][5]).replace("_", " "), on_update=str(rows[0][6]).replace("_", " "))
                        for number, (name, rows) in enumerate(keys_by_name.items(), 1)]

        trigger_rows = self._query(connection, "SELECT t.name, t.is_instead_of_trigger, OBJECT_DEFINITION(t.object_id), "
                                               "STUFF((SELECT ',' + te.type_desc FROM sys.trigger_events te WHERE te.object_id = t.object_id "
                                               "FOR XML PATH('')), 1, 1, '') FROM sys.triggers t WHERE t.parent_id = %s ORDER BY t.name", (object_id,))
        triggers = []
        for number, (name, instead, definition, events) in enumerate(trigger_rows, 1):
            text = str(definition or "")
            body = re.search(r"\bAS\b\s*(.*)\Z", re.sub(r"^.*?\b(?:FOR|AFTER|INSTEAD\s+OF)\b[\s\w,]*?(?=\bAS\b)", "", text, count=1, flags=re.S | re.I),
                             re.S | re.I)
            triggers.append(TriggerDraft(id=f"trg-{number}", name=str(name), timing="INSTEAD OF" if instead else "AFTER",
                                         events=tuple(event.strip() for event in str(events or "").split(",") if event.strip()),
                                         body=body.group(1).strip() if body else text, origin={} if body else {"unparsed": True}))

        if temporal == 2:
            periods = self._query(connection, "SELECT start_column_id, end_column_id FROM sys.periods WHERE object_id = %s", (object_id,))
            if periods:
                options.update(systemVersioning=True, periodStart=by_number[int(periods[0][0])], periodEnd=by_number[int(periods[0][1])])
                if history:
                    options["historyTable"] = str(history)
        partitioning = None
        if space_type == "PS":
            partitioning = self._read_partitioning(connection, object_id, by_number)
        return TableDraft(schema=schema, name=table, columns=tuple(columns), comment=str(comment or ""), options=options, indexes=tuple(indexes),
                          foreign_keys=tuple(foreign_keys), triggers=tuple(triggers), partitioning=partitioning,
                          origin={**origin, **({"notes": notes} if notes else {})})

    def _read_partitioning(self, connection: Any, object_id: int, by_number: dict[int, str]) -> PartitioningDraft | None:
        rows = self._query(connection, "SELECT ps.name, pf.name, pf.boundary_value_on_right, ic.column_id, ds2.name "
                                       "FROM sys.indexes i JOIN sys.partition_schemes ps ON ps.data_space_id = i.data_space_id "
                                       "JOIN sys.partition_functions pf ON pf.function_id = ps.function_id "
                                       "JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.partition_ordinal = 1 "
                                       "JOIN sys.destination_data_spaces dds ON dds.partition_scheme_id = ps.data_space_id AND dds.destination_id = 1 "
                                       "JOIN sys.data_spaces ds2 ON ds2.data_space_id = dds.data_space_id "
                                       "WHERE i.object_id = %s AND i.index_id IN (0, 1)", (object_id,))
        if not rows:
            return None
        scheme, function, right, column_id, filegroup = rows[0]
        values = self._query(connection, "SELECT CAST(prv.value AS nvarchar(4000)), CAST(SQL_VARIANT_PROPERTY(prv.value, 'BaseType') AS nvarchar(128)) "
                                         "FROM sys.partition_range_values prv JOIN sys.partition_functions pf ON pf.function_id = prv.function_id "
                                         "WHERE pf.name = %s ORDER BY prv.boundary_id", (str(function),))
        numeric = {"int", "bigint", "smallint", "tinyint", "decimal", "numeric", "float", "real", "money", "smallmoney", "bit"}
        return PartitioningDraft(
            strategy="RANGE RIGHT" if right else "RANGE LEFT", columns=(by_number[int(column_id)],),
            partitions=tuple(PartitionDefinition(f"part-{number}", "", str(value) if str(base).lower() in numeric else self.string_literal(str(value)))
                             for number, (value, base) in enumerate(values, 1)),
            settings={"function": str(function), "scheme": str(scheme), "filegroup": str(filegroup)})

    def _read_column(self, row: tuple[Any, ...], database_collation: Any) -> ColumnDraft:
        (column_id, name, type_name, base, user_defined, type_schema, max_length, precision, scale, nullable, collation, identity, seed,
         increment, computed, persisted, default_name, default, comment, dimensions) = row
        base = str(base).lower()
        params: dict[str, Any] = {}
        type_id: str | None
        if user_defined:
            type_id = f"alias:{type_schema}.{type_name}"
        else:
            type_id = str(type_name).lower()
            if type_id in _LENGTH_TYPES:
                params["length"] = "MAX" if int(max_length) == -1 else int(max_length) // (2 if type_id.startswith("n") else 1)
            elif type_id in ("decimal", "numeric"):
                params.update(precision=int(precision), scale=int(scale))
            elif type_id in ("datetime2", "time", "datetimeoffset"):
                params["precision"] = int(scale)
            elif type_id == "float" and int(precision) != 53:
                params["precision"] = int(precision)
            elif type_id == "vector" and dimensions:
                params["dimensions"] = int(dimensions)
            elif type_id == "timestamp":
                type_id = "rowversion"
        attributes: dict[str, Any] = {}
        if identity:
            attributes.update(identity=True, identitySeed=int(seed if seed is not None else 1), identityIncrement=int(increment if increment is not None else 1))
        if collation and collation != database_collation:
            attributes["collation"] = str(collation)
        origin = {"defaultConstraint": str(default_name)} if default_name else {}
        if computed:
            return ColumnDraft(id=f"col-{column_id}", name=str(name), type_id=None, not_null=not nullable, comment=str(comment or ""),
                               computed=Computed(_strip_parentheses(str(computed)), bool(persisted)), origin=origin)
        return ColumnDraft(id=f"col-{column_id}", name=str(name), type_id=type_id, params=params, not_null=not nullable,
                           default=self._read_default(str(default)) if default else DefaultValue(), comment=str(comment or ""),
                           attributes=attributes, origin=origin)

    @staticmethod
    def _read_default(definition: str) -> DefaultValue:
        text = _strip_parentheses(definition)
        if text.upper() == "NULL":
            return DefaultValue("null")
        if (literal := unquote_literal(text)) is not None:
            return DefaultValue("literal", literal)
        if _DECIMAL.fullmatch(text) or re.fullmatch(r"0x[0-9A-Fa-f]*", text):
            return DefaultValue("literal", text)
        return DefaultValue("expression", text)
