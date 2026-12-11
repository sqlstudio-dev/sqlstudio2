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

"""MySQL and MariaDB table designer: version-aware catalog, discovery, validation, CREATE and ALTER TABLE."""

import re
from collections.abc import Callable, Iterable, Sequence
from dataclasses import replace
from typing import Any

from app.plugins.table_designer import (Attribute, Capabilities, ChangeWarning, ColumnDraft, Computed, ComputedColumns, DataType,
                                        DefaultValue, DesignerContext, ExpressionSyntax, ForeignKeyColumn, ForeignKeyDraft,
                                        ForeignKeySupport, IndexColumn, IndexDraft, IndexSupport, IndexType, Issue, PartitionDefinition,
                                        PartitioningDraft, PartitioningSupport, PartitionStrategy, TableChanges, TableDesigner,
                                        TableDraft, TriggerDraft, TriggerSupport, TypeParameter, is_set, parse_version, split_arguments,
                                        type_sql, unquote_literal)

#: Runs a buffered query with driver parameters and returns its rows.
Query = Callable[[Any, str, tuple[Any, ...]], list[tuple[Any, ...]]]


class TableNotFoundError(LookupError):
    """The table to read does not exist or is not visible to this account."""


_IDENTIFIER_TEXT = r"[A-Za-z0-9_]+"
_INTEGER = re.compile(r"[+-]?\d+")
_DECIMAL = re.compile(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?")
#: Defaults MySQL accepts without parentheses on every supported version (TIMESTAMP and DATETIME).
_CURRENT_TIMESTAMP = re.compile(r"(?:CURRENT_TIMESTAMP|LOCALTIME|LOCALTIMESTAMP|NOW)(?:\s*\(\s*[0-6]?\s*\))?", re.I)
_INTEGER_TYPES = {"tinyint", "smallint", "mediumint", "int", "bigint"}
_ROW_FORMATS = ("DEFAULT", "DYNAMIC", "FIXED", "COMPRESSED", "REDUNDANT", "COMPACT")
_ACTIONS = ("RESTRICT", "CASCADE", "SET NULL", "NO ACTION")


def _supports(context: DesignerContext, mysql: tuple[int, ...], mariadb: tuple[int, ...] | None) -> bool:
    if context.product == "MariaDB":
        return mariadb is not None and context.version >= mariadb
    return context.version >= mysql


class MySqlDesigner(TableDesigner):
    expression_syntax = ExpressionSyntax(quotes=(("'", "'"), ('"', '"'), ("`", "`")), backslash_quotes=("'", '"'), line_comments=("--", "#"))

    def __init__(self, query: Query, driver_error: type[BaseException] | tuple[type[BaseException], ...]) -> None:
        self._query = query
        self._driver_error = driver_error

    # -- discovery ----------------------------------------------------------------------------------------------

    def discover(self, connection: Any) -> DesignerContext:
        version_text, sql_mode = self._query(connection, "SELECT VERSION(), @@SESSION.sql_mode", ())[0]
        version_text = str(version_text)
        product = "MariaDB" if "mariadb" in version_text.lower() else "MySQL"
        # Old MariaDB servers prefix their version with a fake 5.5.5- for client compatibility.
        version = parse_version(version_text.removeprefix("5.5.5-") if product == "MariaDB" else version_text)
        details: dict[str, Any] = {"sqlMode": {mode.strip().upper() for mode in str(sql_mode or "").split(",") if mode.strip()}}
        warnings: list[str] = []
        catalogs = (
            ("engines", "SELECT ENGINE, SUPPORT FROM INFORMATION_SCHEMA.ENGINES WHERE SUPPORT IN ('YES', 'DEFAULT') ORDER BY ENGINE",
             "storage engines"),
            ("charsets", "SELECT CHARACTER_SET_NAME, DEFAULT_COLLATE_NAME FROM INFORMATION_SCHEMA.CHARACTER_SETS ORDER BY CHARACTER_SET_NAME",
             "character sets"),
            ("collations", "SELECT COLLATION_NAME, CHARACTER_SET_NAME FROM INFORMATION_SCHEMA.COLLATIONS "
                           "WHERE CHARACTER_SET_NAME IS NOT NULL ORDER BY COLLATION_NAME", "collations"),
            ("serverDefaults", "SELECT @@character_set_server, @@collation_server", "server defaults"),
        )
        for key, sql, what in catalogs:
            try:
                details[key] = [tuple(str(value) for value in row) for row in self._query(connection, sql, ())]
            except self._driver_error as error:
                warnings.append(f"The server's {what} could not be listed ({error}); enter names by hand.")
        return DesignerContext(product=product, version=version, version_text=version_text, details=details, warnings=tuple(warnings))

    def offline_context(self, version_id: str) -> DesignerContext:
        match = re.fullmatch(r"(mysql|mariadb)-(\d+(?:\.\d+)*)", version_id)
        if not match:
            raise ValueError(f"Unknown MySQL or MariaDB version {version_id!r}.")
        product = "MariaDB" if match.group(1) == "mariadb" else "MySQL"
        version = parse_version(match.group(2))
        # A version without a patch level means its latest release, so features of that line are offered.
        version = (*version, 999)[:3] if len(version) == 2 else version
        return DesignerContext(product=product, version=version, version_text=f"{product} {match.group(2)}", details={"sqlMode": set()},
                               warnings=("Offline model: engines, character sets and collations are typed; the server's lists are used "
                                         "when you connect.",))

    # -- catalog ------------------------------------------------------------------------------------------------

    def capabilities(self, context: DesignerContext) -> Capabilities:
        mysql = context.product == "MySQL"
        # MySQL 8.0.17 deprecated integer display widths, ZEROFILL, UNSIGNED on non-integer types and the BINARY modifier.
        legacy = not mysql or context.version < (8, 0, 17)
        fractional = _supports(context, (5, 6, 4), (5, 3))
        spatial_srid = mysql and context.version >= (8, 0, 3)
        text_defaults = not mysql and context.version >= (10, 2, 1)

        def number(id_: str, name: str, *, params: tuple[TypeParameter, ...] = (), integer: bool = False, aliases: tuple[str, ...] = (),
                   description: str = "") -> DataType:
            attributes = ("unsigned", "zerofill", "autoIncrement") if integer else (("unsigned", "zerofill") if legacy else ("zerofill",))
            width = (TypeParameter("width", "Display width", "integer", min=1, max=255),) if integer and legacy else ()
            return DataType(id_, name, "Numeric" if not integer else "Integer", params or width, attributes, aliases,
                            description=description, literal="integer" if integer else "decimal")

        def text(id_: str, name: str, params: tuple[TypeParameter, ...] = (), literal: str = "string", aliases: tuple[str, ...] = (),
                 description: str = "") -> DataType:
            return DataType(id_, name, "String", params, ("charset", "collation", "binary") if legacy else ("charset", "collation"), aliases,
                            description=description, literal=literal)

        fsp = (TypeParameter("fsp", "Fractional seconds", "integer", min=0, max=6),) if fractional else ()
        spatial = ("srid",) if spatial_srid else ()
        long_literal = "string" if text_defaults else "none"
        types = [
            number("tinyint", "TINYINT", integer=True), number("smallint", "SMALLINT", integer=True),
            number("mediumint", "MEDIUMINT", integer=True), number("int", "INT", integer=True, aliases=("INTEGER",)),
            number("bigint", "BIGINT", integer=True),
            number("decimal", "DECIMAL", aliases=("NUMERIC", "DEC", "FIXED"), params=(
                TypeParameter("precision", "Precision", "integer", min=1, max=65, default=10),
                TypeParameter("scale", "Scale", "integer", min=0, max=30, default=0))),
            number("float", "FLOAT", params=(TypeParameter("precision", "Precision", "integer", min=0, max=53),)),
            number("double", "DOUBLE", aliases=("DOUBLE PRECISION",)),
            DataType("bit", "BIT", "Numeric", (TypeParameter("length", "Length", "integer", min=1, max=64, default=1),), literal="bit"),
            DataType("boolean", "BOOLEAN", "Numeric", aliases=("BOOL",), description="Synonym for TINYINT(1).", literal="boolean"),
            text("char", "CHAR", (TypeParameter("length", "Length", "integer", min=0, max=255, default=1),)),
            text("varchar", "VARCHAR", (TypeParameter("length", "Length", "integer", required=True, min=0, max=65535, default=45),)),
            text("nchar", "NCHAR", (TypeParameter("length", "Length", "integer", min=0, max=255, default=1),),
                 description="CHAR in the national character set (utf8mb3)."),
            text("nvarchar", "NVARCHAR", (TypeParameter("length", "Length", "integer", required=True, min=0, max=65535, default=45),),
                 description="VARCHAR in the national character set (utf8mb3)."),
            text("tinytext", "TINYTEXT", literal=long_literal), text("text", "TEXT", literal=long_literal),
            text("mediumtext", "MEDIUMTEXT", literal=long_literal), text("longtext", "LONGTEXT", literal=long_literal),
            text("enum", "ENUM", (TypeParameter("values", "Values", "enum-list", required=True, max_items=65535, max_length=255),), literal="enum"),
            text("set", "SET", (TypeParameter("values", "Values", "enum-list", required=True, max_items=64, max_length=255),), literal="set"),
            DataType("binary", "BINARY", "Binary", (TypeParameter("length", "Length", "integer", min=0, max=255, default=1),)),
            DataType("varbinary", "VARBINARY", "Binary", (TypeParameter("length", "Length", "integer", required=True, min=0, max=65535, default=255),)),
            DataType("tinyblob", "TINYBLOB", "Binary", literal=long_literal), DataType("blob", "BLOB", "Binary", literal=long_literal),
            DataType("mediumblob", "MEDIUMBLOB", "Binary", literal=long_literal), DataType("longblob", "LONGBLOB", "Binary", literal=long_literal),
            DataType("date", "DATE", "Date and time", literal="temporal"),
            DataType("time", "TIME", "Date and time", fsp, literal="temporal"),
            DataType("datetime", "DATETIME", "Date and time", fsp, ("onUpdate",), literal="temporal"),
            DataType("timestamp", "TIMESTAMP", "Date and time", fsp, ("onUpdate",), literal="temporal"),
            DataType("year", "YEAR", "Date and time", literal="integer"),
        ]
        if _supports(context, (5, 7, 8), (10, 2, 7)):
            types.append(DataType("json", "JSON", "Other", literal="string" if not mysql else "none",
                                  description="Alias for LONGTEXT with a JSON check." if not mysql else "",
                                  min_version="MySQL 5.7.8 / MariaDB 10.2.7"))
        collection_aliases = ("GEOMCOLLECTION",) if mysql and context.version >= (8, 0, 11) else ()
        for name in ("GEOMETRY", "POINT", "LINESTRING", "POLYGON", "MULTIPOINT", "MULTILINESTRING", "MULTIPOLYGON", "GEOMETRYCOLLECTION"):
            types.append(DataType(name.lower(), name, "Spatial", attributes=spatial, literal="none",
                                  aliases=collection_aliases if name == "GEOMETRYCOLLECTION" else ()))

        collation_rows = context.details.get("collations", [])
        collations = [row[0] for row in collation_rows]
        charsets = [row[0] for row in context.details.get("charsets", [])]
        groups: dict[str, tuple[str, ...]] = {}
        for name, charset in collation_rows:
            groups[charset] = (*groups.get(charset, ()), name)
        engines = [row[0] for row in context.details.get("engines", [])]
        default_engine = next((row[0] for row in context.details.get("engines", []) if row[1] == "DEFAULT"), None)
        server_charset, server_collation = (context.details.get("serverDefaults") or [(None, None)])[0]

        def named(id_: str, label: str, choices: list[str], description: str = "", **extra: Any) -> Attribute:
            # Without a discovered list the name is typed, and restricted to characters such names use.
            return Attribute(id_, label, "choice", choices=tuple(choices), description=description, **extra) if choices else \
                Attribute(id_, label, "text", pattern=_IDENTIFIER_TEXT, description=description)

        deprecated = "Deprecated since MySQL 8.0.17." if mysql and legacy is False else ""
        attributes = [
            Attribute("unsigned", "Unsigned", "flag", short="UN", description="Only non-negative values."),
            Attribute("zerofill", "Zero fill", "flag", short="ZF", description=deprecated or "Pads displayed values with zeros; implies UNSIGNED.",
                      deprecated=bool(deprecated)),
            Attribute("autoIncrement", "Auto increment", "flag", short="AI", description="Numbers new rows automatically."),
            named("charset", "Character set", charsets, "The table's character set when empty."),
            named("collation", "Collation", collations, "The character set's default when empty.", filter_by="charset", choice_groups=groups),
            Attribute("onUpdate", "ON UPDATE CURRENT_TIMESTAMP", "flag", description="Set to the current time whenever the row changes."),
        ]
        if legacy:
            attributes.insert(3, Attribute("binary", "Binary", "flag", short="B", description="Use the binary collation of the character set."))
        if spatial_srid:
            attributes.append(Attribute("srid", "SRID", "integer", min=0, max=4_294_967_295, description="Spatial reference system."))
        options = (
            named("engine", "Engine", engines, f"Server default: {default_engine}." if default_engine else "The server's default engine when empty."),
            named("charset", "Character set", charsets, f"The schema's default when empty (server: {server_charset})." if server_charset
                  else "The schema's default when empty."),
            named("collation", "Collation", collations, f"The character set's default when empty (server: {server_collation})."
                  if server_collation else "The character set's default when empty.", filter_by="charset", choice_groups=groups),
            Attribute("rowFormat", "Row format", "choice", choices=_ROW_FORMATS, description="The engine's default when empty."),
            Attribute("autoIncrement", "AUTO_INCREMENT value", "integer", min=1, max=18_446_744_073_709_551_615,
                      description="The next value for the AUTO_INCREMENT column."),
        )
        computed = ComputedColumns("Generated", "G", "Stored", type_required=True,
                                   description="Computed from an expression; virtual unless stored.") \
            if _supports(context, (5, 7, 6), (5, 2)) else None
        descending = _supports(context, (8, 0), (10, 8))
        indexes = IndexSupport(types=(
            IndexType("INDEX", "Index", descending=descending, prefix_length=True,
                      description="B-tree index; DESC is honoured from MySQL 8.0 and MariaDB 10.8." if not descending else "B-tree index."),
            IndexType("FULLTEXT", "Full-text", unique=False, descending=False, description="Word search over text columns."),
            IndexType("SPATIAL", "Spatial", unique=False, descending=False, description="R-tree index over NOT NULL spatial columns."),
        ), default_type="INDEX", comments=True, unique_constraints=False)
        partition_hint = "e.g. 100 or MAXVALUE"
        partitioning = PartitioningSupport(strategies=(
            PartitionStrategy("RANGE", "RANGE", "expression", "range", "Rows go to the first partition whose bound exceeds the expression.",
                              values_hint=partition_hint),
            PartitionStrategy("RANGE COLUMNS", "RANGE COLUMNS", "columns", "range", values_hint="e.g. 100, 'm' or MAXVALUE"),
            PartitionStrategy("LIST", "LIST", "expression", "list", values_hint="e.g. 1, 2, 3"),
            PartitionStrategy("LIST COLUMNS", "LIST COLUMNS", "columns", "list", values_hint="e.g. 'a', 'b'"),
            PartitionStrategy("HASH", "HASH", "expression", "count", "Spread by an integer expression."),
            PartitionStrategy("LINEAR HASH", "LINEAR HASH", "expression", "count"),
            PartitionStrategy("KEY", "KEY", "columns", "count", "Spread by the server's hash of the columns."),
            PartitionStrategy("LINEAR KEY", "LINEAR KEY", "columns", "count"),
        ), alter=True)
        return Capabilities(
            dialect=context.product, server_version=context.version_text, data_types=tuple(types), default_type="int",
            column_attributes=tuple(attributes), table_options=options, computed=computed, expression_defaults=True,
            max_identifier_length=64, max_column_comment=1024, max_table_comment=2048, max_columns=4096, case_insensitive_names=True,
            warnings=context.warnings, indexes=indexes,
            foreign_keys=ForeignKeySupport(on_delete=_ACTIONS, on_update=_ACTIONS, default_action=""),
            triggers=TriggerSupport(timings=("BEFORE", "AFTER"), events=("INSERT", "UPDATE", "DELETE"), multiple_events=False,
                                    body_template="BEGIN\n  \nEND", description="Runs FOR EACH ROW; use NEW and OLD for the row."),
            partitioning=partitioning, alter=True, column_reorder=True)

    # -- SQL ----------------------------------------------------------------------------------------------------

    def quote_identifier(self, name: str) -> str:
        return "`" + name.replace("`", "``") + "`"

    @staticmethod
    def string_literal(context: DesignerContext, value: str) -> str:
        # With NO_BACKSLASH_ESCAPES a backslash is an ordinary character; otherwise it must be doubled.
        if "NO_BACKSLASH_ESCAPES" not in context.details.get("sqlMode", set()):
            value = value.replace("\\", "\\\\")
        return "'" + value.replace("'", "''") + "'"

    def script(self, statements: Sequence[str]) -> str:
        # Statements with their own ';' (trigger bodies) need another delimiter, exactly as the mysql client reads them.
        if any(";" in statement.rstrip().rstrip(";") for statement in statements):
            return "DELIMITER $$\n" + "\n\n".join(statement.rstrip().rstrip(";") + "$$" for statement in statements) + "\nDELIMITER ;"
        return "\n\n".join(statements)

    def identifier_problem(self, name: str, capabilities: Capabilities, what: str) -> str | None:
        if problem := super().identifier_problem(name, capabilities, what):
            return problem
        if name.endswith(" "):
            return f"The {what} name cannot end with a space."
        if any(ord(char) > 0xFFFF for char in name):
            return f"The {what} name cannot contain characters outside the Basic Multilingual Plane."
        return None

    def _literal(self, context: DesignerContext, data_type: DataType, column: ColumnDraft) -> tuple[str | None, str | None]:
        """(SQL, problem) for a literal default."""
        value, kind = column.default.value, data_type.literal
        if kind == "none":
            hint = " Use an expression default instead." if _supports(context, (8, 0, 13), (10, 2, 1)) else ""
            return None, f"{data_type.sql_name} columns cannot have a literal default.{hint}"
        if kind == "integer":
            if not _INTEGER.fullmatch(value.strip()):
                return None, "Enter a whole number."
            if column.attributes.get("unsigned") and value.strip().startswith("-"):
                return None, "An UNSIGNED column cannot default to a negative number."
            return value.strip(), None
        if kind == "decimal":
            return (value.strip(), None) if _DECIMAL.fullmatch(value.strip()) else (None, "Enter a number.")
        if kind == "bit":
            return (f"b'{value.strip()}'", None) if re.fullmatch(r"[01]{1,64}", value.strip()) else (None, "Enter the bits as binary digits, e.g. 101.")
        if kind == "boolean":
            mapped = {"true": "TRUE", "false": "FALSE", "1": "1", "0": "0"}.get(value.strip().lower())
            return (mapped, None) if mapped else (None, "Enter TRUE, FALSE, 1 or 0.")
        members = column.params.get("values")
        if kind == "enum" and isinstance(members, list) and value not in members:
            return None, f"'{value}' is not one of the ENUM values."
        if kind == "set" and isinstance(members, list) and value and any(item not in members for item in value.split(",")):
            return None, "Every SET member must be one of the values."
        return self.string_literal(context, value), None

    def literal_problem(self, context: DesignerContext, data_type: DataType, column: ColumnDraft) -> str | None:
        return self._literal(context, data_type, column)[1]

    def _declared_type(self, column: ColumnDraft, capabilities: Capabilities) -> str:
        text = column.type_id or ""
        if column.type_id == "decimal":
            text += f"({column.params.get('precision', 10)},{column.params.get('scale', 0)})"
        return text + (" unsigned" if column.attributes.get("unsigned") else "")

    def reference_problem(self, column: ColumnDraft, data_type: DataType | None, referenced_type: str) -> str | None:
        # Integer and DECIMAL size and sign must match; string lengths may differ (MySQL manual, FOREIGN KEY constraints).
        text = referenced_type.lower()
        base = re.match(r"[a-z]+", text)
        if data_type is None or base is None:
            return None
        local, remote = data_type.id, base.group(0)
        if local in _INTEGER_TYPES or remote in _INTEGER_TYPES:
            if local != remote or bool(column.attributes.get("unsigned")) != ("unsigned" in text):
                return f"integer type and sign must match ({referenced_type})."
            return None
        if local == "decimal" or remote == "decimal":
            mine = f"decimal({column.params.get('precision', 10)},{column.params.get('scale', 0)})"
            return None if text.startswith(mine) else f"precision and scale must match ({referenced_type})."
        families = ({"char", "varchar"}, {"binary", "varbinary"})
        if any(local in family and remote in family for family in families) or local == remote:
            return None
        return f"{data_type.sql_name} cannot reference {referenced_type}."

    def validate_table(self, context: DesignerContext, capabilities: Capabilities, draft: TableDraft) -> Iterable[Issue]:
        expression_defaults = _supports(context, (8, 0, 13), (10, 2, 1))
        automatic = [column for column in draft.columns if column.attributes.get("autoIncrement")]
        keyed = {part.column_id for index in draft.indexes if index.columns for part in index.columns[:1]}
        for column in automatic[1:]:
            yield Issue(f"columns.{column.id}.attributes.autoIncrement", "Only one AUTO_INCREMENT column is allowed per table.")
        for column in draft.columns:
            base = f"columns.{column.id}"
            data_type = capabilities.data_type(column.type_id)
            precision, scale = column.params.get("precision"), column.params.get("scale")
            if data_type is not None and data_type.id == "decimal" and isinstance(scale, int) and isinstance(precision, int) \
                    and not isinstance(scale, bool) and scale > precision:
                yield Issue(f"{base}.params.scale", "The scale cannot be larger than the precision.")
            if column.attributes.get("autoIncrement"):
                if not (column.primary_key or column.unique or column.id in keyed):
                    yield Issue(f"{base}.attributes.autoIncrement", "An AUTO_INCREMENT column must be in the primary key or unique.")
                if column.default.kind != "none":
                    yield Issue(f"{base}.default", "An AUTO_INCREMENT column cannot have a default.")
                if column.computed is not None:
                    yield Issue(f"{base}.attributes.autoIncrement", "A generated column cannot be AUTO_INCREMENT.")
            if column.computed is not None and column.attributes.get("onUpdate"):
                yield Issue(f"{base}.attributes.onUpdate", "A generated column cannot have ON UPDATE.")
            if column.default.kind == "expression" and not expression_defaults and not _CURRENT_TIMESTAMP.fullmatch(column.default.value.strip()):
                yield Issue(f"{base}.default", f"{context.product} {context.version_text} only accepts CURRENT_TIMESTAMP as an expression "
                                               "default (expressions need MySQL 8.0.13 or MariaDB 10.2.1).")
        columns = {column.id: column for column in draft.columns}
        for index in draft.indexes:
            for part in index.columns:
                column = columns.get(part.column_id)
                data_type = capabilities.data_type(column.type_id) if column else None
                if data_type is None:
                    continue
                if part.length is not None and data_type.category not in ("String", "Binary"):
                    yield Issue(f"indexes.{index.id}.columns", f"Only string and binary columns take a prefix length ({column.name}).")
                if index.type_id == "INDEX" and data_type.literal == "none" and data_type.category in ("String", "Binary") \
                        and part.length is None and data_type.id not in ("json",):
                    yield Issue(f"indexes.{index.id}.columns", f"{column.name} is a {data_type.sql_name}; give it a prefix length.")
                if index.type_id == "FULLTEXT" and data_type.category != "String":
                    yield Issue(f"indexes.{index.id}.columns", f"FULLTEXT indexes need text columns ({column.name}).")
                if index.type_id == "SPATIAL" and (data_type.category != "Spatial" or not (column.not_null or column.primary_key)):
                    yield Issue(f"indexes.{index.id}.columns", f"SPATIAL indexes need NOT NULL spatial columns ({column.name}).")

    def validate_changes(self, context: DesignerContext, capabilities: Capabilities, changes: TableChanges) -> Iterable[Issue]:
        for option, (old, new) in changes.options_changed.items():
            if is_set(old) and not is_set(new) and option in ("engine", "charset", "collation"):
                yield Issue(f"options.{option}", "MySQL cannot reset this to the default with ALTER TABLE; choose a value.")

    def change_warnings(self, context: DesignerContext, capabilities: Capabilities, changes: TableChanges) -> Iterable[ChangeWarning]:
        if "engine" in changes.options_changed:
            yield ChangeWarning("caution", "Changing the engine copies the whole table.")
        if "charset" in changes.options_changed or "collation" in changes.options_changed:
            yield ChangeWarning("caution", "The table's default character set and collation apply to new columns; existing columns keep theirs.")
        if changes.moved_columns or any(change.definition_changed for change in changes.changed_columns):
            yield ChangeWarning("caution", "Changing or moving columns may copy the table and lock it while that runs.")

    # -- CREATE ---------------------------------------------------------------------------------------------------

    def _table(self, draft: TableDraft) -> str:
        return f"{self.quote_identifier(draft.schema)}.{self.quote_identifier(draft.name)}"

    def _index_sql(self, context: DesignerContext, draft: TableDraft, index: IndexDraft) -> str:
        names = {column.id: column.name for column in draft.columns}
        parts = ", ".join(self.quote_identifier(names[part.column_id]) + (f"({part.length})" if part.length else "")
                          + (" DESC" if part.descending else "") for part in index.columns)
        kind = {"FULLTEXT": "FULLTEXT INDEX", "SPATIAL": "SPATIAL INDEX"}.get(index.type_id, "UNIQUE INDEX" if index.unique else "INDEX")
        return f"{kind} {self.quote_identifier(index.name)} ({parts})" + (f" COMMENT {self.string_literal(context, index.comment)}"
                                                                         if index.comment else "")

    def _foreign_key_sql(self, draft: TableDraft, key: ForeignKeyDraft) -> str:
        names = {column.id: column.name for column in draft.columns}
        quote = self.quote_identifier
        local = ", ".join(quote(names[pair.column_id]) for pair in key.columns)
        remote = ", ".join(quote(pair.referenced_column) for pair in key.columns)
        target = f"{quote(key.referenced_schema or draft.schema)}.{quote(key.referenced_table)}"
        sql = f"CONSTRAINT {quote(key.name)} FOREIGN KEY ({local}) REFERENCES {target} ({remote})"
        return sql + (f" ON DELETE {key.on_delete}" if key.on_delete else "") + (f" ON UPDATE {key.on_update}" if key.on_update else "")

    def _trigger_sql(self, draft: TableDraft, trigger: TriggerDraft) -> str:
        quote = self.quote_identifier
        body = trigger.body.strip().rstrip(";").rstrip()
        return f"CREATE TRIGGER {quote(draft.schema)}.{quote(trigger.name)} {trigger.timing} {trigger.events[0]} ON {self._table(draft)} FOR EACH ROW {body};"

    def _partition_sql(self, draft: TableDraft, partitioning: PartitioningDraft) -> str:
        names = {column.id: column.name for column in draft.columns}
        source = partitioning.expression.strip() if partitioning.strategy in ("RANGE", "LIST", "HASH", "LINEAR HASH") \
            else ", ".join(self.quote_identifier(names[column_id]) for column_id in partitioning.columns)
        sql = f"PARTITION BY {partitioning.strategy} ({source})"
        if partitioning.strategy in ("HASH", "LINEAR HASH", "KEY", "LINEAR KEY"):
            return sql + f" PARTITIONS {int(partitioning.count or 1)}"
        values = "VALUES LESS THAN" if partitioning.strategy.startswith("RANGE") else "VALUES IN"
        rows = ",\n".join(f"  PARTITION {self.quote_identifier(definition.name)} {values} ({definition.values.strip()})"
                          for definition in partitioning.partitions)
        return f"{sql} (\n{rows}\n)"

    def create_model_schema(self, context: DesignerContext, name: str) -> str:
        return f"CREATE SCHEMA IF NOT EXISTS {self.quote_identifier(name)};"

    def create_table(self, context: DesignerContext, capabilities: Capabilities, draft: TableDraft) -> list[str]:
        quote = self.quote_identifier
        lines = [f"  {self._column_sql(context, capabilities, column)}" for column in draft.columns]
        key = draft.primary_key_columns()
        if key:
            lines.append(f"  PRIMARY KEY ({', '.join(quote(column.name) for column in key)})")
        unique_single = {index.columns[0].column_id for index in draft.indexes if index.unique and len(index.columns) == 1}
        for column in draft.columns:
            # A lone primary key column is unique already; so is a column with its own unique index.
            if column.unique and not (column.primary_key and len(key) == 1) and column.id not in unique_single:
                lines.append(f"  UNIQUE ({quote(column.name)})")
        lines.extend(f"  {self._index_sql(context, draft, index)}" for index in draft.indexes)
        lines.extend(f"  {self._foreign_key_sql(draft, foreign)}" for foreign in draft.foreign_keys)
        options = self._options_sql(context, draft.options, draft.comment)
        sql = f"CREATE TABLE {self._table(draft)} (\n" + ",\n".join(lines) + "\n)" + (" " + " ".join(options) if options else "")
        if draft.partitioning is not None:
            sql += "\n" + self._partition_sql(draft, draft.partitioning)
        return [sql + ";", *(self._trigger_sql(draft, trigger) for trigger in draft.triggers)]

    def _options_sql(self, context: DesignerContext, options: dict, comment: str | None) -> list[str]:
        clauses = []
        for option, clause in (("engine", "ENGINE={}"), ("charset", "DEFAULT CHARACTER SET={}"), ("collation", "COLLATE={}"),
                               ("rowFormat", "ROW_FORMAT={}"), ("autoIncrement", "AUTO_INCREMENT={}")):
            if is_set(value := options.get(option)):
                clauses.append(clause.format(value))
        if comment:
            clauses.append(f"COMMENT={self.string_literal(context, comment)}")
        return clauses

    def _column_sql(self, context: DesignerContext, capabilities: Capabilities, column: ColumnDraft) -> str:
        data_type = capabilities.data_type(column.type_id)
        assert data_type is not None  # validated before generation
        attributes = column.attributes
        parts = [self.quote_identifier(column.name), type_sql(data_type, column.params, lambda value: self.string_literal(context, value))]
        if attributes.get("unsigned"):
            parts.append("UNSIGNED")
        if attributes.get("zerofill"):
            parts.append("ZEROFILL")
        if attributes.get("binary"):
            parts.append("BINARY")
        if is_set(charset := attributes.get("charset")):
            parts.append(f"CHARACTER SET {charset}")
        if is_set(collation := attributes.get("collation")):
            parts.append(f"COLLATE {collation}")
        if is_set(srid := attributes.get("srid")) and not isinstance(srid, bool):
            parts.append(f"SRID {int(srid)}")
        if column.computed is not None:
            parts.append(f"GENERATED ALWAYS AS ({column.computed.expression.strip()}) {'STORED' if column.computed.persisted else 'VIRTUAL'}")
        parts.append("NOT NULL" if column.not_null or column.primary_key else "NULL")
        default = column.default
        if default.kind == "null":
            parts.append("DEFAULT NULL")
        elif default.kind == "literal":
            parts.append(f"DEFAULT {self._literal(context, data_type, column)[0]}")
        elif default.kind == "expression":
            expression = default.value.strip()
            parts.append(f"DEFAULT {expression if _CURRENT_TIMESTAMP.fullmatch(expression) else f'({expression})'}")
        if attributes.get("onUpdate"):
            fsp = column.params.get("fsp")
            parts.append(f"ON UPDATE CURRENT_TIMESTAMP{f'({fsp})' if isinstance(fsp, int) and fsp else ''}")
        if attributes.get("autoIncrement"):
            parts.append("AUTO_INCREMENT")
        if column.comment:
            parts.append(f"COMMENT {self.string_literal(context, column.comment)}")
        return " ".join(parts)

    # -- ALTER ----------------------------------------------------------------------------------------------------

    def alter_table(self, context: DesignerContext, capabilities: Capabilities, changes: TableChanges) -> list[str]:
        """Separate ALTER statements in a safe order: drops, column changes, additions, positions, keys, options, rename.

        MySQL runs each ALTER atomically, but not the sequence; the editor reports which statements completed.
        """
        old, new = changes.original, changes.modified
        quote, table = self.quote_identifier, self._table(old)
        alter = lambda clauses: f"ALTER TABLE {table}\n  " + ",\n  ".join(clauses) + ";"  # noqa: E731
        statements: list[str] = []
        if changes.dropped_foreign_keys:
            statements.append(alter([f"DROP FOREIGN KEY {quote(key.name)}" for key in changes.dropped_foreign_keys]))
        statements.extend(f"DROP TRIGGER {quote(old.schema)}.{quote(trigger.name)};" for trigger in changes.dropped_triggers)
        drops = [f"DROP INDEX {quote(index.name)}" for index in changes.dropped_indexes]
        if changes.primary_key_changed and any(column.primary_key for column in old.columns):
            drops.append("DROP PRIMARY KEY")
        drops.extend(f"DROP COLUMN {quote(column.name)}" for column in changes.dropped_columns)
        if drops:
            statements.append(alter(drops))
        moved = set(changes.moved_columns)
        changed = [f"CHANGE COLUMN {quote(change.old.name)} {self._column_sql(context, capabilities, change.new)}"
                   for change in changes.changed_columns if change.renamed or change.definition_changed or change.comment_changed]
        if changed:
            statements.append(alter(changed))
        names = {column.id: column.name for column in new.columns}
        position = lambda column_id: f"AFTER {quote(names[previous])}" if (previous := changes.predecessor(column_id)) else "FIRST"  # noqa: E731
        if changes.added_columns:
            statements.append(alter([f"ADD COLUMN {self._column_sql(context, capabilities, column)} {position(column.id)}"
                                     for column in changes.added_columns]))
        if moved:
            statements.append(alter([f"MODIFY COLUMN {self._column_sql(context, capabilities, column)} {position(column.id)}"
                                     for column in new.columns if column.id in moved]))
        adds = []
        if changes.primary_key_changed and any(column.primary_key for column in new.columns):
            adds.append(f"ADD PRIMARY KEY ({', '.join(quote(column.name) for column in new.primary_key_columns())})")
        adds.extend(f"ADD {self._index_sql(context, new, index)}" for index in changes.added_indexes)
        if adds:
            statements.append(alter(adds))
        option_values = {option: new.options.get(option) for option in changes.options_changed}
        options = self._options_sql(context, option_values, None)
        if changes.comment_changed:
            options.append(f"COMMENT={self.string_literal(context, new.comment)}")
        if options:
            statements.append(f"ALTER TABLE {table} " + " ".join(options) + ";")
        if changes.added_foreign_keys:
            statements.append(alter([f"ADD {self._foreign_key_sql(new, key)}" for key in changes.added_foreign_keys]))
        if changes.partitioning_changed:
            statements.append(f"ALTER TABLE {table} REMOVE PARTITIONING;" if new.partitioning is None
                              else f"ALTER TABLE {table}\n{self._partition_sql(new, new.partitioning)};")
        current = TableDraft(schema=old.schema, name=old.name, columns=new.columns)
        statements.extend(self._trigger_sql(current, trigger) for trigger in changes.added_triggers)
        if changes.renamed:
            statements.extend(self.rename_table(context, old.schema, old.name, new.name))
        return statements

    def rename_table(self, context: DesignerContext, schema: str, table: str, new_name: str) -> list[str]:
        quote = self.quote_identifier
        return [f"RENAME TABLE {quote(schema)}.{quote(table)} TO {quote(schema)}.{quote(new_name)};"]

    def table_ddl(self, connection: Any, context: DesignerContext, schema: str, table: str) -> str:
        if not self._query(connection, "SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s", (schema, table)):
            raise TableNotFoundError(f"Table {schema}.{table} does not exist or is not visible to this account.")
        rows = self._query(connection, f"SHOW CREATE TABLE {self.quote_identifier(schema)}.{self.quote_identifier(table)}", ())
        triggers = self._query(connection, "SELECT TRIGGER_NAME FROM INFORMATION_SCHEMA.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = %s "
                                           "AND EVENT_OBJECT_TABLE = %s ORDER BY ACTION_ORDER", (schema, table))
        statements = [str(rows[0][1]) + ";"]
        for (name,) in triggers:
            created = self._query(connection, f"SHOW CREATE TRIGGER {self.quote_identifier(schema)}.{self.quote_identifier(str(name))}", ())
            statements.append(str(created[0][2]) + ";")
        return self.script(statements)

    # -- reading ----------------------------------------------------------------------------------------------------

    def read_table(self, connection: Any, context: DesignerContext, schema: str, table: str) -> TableDraft:
        capabilities = self.capabilities(context)
        owner = (schema, table)
        found = self._query(connection, "SELECT ENGINE, TABLE_COLLATION, CREATE_OPTIONS, AUTO_INCREMENT, TABLE_COMMENT FROM INFORMATION_SCHEMA.TABLES "
                                        "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s AND TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED')", owner)
        if not found:
            raise TableNotFoundError(f"Table {schema}.{table} does not exist or is not visible to this account.")
        engine, table_collation, create_options, auto_increment, comment = found[0]
        collation_owner = dict(context.details.get("collations", []))
        if table_collation and table_collation not in collation_owner:
            rows = self._query(connection, "SELECT CHARACTER_SET_NAME FROM INFORMATION_SCHEMA.COLLATIONS WHERE COLLATION_NAME = %s",
                               (table_collation,))
            if rows:
                collation_owner[str(table_collation)] = str(rows[0][0])
        options: dict[str, Any] = {}
        if engine:
            options["engine"] = str(engine)
        if table_collation:
            options["collation"] = str(table_collation)
            if table_collation in collation_owner:
                options["charset"] = collation_owner[str(table_collation)]
        if row_format := re.search(r"row_format=(\w+)", str(create_options or ""), re.I):
            options["rowFormat"] = row_format.group(1).upper()
        if auto_increment is not None and capabilities.table_option("autoIncrement"):
            options["autoIncrement"] = int(auto_increment)

        generated = capabilities.computed is not None
        srid = capabilities.column_attribute("srid") is not None
        column_rows = self._query(
            connection, "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT, CHARACTER_SET_NAME, COLLATION_NAME, "
                        + ("GENERATION_EXPRESSION" if generated else "NULL") + ", " + ("SRS_ID" if srid else "NULL")
                        + " FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s ORDER BY ORDINAL_POSITION", owner)
        columns: list[ColumnDraft] = []
        for position, (name, declared, nullable, default, extra, column_comment, charset, collation, expression, srs) in enumerate(column_rows, 1):
            columns.append(self._read_column(context, capabilities, f"col-{position}", str(name), str(declared), nullable == "YES", default,
                                             str(extra or ""), str(column_comment or ""), charset, collation, expression, srs,
                                             options.get("collation")))
        by_name = {column.name.casefold(): column for column in columns}

        index_rows = self._query(connection, "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SUB_PART, COLLATION, INDEX_TYPE, INDEX_COMMENT "
                                             "FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s "
                                             "ORDER BY INDEX_NAME, SEQ_IN_INDEX", owner)
        grouped: dict[str, list[tuple[Any, ...]]] = {}
        for row in index_rows:
            grouped.setdefault(str(row[0]), []).append(row)
        notes: list[str] = []
        primary = [str(row[2]).casefold() for row in grouped.pop("PRIMARY", [])]
        columns = [replace(column, primary_key=True, not_null=True) if column.name.casefold() in primary else column for column in columns]
        by_name = {column.name.casefold(): column for column in columns}
        indexes: list[IndexDraft] = []
        for number, (index_name, rows) in enumerate(grouped.items(), 1):
            if any(row[2] is None or str(row[2]).casefold() not in by_name for row in rows):
                notes.append(f"Index {index_name} uses expressions and is outside the editable table definition.")
                continue
            kind = str(rows[0][5]).upper()
            indexes.append(IndexDraft(
                id=f"idx-{number}", name=index_name, type_id=kind if kind in ("FULLTEXT", "SPATIAL") else "INDEX", unique=not int(rows[0][1]),
                columns=tuple(IndexColumn(by_name[str(row[2]).casefold()].id, descending=row[4] == "D",
                                          length=int(row[3]) if row[3] is not None else None) for row in rows),
                comment=str(rows[0][6] or "")))

        key_rows = self._query(connection, "SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, "
                                           "k.REFERENCED_COLUMN_NAME, r.DELETE_RULE, r.UPDATE_RULE "
                                           "FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS r "
                                           "ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME "
                                           "AND r.TABLE_NAME = k.TABLE_NAME WHERE k.TABLE_SCHEMA = %s AND k.TABLE_NAME = %s "
                                           "AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION", owner)
        keys: dict[str, list[tuple[Any, ...]]] = {}
        for row in key_rows:
            keys.setdefault(str(row[0]), []).append(row)
        foreign_keys = [ForeignKeyDraft(id=f"fk-{number}", name=name, referenced_schema=str(rows[0][2]), referenced_table=str(rows[0][3]),
                                        columns=tuple(ForeignKeyColumn(by_name[str(row[1]).casefold()].id, str(row[4])) for row in rows),
                                        on_delete=str(rows[0][5]), on_update=str(rows[0][6]))
                        for number, (name, rows) in enumerate(keys.items(), 1)]

        trigger_rows = self._query(connection, "SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT FROM INFORMATION_SCHEMA.TRIGGERS "
                                               "WHERE EVENT_OBJECT_SCHEMA = %s AND EVENT_OBJECT_TABLE = %s ORDER BY ACTION_ORDER", owner)
        triggers = [TriggerDraft(id=f"trg-{number}", name=str(name), timing=str(timing), events=(str(event),), body=str(body))
                    for number, (name, timing, event, body) in enumerate(trigger_rows, 1)]

        partition_rows = self._query(connection, "SELECT PARTITION_NAME, PARTITION_METHOD, PARTITION_EXPRESSION, PARTITION_DESCRIPTION, "
                                                 "SUBPARTITION_NAME FROM INFORMATION_SCHEMA.PARTITIONS WHERE TABLE_SCHEMA = %s "
                                                 "AND TABLE_NAME = %s AND PARTITION_NAME IS NOT NULL ORDER BY PARTITION_ORDINAL_POSITION", owner)
        partitioning = self._read_partitioning(partition_rows, by_name, notes)
        return TableDraft(schema=schema, name=table, columns=tuple(columns), comment=str(comment or ""), options=options,
                          indexes=tuple(indexes), foreign_keys=tuple(foreign_keys), triggers=tuple(triggers), partitioning=partitioning,
                          origin={**({"notes": notes} if notes else {}),
                                  **({"primaryKeyOrder": [by_name[name].id for name in primary]} if len(primary) > 1 else {})})

    def _read_partitioning(self, rows: list[tuple[Any, ...]], by_name: dict[str, ColumnDraft], notes: list[str]) -> PartitioningDraft | None:
        if not rows:
            return None
        if any(row[4] for row in rows):
            notes.append("The table has subpartitions, which the designer does not edit; partitioning changes would remove them.")
        method, expression = str(rows[0][1]), str(rows[0][2] or "")
        names = [part.strip().strip("`").replace("``", "`") for part in split_arguments(expression)]
        if method in ("RANGE COLUMNS", "LIST COLUMNS", "KEY", "LINEAR KEY"):
            columns = tuple(by_name[name.casefold()].id for name in names if name.casefold() in by_name)
            expression = ""
        else:
            columns = ()
        if method in ("HASH", "LINEAR HASH", "KEY", "LINEAR KEY"):
            return PartitioningDraft(strategy=method, expression=expression, columns=columns, count=len({row[0] for row in rows}))
        seen: dict[str, PartitionDefinition] = {}
        for number, row in enumerate(rows, 1):
            seen.setdefault(str(row[0]), PartitionDefinition(f"part-{number}", str(row[0]), str(row[3] or "")))
        return PartitioningDraft(strategy=method, expression=expression, columns=columns, partitions=tuple(seen.values()))

    def _read_column(self, context: DesignerContext, capabilities: Capabilities, column_id: str, name: str, declared: str, nullable: bool,
                     default: Any, extra: str, comment: str, charset: Any, collation: Any, expression: Any, srs: Any,
                     table_collation: Any) -> ColumnDraft:
        type_id, params, attributes = self._read_type(capabilities, declared)
        lowered = extra.lower()
        if "auto_increment" in lowered:
            attributes["autoIncrement"] = True
        if "on update current_timestamp" in lowered and capabilities.column_attribute("onUpdate"):
            attributes["onUpdate"] = True
        if collation and collation != table_collation:
            attributes["collation"] = str(collation)
            if charset:
                attributes["charset"] = str(charset)
        if srs is not None:
            attributes["srid"] = int(srs)
        computed = None
        if "generated" in lowered and expression and ("virtual" in lowered or "stored" in lowered or "persistent" in lowered):
            computed = Computed(str(expression), persisted="stored" in lowered or "persistent" in lowered)
        return ColumnDraft(id=column_id, name=name, type_id=type_id, params=params, not_null=not nullable,
                           default=DefaultValue() if computed else self._read_default(context, type_id, default, extra, nullable),
                           comment=comment, attributes=attributes, computed=computed)

    def _read_type(self, capabilities: Capabilities, declared: str) -> tuple[str | None, dict[str, Any], dict[str, Any]]:
        match = re.fullmatch(r"\s*([a-z ]+?)\s*(?:\((.*)\))?((?:\s+(?:unsigned|signed|zerofill))*)\s*", declared, re.S | re.I)
        if not match:
            return declared.lower(), {}, {}
        name, arguments, flags = match.group(1).upper(), match.group(2), match.group(3).lower()
        data_type = next((item for item in capabilities.data_types if item.sql_name == name or name in item.aliases), None)
        attributes: dict[str, Any] = {}
        if "unsigned" in flags:
            attributes["unsigned"] = True
        if "zerofill" in flags:
            attributes["zerofill"] = True
        if data_type is None:
            return name.lower(), {}, attributes
        params: dict[str, Any] = {}
        values = split_arguments(arguments) if arguments is not None else []
        for parameter, value in zip(data_type.parameters, values):
            if parameter.kind == "enum-list":
                params[parameter.id] = [unquote_literal(item) or "" for item in values]
                break
            params[parameter.id] = int(value) if re.fullmatch(r"\d+", value) else value
        return data_type.id, params, attributes

    def _read_default(self, context: DesignerContext, type_id: str | None, default: Any, extra: str, nullable: bool) -> DefaultValue:
        if default is None:
            return DefaultValue()
        text = str(default)
        if context.product == "MariaDB":
            # MariaDB 10.2.7+ writes defaults as SQL: quoted literals, NULL, numbers or expressions.
            if text.upper() == "NULL":
                return DefaultValue() if nullable else DefaultValue("null")
            if (literal := unquote_literal(text)) is not None:
                return DefaultValue("literal", literal)
            if _DECIMAL.fullmatch(text):
                return DefaultValue("literal", text)
            return DefaultValue("expression", text)
        if "DEFAULT_GENERATED" in extra.upper() or (_CURRENT_TIMESTAMP.fullmatch(text) and type_id in ("timestamp", "datetime")):
            return DefaultValue("expression", text)
        if type_id == "bit" and (match := re.fullmatch(r"b'([01]*)'", text)):
            return DefaultValue("literal", match.group(1))
        return DefaultValue("literal", text)
