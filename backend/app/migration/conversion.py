"""Step 08 of the migration wizard: convert source definitions for the target and plan their creation. Nothing is executed.

Source tables arrive as table designer drafts. Each becomes a draft for the target (types from :mod:`app.migration.types`,
identity, defaults, indexes, keys remapped to the target namespaces), validated and turned into SQL by the target
plugin's own table designer. Views and routines are copied with their CREATE header retargeted within one dialect;
between dialects they are unsupported until the user writes their SQL. The plan orders everything deterministically:
schemas, sequences, tables (keys deferred), foreign keys, views, routines, triggers. User overrides (an edited target
draft, manual SQL, or an exclusion) are applied on every run, so regenerating never loses them.
"""

import hashlib
import json
import logging
import re
from collections.abc import Iterable
from dataclasses import dataclass, field, replace
from typing import Any

from app.database.session import SqlSession
from app.migration import sqltext
from app.migration.types import Finding, TypeResult, convert_type
from app.modeling.engineering import _creation_order
from app.plugins.base import ConnectorPlugin, UnsupportedCapabilityError
from app.plugins.table_designer import (Capabilities, ColumnDraft, Computed, DefaultValue, DesignerContext, ForeignKeyDraft, IndexColumn,
                                        IndexDraft, TableDesigner, TableDraft)
from app.plugins.table_diff import diff_tables
from app.services.table_designer_service import session_designer

log = logging.getLogger(__name__)

PHASES = (("schemas", "Schemas"), ("sequences", "Sequences"), ("tables", "Tables"), ("foreign-keys", "Foreign keys (deferred)"),
          ("views", "Views"), ("routines", "Routines"), ("triggers", "Triggers"))
_TEXT_TYPES = {"tinytext", "text", "mediumtext", "longtext", "tinyblob", "blob", "mediumblob", "longblob", "json"}
#: Bytes per character MySQL reserves for utf8mb4 when it checks the 65,535-byte row limit.
_UTF8MB4 = 4


def object_key(*parts: str) -> str:
    """The key the frontend uses for an object (``JSON.stringify`` of its parts)."""
    return json.dumps(list(parts), ensure_ascii=False, separators=(",", ":"))


# -- endpoints -------------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Endpoint:
    plugin: ConnectorPlugin
    designer: TableDesigner
    context: DesignerContext
    capabilities: Capabilities
    dialect: str
    live: bool


def _offline_version_id(plugin: ConnectorPlugin, product: str, version: tuple[int, ...]) -> str | None:
    """The plugin's offline modeling version closest to (not newer than, when possible) the server's version."""
    candidates: list[tuple[tuple[int, ...], str]] = []
    for item in plugin.modeling_versions():
        identifier = item["id"]
        if plugin.sql_dialect == "tsql":
            numbers = {"2016": (13,), "2017": (14,), "2019": (15,), "2022": (16,)}.get(identifier)
        else:
            match = re.fullmatch(r"(mysql|mariadb)-(\d+)\.(\d+)", identifier)
            numbers = (int(match.group(2)), int(match.group(3))) if match and match.group(1) == product.lower() else None
        if numbers:
            candidates.append((numbers, identifier))
    if not candidates:
        return None
    older = [item for item in candidates if item[0] <= version[:len(item[0])]]
    return (max(older) if older else min(candidates))[1]


def resolve_endpoint(plugin: ConnectorPlugin, session: SqlSession | None, product: str, version: tuple[int, ...]) -> Endpoint:
    """The designer for a server: discovered on its live session, or offline from the version its probe reported."""
    designer = plugin.table_designer()
    if designer is None or not plugin.sql_dialect:
        raise UnsupportedCapabilityError(f"{plugin.name} has no table designer to convert definitions with.")
    if session is not None:
        designer, context = session_designer(session)
        live = True
    else:
        version_id = _offline_version_id(plugin, product, version)
        if version_id is None:
            raise UnsupportedCapabilityError(f"{plugin.name} cannot describe {product} {'.'.join(map(str, version))} offline.")
        context = designer.offline_context(version_id)
        # The offline catalog of the nearest release, with the server's real version for version-dependent rules.
        context = replace(context, version=version or context.version, product=product or context.product)
        live = False
    return Endpoint(plugin, designer, context, designer.capabilities(context), plugin.sql_dialect, live)


# -- results ---------------------------------------------------------------------------------------------------------


@dataclass
class Message:
    severity: str
    message: str
    path: str | None = None

    def to_json(self) -> dict[str, Any]:
        return {"severity": self.severity, "message": self.message, **({"path": self.path} if self.path else {})}


@dataclass
class Converted:
    key: str
    kind: str  # table, view, routine, sequence, trigger
    schema: str
    name: str
    target_schema: str
    target_name: str
    messages: list[Message] = field(default_factory=list)
    columns: list[dict[str, Any]] = field(default_factory=list)
    source_sql: str | None = None
    draft: TableDraft | None = None
    #: Statements per plan phase.
    statements: dict[str, list[str]] = field(default_factory=dict)
    unsupported: bool = False
    review: bool = False
    overridden: str | None = None  # "draft" or "sql"
    excluded: bool = False
    depends_on: list[str] = field(default_factory=list)
    routine_kind: str | None = None
    #: Fingerprint of the generated target draft; an edit records the one it started from.
    basis: str | None = None
    #: Foreign keys that are created: those toward tables that are created too.
    planned_keys: tuple[ForeignKeyDraft, ...] = ()

    def add(self, severity: str, message: str, path: str | None = None) -> None:
        self.messages.append(Message(severity, message, path))
        self.review |= severity == "warning"

    def add_findings(self, findings: Iterable[Finding], prefix: str = "", path: str | None = None) -> None:
        for finding in findings:
            self.add(finding.severity, prefix + finding.message, path)

    @property
    def failed(self) -> bool:
        return any(message.severity == "error" for message in self.messages) and not self.unsupported

    @property
    def status(self) -> str:
        if self.overridden == "sql":
            return "manually-resolved"
        if self.unsupported:
            return "unsupported"
        if self.failed:
            return "failed"
        if self.overridden:
            return "manually-resolved"
        return "warning" if self.review else "converted"

    @property
    def blocking(self) -> bool:
        return not self.excluded and self.status in ("unsupported", "failed")

    def to_json(self, draft_json) -> dict[str, Any]:
        sql = [statement for phase, _ in PHASES for statement in self.statements.get(phase, [])]
        return {
            "key": self.key, "kind": self.kind, "routineKind": self.routine_kind, "schema": self.schema, "name": self.name,
            "targetSchema": self.target_schema, "targetName": self.target_name, "status": self.status, "blocking": self.blocking,
            "excluded": self.excluded, "overridden": self.overridden, "messages": [message.to_json() for message in self.messages],
            "columns": self.columns, "sourceSql": self.source_sql, "targetSql": sql, "dependsOn": self.depends_on,
            "draft": draft_json(self.draft) if self.draft is not None else None, "basis": self.basis,
        }


# -- conversion ------------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Override:
    draft: TableDraft | None = None
    sql: str | None = None
    excluded: bool = False
    #: The generated draft's fingerprint when the draft was edited.
    basis: str | None = None


def plan_fingerprint(phases: list[dict[str, Any]]) -> str:
    """Identifies a plan by its content; an approval names the fingerprint it approved."""
    return hashlib.sha256(json.dumps(phases, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def draft_fingerprint(draft: TableDraft) -> str:
    from app.models.responses import draft_to_json
    return hashlib.sha256(json.dumps(draft_to_json(draft), sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()[:16]


@dataclass
class Request:
    source: Endpoint
    target: Endpoint
    #: Source schema → target namespace (schema or database) name.
    schema_map: dict[str, str]
    #: Introspected schemas holding only the objects chosen in Source Objects.
    schemas: list[dict[str, Any]]
    existing_target_schemas: set[str]
    overrides: dict[str, Override]


def type_text(capabilities: Capabilities, type_id: str | None, params: dict[str, Any]) -> str:
    """A draft type as SQL text, for showing mappings: ``NVARCHAR(MAX)``, ``DECIMAL(20,0)``, ``ENUM('a','b')``."""
    if type_id is None:
        return "(computed)"
    data_type = capabilities.data_type(type_id)
    name = data_type.sql_name if data_type else type_id.upper()
    parameters = data_type.parameters if data_type else ()
    values = []
    for parameter in parameters:
        value = params.get(parameter.id)
        if value is None or value == "":
            continue
        values.append(", ".join(f"'{item}'" for item in value) if isinstance(value, list) else str(value))
    return f"{name}({','.join(values)})" if values else name


def _fold(name: str) -> str:
    return name.casefold()


class Converter:
    def __init__(self, request: Request) -> None:
        self.request = request
        self.source = request.source
        self.target = request.target
        self.cross = self.source.dialect != self.target.dialect
        self.objects: list[Converted] = []
        self.cross_triggers: list[Converted] = []
        self.creatable: set[tuple[str, str]] = set()
        # (source schema, source table) folded → (target schema, target table) for every migrated table.
        self.table_names: dict[tuple[str, str], tuple[str, str]] = {}

    def target_schema(self, schema: str) -> str:
        return self.request.schema_map.get(schema, schema)

    def qualified(self, schema: str, name: str) -> str:
        quote = self.target.designer.quote_identifier
        return f"{quote(schema)}.{quote(name)}"

    def limited(self, name: str) -> str:
        return name[:self.target.capabilities.max_identifier_length]

    # -- entry -------------------------------------------------------------------------------------------------------

    def run(self) -> dict[str, Any]:
        tables: list[tuple[dict[str, Any], dict[str, Any]]] = []
        for schema in self.request.schemas:
            for table in schema.get("tables", []):
                tables.append((schema, table))
                override = self.request.overrides.get(object_key(schema["name"], "table", table["name"]))
                name = override.draft.name if override and override.draft else table["name"]
                self.table_names[(_fold(schema["name"]), _fold(table["name"]))] = (self.target_schema(schema["name"]), name)
        converted_tables = [self.convert_table(schema, table) for schema, table in tables]
        self.validate_tables(converted_tables)
        for item in converted_tables:
            self.table_statements(item)
        for schema in self.request.schemas:
            for module in schema.get("views", []) + schema.get("routines", []):
                self.objects.append(self.convert_module(schema["name"], module))
            for sequence in schema.get("sequences", []):
                self.objects.append(self.convert_sequence(schema["name"], sequence))
        self.objects[:0] = converted_tables
        self.objects.extend(self.cross_triggers)
        for item in self.objects:
            self.apply_sql_override(item)
        return self.result()

    # -- tables ------------------------------------------------------------------------------------------------------

    def convert_table(self, schema: dict[str, Any], table: dict[str, Any]) -> Converted:
        source_draft: TableDraft = table["definition"]
        target_schema = self.target_schema(schema["name"])
        item = Converted(object_key(schema["name"], "table", table["name"]), "table", schema["name"], table["name"], target_schema, table["name"])
        item.source_sql = self.source_sql(source_draft)
        override = self.request.overrides.get(item.key)
        draft, columns = self.convert_draft(item, source_draft, table.get("checks") or [])
        item.columns = columns
        item.basis = draft_fingerprint(draft)
        if override and override.draft is not None:
            draft = replace(override.draft, schema=target_schema)
            item.overridden = "draft"
            item.add("info", "Edited by hand: the edited target definition is used instead of the generated one.")
            if override.basis and override.basis != item.basis:
                item.add("warning", "The source or the conversion changed after this table was edited. Review the edit, or reset it to "
                                    "use the new conversion.")
        item.target_name = draft.name
        item.draft = draft
        if override and override.excluded:
            item.excluded = True
        return item

    def source_sql(self, draft: TableDraft) -> str | None:
        source = self.source
        try:
            statements = source.designer.create_table(source.context, source.capabilities, replace(draft, triggers=()))
            statements += self.trigger_statements(source, replace(draft, triggers=()), draft)
            return source.designer.script(statements)
        except Exception as error:  # noqa: BLE001 - the source text is informational; its absence is reported
            log.debug("Source DDL of %s.%s could not be written: %s", draft.schema, draft.name, error)
            return None

    def convert_draft(self, item: Converted, draft: TableDraft, checks: list[dict[str, Any]]) -> tuple[TableDraft, list[dict[str, Any]]]:
        target, source = self.target, self.source
        capabilities = target.capabilities
        columns: list[ColumnDraft] = []
        mapping: list[dict[str, Any]] = []
        enum_checks: list[tuple[str, list[str]]] = []
        table_options: dict[str, Any] = {}
        for column in draft.columns:
            result = convert_type(source.dialect, target.dialect, column, capabilities)
            converted, findings = self.convert_column(column, result)
            columns.append(converted)
            path = f"columns.{column.id}"
            item.add_findings(result.findings, f"{column.name}: ", path)
            item.add_findings(findings, f"{column.name}: ", path)
            if result.unsupported:
                item.unsupported = True
            if column.type_id == "enum" and self.cross and column.params.get("values"):
                enum_checks.append((converted.name, [str(value) for value in column.params["values"]]))
            seed = column.attributes.get("identitySeed")
            if self.cross and target.dialect == "mysql" and isinstance(seed, int) and seed > 1 and column.attributes.get("identity"):
                table_options["autoIncrement"] = seed
            mapping.append({"id": column.id, "name": column.name, "sourceType": type_text(source.capabilities, column.type_id, column.params),
                            "targetType": type_text(capabilities, converted.type_id, dict(converted.params)), "lossy": result.lossy,
                            "review": result.review or any(finding.severity == "warning" for finding in findings),
                            "notes": [finding.message for finding in [*result.findings, *findings]]})
        by_id = {column.id: column for column in columns}
        indexes = self.convert_indexes(item, draft, by_id)
        foreign_keys = self.convert_foreign_keys(item, draft)
        triggers = draft.triggers
        if triggers and self.cross:
            for trigger in triggers:
                self.cross_triggers_for(item, draft, trigger)
            triggers = ()
        elif triggers and item.schema != item.target_schema:
            item.add("warning", "Trigger bodies are copied as written; references to the source schema name need review.", "triggers")
        options = self.convert_options(item, draft.options)
        options.update(table_options)
        partitioning = draft.partitioning
        if partitioning is not None and self.cross:
            item.add("warning", f"Partitioning ({partitioning.strategy}) has no equivalent on the target and is not created.", "partitioning")
            partitioning = None
        comment = draft.comment if capabilities.table_comments else ""
        if draft.comment and not comment:
            item.add("info", "The table comment is dropped; the target does not store table comments.")
        origin = {key: value for key, value in draft.origin.items() if key == "primaryKeyOrder"}
        origin["checks"] = self.convert_checks(item, checks, enum_checks)
        converted = TableDraft(schema=item.target_schema, name=draft.name, columns=tuple(columns), comment=comment, options=options,
                               indexes=indexes, foreign_keys=foreign_keys, triggers=triggers, partitioning=partitioning, origin=origin)
        if target.dialect == "mysql":
            self.check_row_size(item, converted)
        return converted, mapping

    def convert_column(self, column: ColumnDraft, result: TypeResult) -> tuple[ColumnDraft, list[Finding]]:
        findings: list[Finding] = []
        source, target = self.source, self.target
        data_type = target.capabilities.data_type(result.type_id)
        params = dict(result.params)
        if data_type is not None:
            allowed = {parameter.id for parameter in data_type.parameters}
            params = {key: value for key, value in params.items() if key in allowed}
        attributes = self.convert_attributes(column, result, findings)
        computed = column.computed
        type_id = result.type_id
        if computed is not None:
            expression = computed.expression
            if self.cross:
                try:
                    translated = sqltext.translate_expression(sqltext.strip_parentheses(expression), source.dialect, target.dialect)
                    expression = translated.text
                except ValueError:
                    findings.append(Finding("error", "The expression could not be read; write it for the target."))
                findings.append(Finding("warning", "The computed expression was translated mechanically; review it."))
            computed = Computed(expression, computed.persisted)
            required = target.capabilities.computed is not None and target.capabilities.computed.type_required
            if target.capabilities.computed is None:
                findings.append(Finding("error", "The target does not support computed columns."))
            elif not required:
                type_id, params = None, {}
            elif type_id is None:
                findings.append(Finding("error", "The target needs a type for a generated column. Choose one."))
        default, default_findings = self.convert_default(column, type_id, params)
        findings.extend(default_findings)
        comment = column.comment if target.capabilities.column_comments else ""
        return ColumnDraft(id=column.id, name=column.name, type_id=type_id, params=params, primary_key=column.primary_key,
                           not_null=column.not_null, unique=column.unique, default=default, comment=comment, attributes=attributes,
                           computed=computed), findings

    def convert_attributes(self, column: ColumnDraft, result: TypeResult, findings: list[Finding]) -> dict[str, Any]:
        target = self.target
        source_attributes = dict(column.attributes)
        attributes: dict[str, Any] = {}
        if not self.cross:
            attributes = source_attributes
        elif target.dialect == "tsql":
            if source_attributes.get("autoIncrement"):
                attributes["identity"] = True
            if source_attributes.get("zerofill"):
                findings.append(Finding("info", "ZEROFILL only changes how values are displayed and is dropped."))
            if source_attributes.get("onUpdate"):
                findings.append(Finding("warning", "ON UPDATE CURRENT_TIMESTAMP has no column equivalent on SQL Server; "
                                                   "a trigger is needed to keep it."))
        else:
            if source_attributes.get("identity"):
                attributes["autoIncrement"] = True
                increment = source_attributes.get("identityIncrement")
                if isinstance(increment, int) and increment != 1:
                    findings.append(Finding("warning", f"IDENTITY increments by {increment}; MySQL AUTO_INCREMENT steps follow the "
                                                       "server's auto_increment_increment."))
        if self.cross and source_attributes.get("collation"):
            findings.append(Finding("warning", f"Collation {source_attributes['collation']} is not mapped; the target default applies."))
        if self.cross and source_attributes.get("charset"):
            findings.append(Finding("info", f"Character set {source_attributes['charset']} is not mapped; the target default applies."))
        attributes.update(result.attributes)
        data_type = target.capabilities.data_type(result.type_id)
        supported = set(data_type.attributes) if data_type else set()
        kept: dict[str, Any] = {}
        for attribute_id, value in attributes.items():
            descriptor = target.capabilities.column_attribute(attribute_id)
            if value is None or value is False or value == "":
                continue
            if descriptor is None or (data_type is not None and attribute_id not in supported):
                if attribute_id in ("identity", "autoIncrement"):
                    findings.append(Finding("error", f"The target type cannot be {descriptor.label if descriptor else attribute_id}. Choose an integer type."))
                elif not self.cross:
                    findings.append(Finding("warning", f"{attribute_id} is not available for this type on the target and is dropped."))
                continue
            if descriptor.kind == "choice" and descriptor.choices and value not in descriptor.choices:
                findings.append(Finding("warning", f"{descriptor.label} {value} does not exist on the target; the default applies."))
                continue
            kept[attribute_id] = value
        return kept

    def convert_default(self, column: ColumnDraft, type_id: str | None, params: dict[str, Any]) -> tuple[DefaultValue, list[Finding]]:
        default = column.default
        if default.kind != "expression" or not self.cross:
            return default, []
        text = sqltext.strip_parentheses(default.value)
        upper = re.sub(r"\s+", "", text.upper())
        now = {"CURRENT_TIMESTAMP", "CURRENT_TIMESTAMP()", "NOW()", "GETDATE()", "SYSDATETIME()", "LOCALTIMESTAMP", "LOCALTIME"}
        if upper in now or re.fullmatch(r"(CURRENT_TIMESTAMP|NOW)\(\d\)", upper):
            if self.target.dialect == "tsql":
                return DefaultValue("expression", "SYSDATETIME()"), []
            fsp = params.get("fsp")
            return DefaultValue("expression", f"CURRENT_TIMESTAMP({fsp})" if isinstance(fsp, int) and fsp else "CURRENT_TIMESTAMP"), []
        if upper in {"GETUTCDATE()", "SYSUTCDATETIME()", "UTC_TIMESTAMP()"}:
            return DefaultValue("expression", "SYSUTCDATETIME()" if self.target.dialect == "tsql" else "UTC_TIMESTAMP()"), []
        if upper in {"NEWID()", "UUID()", "NEWSEQUENTIALID()"}:
            notes = [Finding("info", "NEWSEQUENTIALID() becomes UUID(); values are no longer sequential.")] if upper == "NEWSEQUENTIALID()" else []
            # The MySQL designer writes expression defaults in parentheses itself.
            return DefaultValue("expression", "NEWID()" if self.target.dialect == "tsql" else "UUID()"), notes
        try:
            translated = sqltext.translate_expression(text, self.source.dialect, self.target.dialect).text
        except ValueError:
            return DefaultValue(), [Finding("error", f"The default {default.value} could not be read; set it for the target.")]
        return DefaultValue("expression", translated), [Finding("warning", f"The default {default.value} was translated mechanically; review it.")]

    def convert_options(self, item: Converted, options: dict[str, Any]) -> dict[str, Any]:
        if self.cross:
            dropped = sorted(key for key, value in options.items() if value is not None and value is not False and value != "")
            if dropped:
                item.add("info", "Table options without a target equivalent are dropped: " + ", ".join(dropped) + ".", "options")
            return {}
        kept: dict[str, Any] = {}
        for key, value in options.items():
            descriptor = self.target.capabilities.table_option(key)
            if value in (None, ""):
                continue
            if descriptor is None:
                item.add("warning", f"Table option {key} is not available on the target and is dropped.", f"options.{key}")
            elif descriptor.kind == "choice" and descriptor.choices and value not in descriptor.choices:
                item.add("warning", f"{descriptor.label} {value} does not exist on the target; the target default applies.", f"options.{key}")
            else:
                kept[key] = value
        return kept

    def convert_indexes(self, item: Converted, draft: TableDraft, columns: dict[str, ColumnDraft]) -> tuple[IndexDraft, ...]:
        support = self.target.capabilities.indexes
        if support is None:
            if draft.indexes:
                item.add("warning", "The target does not support indexes; they are not created.", "indexes")
            return ()
        types = {index_type.id: index_type for index_type in support.types}
        result: list[IndexDraft] = []
        for index in draft.indexes:
            path = f"indexes.{index.id}"
            type_id = index.type_id
            if type_id not in types:
                if index.type_id in ("FULLTEXT", "SPATIAL"):
                    item.add("warning", f"{index.type_id} index {index.name} has no equivalent on the target and is not created.", path)
                    continue
                if index.type_id == "CLUSTERED":
                    item.add("info", f"Index {index.name} was CLUSTERED; the target clusters by the primary key.", path)
                type_id = support.default_type
            index_type = types[type_id]
            parts = []
            for part in index.columns:
                length = part.length if index_type.prefix_length else None
                if part.length and length is None:
                    item.add("info", f"Index {index.name}: the prefix length of a column is dropped.", path)
                column = columns.get(part.column_id)
                if self.target.dialect == "mysql" and length is None and column is not None and column.type_id in _TEXT_TYPES and index_type.prefix_length:
                    length = 191
                    item.add("warning", f"Index {index.name}: MySQL needs a prefix length on {column.name}; 191 characters are indexed.", path)
                parts.append(IndexColumn(part.column_id, part.descending and index_type.descending, length))
            included = index.included if index_type.included_columns else ()
            if index.included and not included:
                item.add("info", f"Index {index.name}: included columns are not supported on the target and are dropped.", path)
            filter_text = index.filter if index_type.filter else ""
            if index.filter and not filter_text:
                item.add("warning" if index.unique else "info",
                         f"Index {index.name}: the filter ({index.filter}) is dropped" + (", so uniqueness now applies to every row." if index.unique else "."), path)
            elif filter_text and self.cross:
                filter_text = sqltext.translate_expression(filter_text, self.source.dialect, self.target.dialect).text
            unique = index.unique and index_type.unique
            result.append(IndexDraft(id=index.id, name=index.name, type_id=type_id, columns=tuple(parts), unique=unique,
                                     constraint=index.constraint and support.unique_constraints, included=included, filter=filter_text,
                                     comment=index.comment if support.comments else ""))
        return tuple(result)

    def convert_foreign_keys(self, item: Converted, draft: TableDraft) -> tuple[ForeignKeyDraft, ...]:
        support = self.target.capabilities.foreign_keys
        result: list[ForeignKeyDraft] = []
        for key in draft.foreign_keys:
            path = f"foreignKeys.{key.id}"
            referenced = (_fold(key.referenced_schema or draft.schema), _fold(key.referenced_table))
            target = self.table_names.get(referenced)
            if target is None:
                item.add("warning", f"Foreign key {key.name} references {key.referenced_schema or draft.schema}.{key.referenced_table}, which is "
                                    "not migrated; the key is not created.", path)
                continue
            if support is None:
                item.add("warning", f"The target does not support foreign keys; {key.name} is not created.", path)
                continue
            if referenced not in {(_fold(item.schema), _fold(item.name))}:
                dependency = object_key(key.referenced_schema or draft.schema, "table", key.referenced_table)
                if dependency not in item.depends_on:
                    item.depends_on.append(dependency)

            def action(value: str, choices: tuple[str, ...], label: str) -> str:
                if not value or value in choices:
                    return value
                replacement = "NO ACTION" if "NO ACTION" in choices else ""
                item.add("warning" if value != "RESTRICT" else "info",
                         f"Foreign key {key.name}: {label} {value} is not available on the target; {replacement or 'the default'} is used.", path)
                return replacement

            result.append(ForeignKeyDraft(id=key.id, name=key.name, referenced_schema=target[0], referenced_table=target[1], columns=key.columns,
                                          on_delete=action(key.on_delete, support.on_delete, "ON DELETE"),
                                          on_update=action(key.on_update, support.on_update, "ON UPDATE")))
        return tuple(result)

    def convert_checks(self, item: Converted, checks: list[dict[str, Any]], enum_checks: list[tuple[str, list[str]]]) -> list[dict[str, Any]]:
        """CHECK constraints in the target's syntax, kept in the draft's origin (table designer drafts carry no checks)."""
        target = self.target
        converted: list[dict[str, Any]] = []
        mysql_unenforced = target.dialect == "mysql" and target.context.product == "MySQL" and target.context.version < (8, 0, 16)
        for check in checks:
            expression = sqltext.strip_parentheses(str(check.get("expression") or ""))
            if self.cross:
                try:
                    expression = sqltext.translate_expression(expression, self.source.dialect, target.dialect).text
                except ValueError:
                    item.add("error", f"CHECK {check.get('name')}: the expression could not be read; write it for the target.", "checks")
                    continue
                item.add("warning", f"CHECK {check.get('name')} was translated mechanically; review it.", "checks")
            converted.append({"name": str(check.get("name") or ""), "expression": expression, "enabled": bool(check.get("enabled", True))})
        for column, values in enum_checks:
            literals = ", ".join(sqltext.string_literal(value, "tsql" if target.dialect == "tsql" else "mysql") for value in values)
            converted.append({"name": self.limited(f"CK_{item.name}_{column}"), "expression":
                              f"{sqltext.quote_identifier(column, target.dialect)} IN ({literals})", "enabled": True})  # type: ignore[arg-type]
        if converted and mysql_unenforced:
            item.add("warning", "This MySQL version parses CHECK constraints but does not enforce them (8.0.16 and later do).", "checks")
        return converted

    def check_row_size(self, item: Converted, draft: TableDraft) -> None:
        size = 0
        for column in draft.columns:
            length = column.params.get("length")
            if column.type_id in ("varchar", "char") and isinstance(length, int):
                size += length * _UTF8MB4
        if size > 65_535:
            item.add("warning", f"The character columns can take {size:,} bytes, over MySQL's 65,535-byte row limit; use TEXT for long columns.",
                     "columns")

    def cross_triggers_for(self, item: Converted, draft: TableDraft, trigger: Any) -> None:
        key = object_key(item.schema, "trigger", draft.name, trigger.name)
        entry = Converted(key, "trigger", item.schema, f"{draft.name}.{trigger.name}", item.target_schema, trigger.name, unsupported=True)
        entry.depends_on.append(item.key)
        try:
            without = replace(draft, triggers=())
            entry.source_sql = self.source.designer.script(self.trigger_statements(self.source, without, replace(without, triggers=(trigger,))))
        except Exception:  # noqa: BLE001 - informational
            entry.source_sql = trigger.body
        entry.add("error", f"Triggers are not converted between {self.source.context.product} and {self.target.context.product}. "
                           "Write the target trigger as manual SQL, or exclude it.")
        override = self.request.overrides.get(key)
        entry.excluded = bool(override and override.excluded)
        self.cross_triggers.append(entry)

    @staticmethod
    def trigger_statements(endpoint: Endpoint, without: TableDraft, with_triggers: TableDraft) -> list[str]:
        if not with_triggers.triggers:
            return []
        return endpoint.designer.alter_table(endpoint.context, endpoint.capabilities, diff_tables(without, with_triggers))

    def validate_tables(self, tables: list[Converted]) -> None:
        """Validate every target table, then its foreign keys toward tables that can be created, until that set is stable.

        A key toward a table that cannot be created (excluded, unsupported, failing) is left out with a warning instead of
        failing its own table; a key that fails validation makes its table uncreatable, which can leave out further keys.
        """
        target = self.target
        drafts = [item.draft for item in tables if item.draft is not None and not item.excluded]
        references = target.designer.model_references(target.capabilities, drafts)
        names: dict[tuple[str, str], str] = {}
        checked = [item for item in tables if item.draft is not None and item.overridden != "sql"]
        for item in checked:
            identity = (_fold(item.target_schema), _fold(item.draft.name))
            if not item.excluded:
                if identity in names:
                    item.add("error", f"Another table ({names[identity]}) also becomes {item.target_schema}.{item.draft.name}.", "name")
                names[identity] = f"{item.schema}.{item.name}"
            self.add_issues(item, replace(item.draft, foreign_keys=()), references, lambda path: not path.startswith("foreignKeys"))
        identity_of = lambda item: (_fold(item.target_schema), _fold(item.target_name))  # noqa: E731
        sql_tables = {identity_of(item) for item in tables if item.overridden == "sql" and not item.excluded}
        key_issues: dict[str, list[Message]] = {}
        while True:
            creatable = sql_tables | {identity_of(item) for item in checked if not item.excluded and not item.unsupported
                                      and not item.failed and not key_issues.get(item.key)}
            changed = False
            for item in checked:
                keys = tuple(key for key in item.draft.foreign_keys
                             if (_fold(key.referenced_schema or item.draft.schema), _fold(key.referenced_table)) in creatable)
                probe = Converted(item.key, item.kind, item.schema, item.name, item.target_schema, item.target_name)
                if keys:
                    self.add_issues(probe, replace(item.draft, foreign_keys=keys), references, lambda path: path.startswith("foreignKeys"))
                issues = [message for message in probe.messages if message.severity == "error"]
                if bool(issues) != bool(key_issues.get(item.key)):
                    changed = True
                key_issues[item.key] = issues
                item.planned_keys = keys
            if not changed:
                break
        self.creatable = creatable
        for item in checked:
            item.messages.extend(key_issues.get(item.key, []))
            planned = {key.id for key in item.planned_keys}
            for key in item.draft.foreign_keys:
                if key.id not in planned:
                    item.add("warning", f"Foreign key {key.name} is left out: {key.referenced_schema or item.draft.schema}.{key.referenced_table} "
                                        "is not created (excluded, or it still has problems).", f"foreignKeys.{key.id}")

    def add_issues(self, item: Converted, draft: TableDraft, references: Any, keep) -> None:
        target = self.target
        try:
            issues = target.designer.validate(target.context, draft, references)
        except Exception as error:  # noqa: BLE001 - a designer failure is this object's failure
            log.exception("Validating %s failed", item.key)
            item.add("error", f"The target definition could not be validated: {error}")
            return
        for issue in issues:
            if keep(issue.path):
                item.add("error", issue.message, issue.path)

    def table_statements(self, item: Converted) -> None:
        if item.draft is None or item.failed or item.unsupported or item.overridden == "sql":
            return
        target = self.target
        draft = replace(item.draft, foreign_keys=item.planned_keys)
        base = replace(draft, foreign_keys=(), triggers=())
        keyed = replace(draft, triggers=())
        try:
            item.statements["tables"] = target.designer.create_table(target.context, target.capabilities, base) + self.check_statements(draft)
            if draft.foreign_keys:
                item.statements["foreign-keys"] = target.designer.alter_table(target.context, target.capabilities, diff_tables(base, keyed))
            item.statements["triggers"] = self.trigger_statements(target, keyed, draft)
        except Exception as error:  # noqa: BLE001 - generation failures are reported per table
            log.exception("Generating SQL for %s failed", item.key)
            item.statements = {}
            item.add("error", f"The target SQL could not be generated: {error}")

    def check_statements(self, draft: TableDraft) -> list[str]:
        target = self.target
        quote = target.designer.quote_identifier
        table = self.qualified(draft.schema, draft.name)
        statements = []
        for check in draft.origin.get("checks") or []:
            name, expression, enabled = quote(str(check["name"])), str(check["expression"]), bool(check.get("enabled", True))
            if target.dialect == "tsql":
                statements.append(f"ALTER TABLE {table} ADD CONSTRAINT {name} CHECK ({expression});")
                if not enabled:
                    statements.append(f"ALTER TABLE {table} NOCHECK CONSTRAINT {name};")
            else:
                suffix = " NOT ENFORCED" if not enabled and target.context.product == "MySQL" else ""
                statements.append(f"ALTER TABLE {table} ADD CONSTRAINT {name} CHECK ({expression}){suffix};")
        return statements

    # -- views, routines, sequences ----------------------------------------------------------------------------------

    def convert_module(self, schema: str, module: dict[str, Any]) -> Converted:
        kind = module.get("kind") or "view"
        group = "view" if kind == "view" else "routine"
        item = Converted(object_key(schema, group, module["name"]), group, schema, module["name"], self.target_schema(schema), module["name"],
                         routine_kind=kind)
        definition = module.get("definition")
        item.source_sql = definition
        override = self.request.overrides.get(item.key)
        item.excluded = bool(override and override.excluded)
        if not definition:
            item.unsupported = True
            item.add("error", "The definition could not be read from the source. Write it as manual SQL, or exclude the object.")
            return item
        if self.cross:
            item.unsupported = True
            item.add("error", f"{kind.capitalize()}s are not converted between {self.source.context.product} and {self.target.context.product}; "
                              "their SQL is not equivalent. Write the target definition as manual SQL, or exclude it.")
            return item
        header = sqltext.rewrite_header(definition, self.target.dialect, item.target_schema, item.target_name)
        if header is None:
            item.add("warning", "The CREATE header was not recognised; the definition is used as written and may create the object elsewhere.")
            sql = definition
        else:
            sql = header.sql
            for note in header.notes:
                item.add("info", note)
        renames = {_fold(source): target for source, target in self.request.schema_map.items() if source != target}
        try:
            sql, count = sqltext.rewrite_schema_references(sql, self.target.dialect, renames)
        except ValueError:
            count = 0
            item.add("warning", "The definition could not be scanned for schema names; check references to renamed schemas.")
        if count:
            item.add("warning", f"{count} reference(s) to renamed schemas were rewritten; review the definition.")
        item.statements["views" if group == "view" else "routines"] = [sql]
        return item

    def convert_sequence(self, schema: str, sequence: dict[str, Any]) -> Converted:
        name = str(sequence["name"])
        item = Converted(object_key(schema, "sequence", name), "sequence", schema, name, self.target_schema(schema), name)
        override = self.request.overrides.get(item.key)
        item.excluded = bool(override and override.excluded)
        item.source_sql = (f"CREATE SEQUENCE {sqltext.quote_identifier(schema, 'tsql')}.{sqltext.quote_identifier(name, 'tsql')} AS "
                           f"{sequence.get('dataType')} START WITH {sequence.get('start')} INCREMENT BY {sequence.get('increment')};")
        if self.target.dialect != "tsql":
            item.unsupported = True
            item.add("error", "The target has no sequences. Defaults using NEXT VALUE FOR must be replaced (AUTO_INCREMENT); exclude it or "
                              "write manual SQL.")
            return item
        numeric = re.compile(r"-?\d+")
        values = {key: str(sequence.get(key) or "") for key in ("start", "increment", "minimum", "maximum")}
        if not all(numeric.fullmatch(value) for value in values.values()) or not re.fullmatch(r"[A-Za-z]+(\(\d+(,\d+)?\))?", str(sequence.get("dataType"))):
            item.unsupported = True
            item.add("error", "The sequence definition could not be read; write it as manual SQL.")
            return item
        item.statements["sequences"] = [
            f"CREATE SEQUENCE {self.qualified(item.target_schema, name)} AS {sequence['dataType']} START WITH {values['start']} "
            f"INCREMENT BY {values['increment']} MINVALUE {values['minimum']} MAXVALUE {values['maximum']} "
            f"{'CYCLE' if sequence.get('cycle') else 'NO CYCLE'};"]
        return item

    def apply_sql_override(self, item: Converted) -> None:
        override = self.request.overrides.get(item.key)
        if not override or override.sql is None or item.excluded:
            return
        phase = {"table": "tables", "view": "views", "routine": "routines", "sequence": "sequences", "trigger": "triggers"}[item.kind]
        item.statements = {phase: [override.sql]}
        item.overridden = "sql"
        item.messages = [message for message in item.messages if message.severity != "error"]
        item.add("warning", "Manual SQL: it runs exactly as written. Review it like any script before it is executed.")
        if item.kind == "table":
            item.add("info", "Foreign keys, checks and triggers of this table are generated only from its definition; with manual SQL they "
                             "are part of what you wrote.")

    # -- plan --------------------------------------------------------------------------------------------------------

    def result(self) -> dict[str, Any]:
        from app.models.responses import draft_to_json

        included = [item for item in self.objects if not item.excluded]
        blocked = [item.key for item in included if item.blocking]
        phases: dict[str, list[dict[str, Any]]] = {phase: [] for phase, _ in PHASES}
        target = self.target
        namespaces = sorted({item.target_schema for item in included}, key=_fold)
        for namespace in namespaces:
            if _fold(namespace) in self.request.existing_target_schemas:
                continue
            try:
                phases["schemas"].append({"key": object_key(namespace, "schema"), "label": namespace, "kind": "schema", "schema": namespace,
                                          "name": namespace, "statements": [target.designer.create_model_schema(target.context, namespace)]})
            except UnsupportedCapabilityError as error:
                phases["schemas"].append({"key": object_key(namespace, "schema"), "label": namespace, "kind": "schema", "schema": namespace,
                                          "name": namespace, "statements": [], "note": str(error)})
        ordered = self.ordered(included)
        for item in ordered:
            if item.blocking:
                continue
            for phase, statements in item.statements.items():
                if statements:
                    entry = {"key": item.key, "label": f"{item.target_schema}.{item.target_name}", "statements": statements,
                             "manual": item.overridden == "sql", "kind": item.kind, "routineKind": item.routine_kind, "schema": item.target_schema,
                             "name": item.target_name, "dependsOn": sorted(item.depends_on)}
                    if phase == "foreign-keys" and item.draft is not None:
                        entry["constraints"] = [key.name for key in item.planned_keys]
                    phases[phase].append(entry)
        plan_phases = [{"id": phase, "label": label, "items": phases[phase]} for phase, label in PHASES if phases[phase]]
        fingerprint = plan_fingerprint(plan_phases)
        script_parts = []
        for phase in plan_phases:
            statements = [statement for entry in phase["items"] for statement in entry["statements"]]
            if statements:
                script_parts.append(f"-- {phase['label']}\n" + target.designer.script(statements))
        counts: dict[str, int] = {}
        for item in self.objects:
            status = "excluded" if item.excluded else item.status
            counts[status] = counts.get(status, 0) + 1
        return {
            "target": {"product": target.context.product, "version": target.context.version_text, "dialect": target.dialect, "live": target.live},
            "objects": [item.to_json(draft_to_json) for item in self.objects],
            "plan": {"phases": plan_phases, "script": "\n\n".join(script_parts), "fingerprint": fingerprint, "blocked": blocked,
                     "complete": not blocked},
            "summary": counts,
        }

    def ordered(self, items: list[Converted]) -> list[Converted]:
        """Tables in foreign-key order (cycles last, stably), views by the views they mention, functions before procedures."""
        tables = {item.key: item for item in items if item.kind == "table"}
        dependencies = {key: {dependency for dependency in item.depends_on if dependency in tables} for key, item in tables.items()}
        table_order = [tables[key] for key in _creation_order(dependencies)]
        views = [item for item in items if item.kind == "view"]
        view_names = {_fold(item.name): item.key for item in views}
        view_deps: dict[str, set[str]] = {}
        for item in views:
            mentioned: set[str] = set()
            try:
                for token in sqltext.tokenize(item.source_sql or "", self.source.dialect):
                    if token.kind in ("identifier", "word") and _fold(token.value) in view_names and view_names[_fold(token.value)] != item.key:
                        mentioned.add(view_names[_fold(token.value)])
            except ValueError:
                pass
            view_deps[item.key] = mentioned
            item.depends_on.extend(sorted(mentioned - set(item.depends_on)))
        by_key = {item.key: item for item in views}
        view_order = [by_key[key] for key in _creation_order(view_deps)]
        routines = sorted((item for item in items if item.kind == "routine"), key=lambda item: (item.routine_kind != "function", item.key))
        rest = [item for item in items if item.kind in ("sequence", "trigger")]
        return sorted(rest, key=lambda item: item.key) + table_order + view_order + routines
