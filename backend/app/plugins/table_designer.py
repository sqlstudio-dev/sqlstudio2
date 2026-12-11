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

"""Table designer contract: what a connector declares so the shared table editor can create and alter tables.

A connector that can design tables returns a :class:`TableDesigner` from ``ConnectorPlugin.table_designer()``. The designer
discovers the server (:meth:`TableDesigner.discover`), declares what it supports (:meth:`TableDesigner.capabilities`), reads
existing tables into drafts (:meth:`TableDesigner.read_table`), validates drafts and writes CREATE and ALTER statements. The
shared editor only renders what the designer declares and never builds SQL itself. See doc/table-designer-plugins.md.
"""

import re
from abc import ABC, abstractmethod
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from app.plugins.base import UnsupportedCapabilityError

ParameterKind = Literal["integer", "string", "enum-list", "choice"]
AttributeKind = Literal["flag", "integer", "choice", "text", "column"]
DefaultKind = Literal["none", "null", "literal", "expression"]
ParamValue = int | str | list[str]
AttributeValue = bool | int | str
Origin = dict[str, Any]

DEFAULT_KINDS: tuple[DefaultKind, ...] = ("none", "null", "literal", "expression")
SECTIONS = ("columns", "indexes", "foreignKeys", "triggers", "partitioning", "options")


# --- descriptors ------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class TypeParameter:
    """One positional parameter of a data type, such as VARCHAR's length or DECIMAL's precision and scale."""

    id: str
    label: str
    kind: ParameterKind
    required: bool = False
    min: int | None = None
    max: int | None = None
    #: Proposed when the type is chosen; never applied silently to a draft.
    default: ParamValue | None = None
    #: ``choice``: the allowed values. ``integer``: keywords accepted instead of a number, such as ``MAX``.
    choices: tuple[str, ...] = ()
    #: ``enum-list``: most members, and longest member in characters. ``string``: longest value.
    max_items: int | None = None
    max_length: int | None = None

    def to_json(self) -> dict[str, Any]:
        return {"id": self.id, "label": self.label, "kind": self.kind, "required": self.required, "min": self.min, "max": self.max,
                "defaultValue": self.default, "choices": list(self.choices), "maxItems": self.max_items, "maxLength": self.max_length}


@dataclass(frozen=True)
class DataType:
    """A data type the server accepts. ``attributes`` lists the column attribute ids that apply to it."""

    id: str
    sql_name: str
    category: str
    parameters: tuple[TypeParameter, ...] = ()
    attributes: tuple[str, ...] = ()
    aliases: tuple[str, ...] = ()
    deprecated: bool = False
    description: str = ""
    #: How literal defaults of this type are validated and written; private to the designer that declared it.
    literal: str = "string"
    #: Shown in the picker when it differs from ``sql_name`` (alias types, long names).
    display_name: str | None = None
    #: Informational: the first server version with the type, e.g. ``"SQL Server 2025 (17.x)"``. Unavailable types are not declared.
    min_version: str | None = None
    #: Restrictions that still apply where the type is declared, e.g. ``"Not in memory-optimized tables."``.
    availability: str | None = None

    def to_json(self) -> dict[str, Any]:
        return {"id": self.id, "sqlName": self.sql_name, "displayName": self.display_name or self.sql_name, "category": self.category,
                "parameters": [p.to_json() for p in self.parameters], "supportedAttributes": list(self.attributes),
                "aliases": list(self.aliases), "deprecated": self.deprecated, "description": self.description,
                "minVersion": self.min_version, "availability": self.availability}


@dataclass(frozen=True)
class Attribute:
    """A column attribute (UNSIGNED, IDENTITY, a collation) or a table option (engine, filegroup).

    ``short`` marks a flag shown as its own grid column with that heading; other attributes are edited in the details.
    ``column`` attributes hold the id of one of the draft's columns (a temporal period column).
    """

    id: str
    label: str
    kind: AttributeKind
    short: str | None = None
    description: str = ""
    default: AttributeValue | None = None
    choices: tuple[str, ...] = ()
    min: int | None = None
    max: int | None = None
    #: ``text``: the whole value must match this regular expression (values are written into DDL unquoted).
    pattern: str | None = None
    #: Only meaningful while this other (flag) attribute is set, e.g. an identity seed needs IDENTITY.
    requires: str | None = None
    deprecated: bool = False
    #: ``choice``: the choices depend on the value of this other attribute or option (collations of a character set) …
    filter_by: str | None = None
    #: … as listed here, by that value. Values outside ``choices`` are never offered.
    choice_groups: Mapping[str, tuple[str, ...]] = field(default_factory=dict)

    def to_json(self) -> dict[str, Any]:
        return {"id": self.id, "label": self.label, "kind": self.kind, "short": self.short, "description": self.description,
                "defaultValue": self.default, "choices": list(self.choices), "min": self.min, "max": self.max, "pattern": self.pattern,
                "requires": self.requires, "deprecated": self.deprecated, "filterBy": self.filter_by,
                "choiceGroups": {key: list(values) for key, values in self.choice_groups.items()}}


@dataclass(frozen=True)
class ComputedColumns:
    """Generated (MySQL) or computed (SQL Server) columns: a value derived from an expression."""

    label: str
    short: str
    persisted_label: str
    #: Whether a computed column still declares a data type (MySQL) or takes it from the expression (SQL Server).
    type_required: bool
    description: str = ""

    def to_json(self) -> dict[str, Any]:
        return {"label": self.label, "short": self.short, "persistedLabel": self.persisted_label, "typeRequired": self.type_required,
                "description": self.description}


@dataclass(frozen=True)
class IndexType:
    """One kind of index (BTREE, FULLTEXT, CLUSTERED …) and what its definition may contain."""

    id: str
    label: str
    unique: bool = True
    descending: bool = True
    prefix_length: bool = False
    included_columns: bool = False
    filter: bool = False
    description: str = ""

    def to_json(self) -> dict[str, Any]:
        return {"id": self.id, "label": self.label, "unique": self.unique, "descending": self.descending, "prefixLength": self.prefix_length,
                "includedColumns": self.included_columns, "filter": self.filter, "description": self.description}


@dataclass(frozen=True)
class IndexSupport:
    types: tuple[IndexType, ...]
    default_type: str
    comments: bool = False
    #: Whether a UNIQUE constraint is an object of its own, distinct from a unique index (SQL Server), or the same (MySQL).
    unique_constraints: bool = False
    max_columns: int = 16

    def type(self, type_id: str | None) -> IndexType | None:
        return next((item for item in self.types if item.id == type_id), None)

    def to_json(self) -> dict[str, Any]:
        return {"types": [t.to_json() for t in self.types], "defaultType": self.default_type, "comments": self.comments,
                "uniqueConstraints": self.unique_constraints, "maxColumns": self.max_columns}


@dataclass(frozen=True)
class ForeignKeySupport:
    on_delete: tuple[str, ...]
    on_update: tuple[str, ...]
    default_action: str
    #: Whether the referenced table may be in another schema of the same database.
    cross_schema: bool = True

    def to_json(self) -> dict[str, Any]:
        return {"onDelete": list(self.on_delete), "onUpdate": list(self.on_update), "defaultAction": self.default_action,
                "crossSchema": self.cross_schema}


@dataclass(frozen=True)
class TriggerSupport:
    timings: tuple[str, ...]
    events: tuple[str, ...]
    multiple_events: bool
    #: Prefilled body for a new trigger; the dialect's statement body.
    body_template: str
    description: str = ""

    def to_json(self) -> dict[str, Any]:
        return {"timings": list(self.timings), "events": list(self.events), "multipleEvents": self.multiple_events,
                "bodyTemplate": self.body_template, "description": self.description}


@dataclass(frozen=True)
class PartitionStrategy:
    """A partitioning method. ``input`` says what it partitions by; ``definitions`` what each partition declares."""

    id: str
    label: str
    input: Literal["expression", "columns", "column"]
    definitions: Literal["range", "list", "count", "boundaries"]
    description: str = ""
    #: Strategy settings, edited like table options (partition function name, RANGE LEFT/RIGHT …).
    settings: tuple[Attribute, ...] = ()
    #: Placeholder shown for a partition's values, e.g. ``10`` or ``MAXVALUE``.
    values_hint: str = ""

    def to_json(self) -> dict[str, Any]:
        return {"id": self.id, "label": self.label, "input": self.input, "definitions": self.definitions, "description": self.description,
                "settings": [s.to_json() for s in self.settings], "valuesHint": self.values_hint}


@dataclass(frozen=True)
class PartitioningSupport:
    strategies: tuple[PartitionStrategy, ...]
    #: Whether an existing table can be partitioned or repartitioned in place.
    alter: bool
    max_partitions: int = 8192

    def strategy(self, strategy_id: str | None) -> PartitionStrategy | None:
        return next((item for item in self.strategies if item.id == strategy_id), None)

    def to_json(self) -> dict[str, Any]:
        return {"strategies": [s.to_json() for s in self.strategies], "alter": self.alter, "maxPartitions": self.max_partitions}


@dataclass(frozen=True)
class DesignerContext:
    """What :meth:`TableDesigner.discover` learned about one connection's server. Cached per session."""

    product: str
    version: tuple[int, ...]
    version_text: str
    edition: str | None = None
    #: Designer-specific discoveries: engines, collations, filegroups, alias types, SQL mode.
    details: dict[str, Any] = field(default_factory=dict)
    #: Discoveries that failed (often for lack of privileges); capabilities fall back to typed values with validation.
    warnings: tuple[str, ...] = ()


@dataclass(frozen=True)
class Capabilities:
    """Everything the editor may offer for one server: types, attributes, options, sections and the rules to expect."""

    dialect: str
    server_version: str
    data_types: tuple[DataType, ...]
    default_type: str
    default_parameters: dict[str, ParamValue] = field(default_factory=dict)
    column_attributes: tuple[Attribute, ...] = ()
    table_options: tuple[Attribute, ...] = ()
    computed: ComputedColumns | None = None
    expression_defaults: bool = True
    column_comments: bool = True
    table_comments: bool = True
    max_identifier_length: int = 64
    max_column_comment: int = 1024
    max_table_comment: int = 2048
    max_columns: int = 1024
    case_insensitive_names: bool = True
    warnings: tuple[str, ...] = ()
    indexes: IndexSupport | None = None
    foreign_keys: ForeignKeySupport | None = None
    triggers: TriggerSupport | None = None
    partitioning: PartitioningSupport | None = None
    #: Whether existing tables can be altered (the designer then opens them with Alter Table…).
    alter: bool = False
    #: Whether existing columns can change position.
    column_reorder: bool = True

    def data_type(self, type_id: str | None) -> DataType | None:
        return next((item for item in self.data_types if item.id == type_id), None) if type_id else None

    def column_attribute(self, attribute_id: str) -> Attribute | None:
        return next((item for item in self.column_attributes if item.id == attribute_id), None)

    def table_option(self, option_id: str) -> Attribute | None:
        return next((item for item in self.table_options if item.id == option_id), None)

    @property
    def sections(self) -> tuple[str, ...]:
        present = {"columns": True, "indexes": self.indexes is not None, "foreignKeys": self.foreign_keys is not None,
                   "triggers": self.triggers is not None, "partitioning": self.partitioning is not None, "options": bool(self.table_options)}
        return tuple(section for section in SECTIONS if present[section])

    def to_json(self) -> dict[str, Any]:
        return {"dialect": self.dialect, "serverVersion": self.server_version, "dataTypes": [t.to_json() for t in self.data_types],
                "defaultType": self.default_type, "columnAttributes": [a.to_json() for a in self.column_attributes],
                "tableOptions": [o.to_json() for o in self.table_options], "computed": self.computed.to_json() if self.computed else None,
                "expressionDefaults": self.expression_defaults, "columnComments": self.column_comments, "tableComments": self.table_comments,
                "maxIdentifierLength": self.max_identifier_length, "maxColumnComment": self.max_column_comment,
                "maxTableComment": self.max_table_comment, "maxColumns": self.max_columns,
                "caseInsensitiveNames": self.case_insensitive_names, "warnings": list(self.warnings), "sections": list(self.sections),
                "indexes": self.indexes.to_json() if self.indexes else None,
                "foreignKeys": self.foreign_keys.to_json() if self.foreign_keys else None,
                "triggers": self.triggers.to_json() if self.triggers else None,
                "partitioning": self.partitioning.to_json() if self.partitioning else None,
                "alter": self.alter, "columnReorder": self.column_reorder}


# --- the draft --------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class DefaultValue:
    """No default, SQL NULL, a literal the designer escapes, or an SQL expression written as given."""

    kind: DefaultKind = "none"
    value: str = ""


@dataclass(frozen=True)
class Computed:
    expression: str
    persisted: bool = False


@dataclass(frozen=True)
class ColumnDraft:
    id: str
    name: str
    type_id: str | None
    params: dict[str, ParamValue] = field(default_factory=dict)
    primary_key: bool = False
    not_null: bool = False
    #: Shorthand for a one-column unique index; the editor writes unique indexes instead and this stays for older drafts.
    unique: bool = False
    default: DefaultValue = DefaultValue()
    comment: str = ""
    attributes: dict[str, AttributeValue] = field(default_factory=dict)
    computed: Computed | None = None
    #: Facts the designer read from the server that the editor carries back unchanged (default constraint names …).
    origin: Origin = field(default_factory=dict)


@dataclass(frozen=True)
class IndexColumn:
    column_id: str
    descending: bool = False
    length: int | None = None


@dataclass(frozen=True)
class IndexDraft:
    id: str
    name: str
    type_id: str
    columns: tuple[IndexColumn, ...]
    unique: bool = False
    #: A UNIQUE constraint rather than a unique index, where the dialect distinguishes them.
    constraint: bool = False
    included: tuple[str, ...] = ()
    filter: str = ""
    comment: str = ""
    origin: Origin = field(default_factory=dict)


@dataclass(frozen=True)
class ForeignKeyColumn:
    column_id: str
    referenced_column: str


@dataclass(frozen=True)
class ForeignKeyDraft:
    id: str
    name: str
    referenced_schema: str
    referenced_table: str
    columns: tuple[ForeignKeyColumn, ...]
    on_delete: str = ""
    on_update: str = ""
    origin: Origin = field(default_factory=dict)


@dataclass(frozen=True)
class TriggerDraft:
    id: str
    name: str
    timing: str
    events: tuple[str, ...]
    body: str
    origin: Origin = field(default_factory=dict)


@dataclass(frozen=True)
class PartitionDefinition:
    id: str
    name: str
    #: ``range``: the upper bound (``10``, ``MAXVALUE``); ``list``: comma-separated values; ``boundaries``: one boundary value.
    values: str = ""


@dataclass(frozen=True)
class PartitioningDraft:
    strategy: str
    expression: str = ""
    columns: tuple[str, ...] = ()
    count: int | None = None
    partitions: tuple[PartitionDefinition, ...] = ()
    settings: dict[str, AttributeValue] = field(default_factory=dict)


@dataclass(frozen=True)
class TableDraft:
    schema: str
    name: str
    columns: tuple[ColumnDraft, ...]
    comment: str = ""
    options: dict[str, AttributeValue] = field(default_factory=dict)
    indexes: tuple[IndexDraft, ...] = ()
    foreign_keys: tuple[ForeignKeyDraft, ...] = ()
    triggers: tuple[TriggerDraft, ...] = ()
    partitioning: PartitioningDraft | None = None
    origin: Origin = field(default_factory=dict)

    def column(self, column_id: str) -> ColumnDraft | None:
        return next((column for column in self.columns if column.id == column_id), None)

    def primary_key_columns(self) -> tuple[ColumnDraft, ...]:
        """Use catalog key order while the original set of key columns still applies."""
        columns = {column.id: column for column in self.columns if column.primary_key}
        order = self.origin.get("primaryKeyOrder")
        if (isinstance(order, list) and len(order) == len(columns)
                and all(isinstance(item, str) for item in order) and set(order) == columns.keys()):
            return tuple(columns[item] for item in order)
        return tuple(columns.values())


@dataclass(frozen=True)
class Issue:
    """A problem in the draft. ``path`` names the field: ``name``, ``options.engine``, ``columns.<id>.params.length`` …"""

    path: str
    message: str

    def to_json(self) -> dict[str, str]:
        return {"path": self.path, "message": self.message}


@dataclass(frozen=True)
class ChangeWarning:
    """A consequence the user must accept before applying: ``danger`` loses data, ``caution`` may fail or take long."""

    severity: Literal["danger", "caution"]
    message: str

    def to_json(self) -> dict[str, str]:
        return {"severity": self.severity, "message": self.message}


@dataclass(frozen=True)
class Plan:
    issues: list[Issue]
    #: Statements to run in order; empty while the draft has issues.
    statements: list[str]
    warnings: list[ChangeWarning] = field(default_factory=list)
    #: The statements as one script the editor can show, edit, and split back with the dialect's own rules.
    script: str = ""


#: Columns of tables a draft's foreign keys reference, by (schema, table): ``[{"name", "type"}]``. Read by the service.
References = Mapping[tuple[str, str], Sequence[Mapping[str, Any]]]


# --- helpers shared by designers --------------------------------------------------------------------------------


@dataclass(frozen=True)
class ExpressionSyntax:
    """How to scan an expression: quote pairs, whether backslash escapes inside strings, and comment markers."""

    quotes: tuple[tuple[str, str], ...]
    backslash_quotes: tuple[str, ...] = ()
    line_comments: tuple[str, ...] = ("--",)


def expression_problem(expression: str, syntax: ExpressionSyntax) -> str | None:
    """Why ``expression`` cannot be embedded as ``(expression)`` in DDL, or ``None``.

    Expressions are user SQL by design, but they must stay one expression: no ``;``, no comments that would swallow the
    closing parenthesis, balanced parentheses and terminated quotes.
    """
    depth, index, text = 0, 0, expression
    closers = dict(syntax.quotes)
    while index < len(text):
        char = text[index]
        if char in closers:
            close, index = closers[char], index + 1
            while True:
                if index >= len(text):
                    return "The expression has an unterminated quote."
                if text[index] == "\\" and char in syntax.backslash_quotes:
                    index += 2
                    continue
                if text[index] == close:
                    if text[index + 1:index + 2] == close:  # doubled quote
                        index += 2
                        continue
                    break
                index += 1
        elif text.startswith("/*", index) or any(text.startswith(marker, index) for marker in syntax.line_comments):
            return "Comments are not allowed in expressions."
        elif char == ";":
            return "An expression cannot contain ';'."
        elif char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth < 0:
                return "The expression has unbalanced parentheses."
        index += 1
    return "The expression has unbalanced parentheses." if depth else None


def parameter_problem(parameter: TypeParameter, value: ParamValue) -> str | None:
    label = parameter.label
    if parameter.kind == "integer":
        if isinstance(value, str):
            return None if value.upper() in parameter.choices else f"{label} must be a whole number" + (
                f" or {' / '.join(parameter.choices)}." if parameter.choices else ".")
        if isinstance(value, bool) or not isinstance(value, int):
            return f"{label} must be a whole number."
        if (parameter.min is not None and value < parameter.min) or (parameter.max is not None and value > parameter.max):
            return f"{label} must be between {parameter.min} and {parameter.max}."
        return None
    if parameter.kind == "enum-list":
        if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
            return f"{label} must be a list of values."
        if not value:
            return f"Enter at least one value for {label.lower()}."
        if parameter.max_items is not None and len(value) > parameter.max_items:
            return f"{label} can have at most {parameter.max_items} values."
        seen: set[str] = set()
        for item in value:
            if parameter.max_length is not None and len(item) > parameter.max_length:
                return f"Value '{item[:20]}…' is longer than {parameter.max_length} characters."
            if item.casefold() in seen:
                return f"Value '{item}' is listed twice."
            seen.add(item.casefold())
        return None
    if not isinstance(value, str):
        return f"{label} must be text."
    if parameter.kind == "choice" and value not in parameter.choices:
        return f"{label} must be one of {', '.join(parameter.choices)}."
    if parameter.max_length is not None and len(value) > parameter.max_length:
        return f"{label} is longer than {parameter.max_length} characters."
    return None


def attribute_problem(attribute: Attribute, value: AttributeValue, column_ids: Iterable[str] = (),
                      siblings: Mapping[str, AttributeValue] | None = None) -> str | None:
    """Why ``value`` is not valid for ``attribute``. ``siblings`` are the other values of the same owner (for ``filter_by``)."""
    label = attribute.label
    if attribute.kind == "flag":
        return None if isinstance(value, bool) else f"{label} must be on or off."
    if attribute.kind == "integer":
        if isinstance(value, bool) or not isinstance(value, int):
            return f"{label} must be a whole number."
        if (attribute.min is not None and value < attribute.min) or (attribute.max is not None and value > attribute.max):
            return f"{label} must be between {attribute.min} and {attribute.max}."
        return None
    if not isinstance(value, str):
        return f"{label} must be text."
    if attribute.kind == "column":
        return None if value in set(column_ids) else f"Choose a column for {label.lower()}."
    if attribute.kind == "choice":
        if value not in attribute.choices:
            return f"{value} is not an available {label.lower()}."
        owner = (siblings or {}).get(attribute.filter_by) if attribute.filter_by else None
        if isinstance(owner, str) and owner and owner in attribute.choice_groups and value not in attribute.choice_groups[owner]:
            return f"{value} cannot be used with {owner}."
        return None
    if len(value) > 256 or (attribute.pattern and not re.fullmatch(attribute.pattern, value)):
        return f"{value!r} is not a valid {label.lower()}."
    return None


def type_sql(data_type: DataType, params: dict[str, ParamValue], string_literal) -> str:
    """``NAME(p1,p2)`` from typed parameters, in declaration order; enum-list members become string literals."""
    values = []
    for parameter in data_type.parameters:
        value = params.get(parameter.id)
        if value is None or value == "" or value == []:
            continue
        if parameter.kind == "enum-list":
            values.append(",".join(string_literal(item) for item in value))  # type: ignore[union-attr]
        elif parameter.kind == "string":
            values.append(string_literal(str(value)))
        else:
            values.append(str(value).upper() if isinstance(value, str) else str(value))
    return data_type.sql_name + (f"({','.join(values)})" if values else "")


def is_set(value: AttributeValue | None) -> bool:
    return value is not None and value is not False and value != ""


def split_arguments(text: str) -> list[str]:
    """Splits ``a, 'b,c', 'it''s'`` at top-level commas (used when reading declared types back)."""
    parts: list[str] = []
    current, quote, index = "", None, 0
    while index < len(text):
        char = text[index]
        if quote:
            current += char
            if char == quote:
                if text[index + 1:index + 2] == quote:
                    current += quote
                    index += 1
                else:
                    quote = None
        elif char in "'\"":
            quote, current = char, current + char
        elif char == ",":
            parts.append(current.strip())
            current = ""
        else:
            current += char
        index += 1
    if current.strip() or parts:
        parts.append(current.strip())
    return parts


def unquote_literal(text: str) -> str | None:
    """The value of a quoted SQL literal (``'it''s'`` → ``it's``), or ``None`` when ``text`` is not one."""
    match = re.fullmatch(r"N?(['\"])(.*)\1", text.strip(), re.S)
    return match.group(2).replace(match.group(1) * 2, match.group(1)) if match else None


class TableDesigner(ABC):
    """A connector's table design support. Subclasses declare their server's catalog and write its DDL."""

    expression_syntax = ExpressionSyntax(quotes=(("'", "'"), ('"', '"')))

    # -- discovery and catalog ------------------------------------------------------------------------------------

    @abstractmethod
    def discover(self, connection: Any) -> DesignerContext:
        """Read the server version and optional catalogs on the session's connection. Raise driver errors as they are."""

    def offline_context(self, version_id: str) -> DesignerContext:
        """A context for an offline model targeting ``version_id`` (one of the plugin's ``modeling_versions``), without a server.

        Catalogs only a server can list (collations, engines …) are absent, so capabilities fall back to typed values with
        validation; ``warnings`` says so. Live discovery stays authoritative whenever a connection is used.
        """
        raise UnsupportedCapabilityError("This engine cannot be modeled offline.")

    @abstractmethod
    def capabilities(self, context: DesignerContext) -> Capabilities:
        """The types, attributes, options and sections this server supports. Must not touch the database."""

    @abstractmethod
    def quote_identifier(self, name: str) -> str:
        """The identifier quoted for this dialect; safe for any name the validation accepts."""

    # -- SQL ------------------------------------------------------------------------------------------------------

    def create_model_schema(self, context: DesignerContext, name: str) -> str:
        """Create a schema in a forward engineering script."""
        raise UnsupportedCapabilityError("Generating model schemas is not supported for this engine.")

    def model_foreign_key_problem(self, draft: TableDraft, key: ForeignKeyDraft, target: TableDraft,
                                  capabilities: Capabilities) -> str | None:
        """Check model facts the live designer's column metadata cannot establish."""
        fold = lambda name: self._fold(capabilities, name)
        names = {fold(column.name): column.id for column in target.columns}
        referenced = [names.get(fold(pair.referenced_column)) for pair in key.columns]
        if not referenced or None in referenced:
            return None  # The shared foreign-key validation reports the missing columns.
        candidates = [tuple(column.id for column in target.primary_key_columns())]
        candidates.extend((column.id,) for column in target.columns if column.unique)
        candidates.extend(tuple(part.column_id for part in index.columns) for index in target.indexes
                          if index.unique and not index.filter and all(part.length is None for part in index.columns))
        if tuple(referenced) not in candidates:
            return "The referenced columns must match a primary key or an unfiltered unique key in column order."
        local = [draft.column(pair.column_id) for pair in key.columns]
        if "SET NULL" in (key.on_delete, key.on_update) and any(
                column and (column.not_null or column.primary_key) for column in local):
            return "SET NULL requires nullable foreign key columns."
        return None

    @abstractmethod
    def create_table(self, context: DesignerContext, capabilities: Capabilities, draft: TableDraft) -> list[str]:
        """The statements that create ``draft``. Only called for drafts without issues."""

    def alter_table(self, context: DesignerContext, capabilities: Capabilities, changes: "TableChanges") -> list[str]:
        """The statements that turn ``changes.original`` into ``changes.modified``. Only called without issues."""
        raise UnsupportedCapabilityError("Altering existing tables is not supported for this engine.")

    def read_table(self, connection: Any, context: DesignerContext, schema: str, table: str) -> TableDraft:
        """The existing table as a draft, with stable ids. Its ``origin`` fields carry what ALTER needs later."""
        raise UnsupportedCapabilityError("Reading table definitions is not supported for this engine.")

    def table_ddl(self, connection: Any, context: DesignerContext, schema: str, table: str) -> str:
        """The CREATE statement of an existing table as a script; by default generated from :meth:`read_table`."""
        draft = self.read_table(connection, context, schema, table)
        return self.script(self.create_table(context, self.capabilities(context), draft))

    def rename_table(self, context: DesignerContext, schema: str, table: str, new_name: str) -> list[str]:
        raise UnsupportedCapabilityError("Renaming tables is not supported for this engine.")

    def script(self, statements: Sequence[str]) -> str:
        """``statements`` as one script that the editor's splitter for this dialect turns back into the same statements."""
        return "\n\n".join(statements)

    # -- validation hooks -----------------------------------------------------------------------------------------

    def literal_problem(self, context: DesignerContext, data_type: DataType, column: ColumnDraft) -> str | None:
        """Why ``column.default.value`` is not a valid literal default for ``data_type``, or ``None``."""
        return None

    def identifier_problem(self, name: str, capabilities: Capabilities, what: str) -> str | None:
        if not name.strip():
            return f"Enter a {what} name."
        if len(name) > capabilities.max_identifier_length:
            return f"The {what} name is longer than {capabilities.max_identifier_length} characters."
        if "\0" in name:
            return f"The {what} name cannot contain NUL characters."
        return None

    def reference_problem(self, column: ColumnDraft, data_type: DataType | None, referenced_type: str) -> str | None:
        """Why a foreign key column cannot reference a column of ``referenced_type`` (as the metadata API writes it)."""
        return None

    def validate_table(self, context: DesignerContext, capabilities: Capabilities, draft: TableDraft) -> Iterable[Issue]:
        """Dialect rules over the whole draft: combinations, limits per type, one AUTO_INCREMENT per table …"""
        return ()

    def validate_changes(self, context: DesignerContext, capabilities: Capabilities, changes: "TableChanges") -> Iterable[Issue]:
        """Dialect rules for altering: changes the engine cannot make in place."""
        return ()

    def change_warnings(self, context: DesignerContext, capabilities: Capabilities, changes: "TableChanges") -> Iterable[ChangeWarning]:
        """Dialect-specific consequences, in addition to the generic ones of :func:`generic_warnings`."""
        return ()

    # -- validation -----------------------------------------------------------------------------------------------

    def validate(self, context: DesignerContext, draft: TableDraft, references: References | None = None) -> list[Issue]:
        capabilities = self.capabilities(context)
        issues: list[Issue] = []
        add = lambda path, message: issues.append(Issue(path, message))  # noqa: E731
        column_ids = [column.id for column in draft.columns]

        for path, value, what in (("schema", draft.schema, "schema"), ("name", draft.name, "table")):
            if problem := self.identifier_problem(value, capabilities, what):
                add(path, problem)
        if draft.comment:
            if not capabilities.table_comments:
                add("comment", "This server does not support table comments.")
            elif len(draft.comment) > capabilities.max_table_comment:
                add("comment", f"The comment is longer than {capabilities.max_table_comment} characters.")
        for option_id, value in draft.options.items():
            option = capabilities.table_option(option_id)
            if option is None:
                add(f"options.{option_id}", f"{option_id} is not a table option of this server.")
            elif problem := attribute_problem(option, value, column_ids, draft.options):
                add(f"options.{option_id}", problem)
            elif is_set(value) and option.requires and not is_set(draft.options.get(option.requires)):
                required = capabilities.table_option(option.requires)
                add(f"options.{option_id}", f"{option.label} requires {required.label if required else option.requires}.")

        if not draft.columns:
            add("columns", "Add at least one column.")
        elif len(draft.columns) > capabilities.max_columns:
            add("columns", f"A table can have at most {capabilities.max_columns} columns.")
        names: set[str] = set()
        for column in draft.columns:
            issues.extend(self._validate_column(context, capabilities, column, names))
        issues.extend(self._validate_indexes(capabilities, draft))
        issues.extend(self._validate_foreign_keys(capabilities, draft, references))
        issues.extend(self._validate_triggers(capabilities, draft))
        issues.extend(self._validate_partitioning(capabilities, draft))
        issues.extend(self.validate_table(context, capabilities, draft))
        return issues

    def _fold(self, capabilities: Capabilities, name: str) -> str:
        return name.casefold() if capabilities.case_insensitive_names else name

    def _validate_column(self, context: DesignerContext, capabilities: Capabilities, column: ColumnDraft, names: set[str]) -> list[Issue]:
        base = f"columns.{column.id}"
        issues: list[Issue] = []
        add = lambda path, message: issues.append(Issue(f"{base}.{path}", message))  # noqa: E731

        if problem := self.identifier_problem(column.name, capabilities, "column"):
            add("name", problem)
        else:
            key = self._fold(capabilities, column.name)
            if key in names:
                add("name", f"Another column is already named {column.name}.")
            names.add(key)

        computed = column.computed
        if computed is not None:
            if capabilities.computed is None:
                add("computed", "This server does not support computed columns.")
            elif not computed.expression.strip():
                add("computed", "Enter the expression that computes this column.")
            elif problem := expression_problem(computed.expression, self.expression_syntax):
                add("computed", problem)

        data_type = capabilities.data_type(column.type_id)
        type_required = computed is None or capabilities.computed is None or capabilities.computed.type_required
        if column.type_id is None:
            if type_required:
                add("type", "Choose a data type.")
        elif data_type is None:
            add("type", f"{column.type_id} is not a data type of this server.")
        else:
            issues.extend(Issue(f"{base}.{issue.path}", issue.message) for issue in self._parameter_issues(data_type, column.params))

        for attribute_id, value in column.attributes.items():
            attribute = capabilities.column_attribute(attribute_id)
            path = f"attributes.{attribute_id}"
            if attribute is None:
                add(path, f"{attribute_id} is not a column attribute of this server.")
            elif problem := attribute_problem(attribute, value, (), column.attributes):
                add(path, problem)
            elif is_set(value) and data_type is not None and attribute_id not in data_type.attributes:
                add(path, f"{attribute.label} does not apply to {data_type.sql_name}.")
            elif is_set(value) and attribute.requires and not is_set(column.attributes.get(attribute.requires)):
                required = capabilities.column_attribute(attribute.requires)
                add(path, f"{attribute.label} requires {required.label if required else attribute.requires}.")

        default = column.default
        if default.kind != "none" and computed is not None:
            add("default", "A computed column cannot have a default.")
        elif default.kind == "null" and (column.not_null or column.primary_key):
            add("default", "A NOT NULL column cannot default to NULL.")
        elif default.kind == "expression":
            if not capabilities.expression_defaults:
                add("default", "This server does not support expression defaults.")
            elif not default.value.strip():
                add("default", "Enter the default expression.")
            elif problem := expression_problem(default.value, self.expression_syntax):
                add("default", problem)
        elif default.kind == "literal" and data_type is not None:
            if problem := self.literal_problem(context, data_type, column):
                add("default", problem)

        if column.comment:
            if not capabilities.column_comments:
                add("comment", "This server does not support column comments.")
            elif len(column.comment) > capabilities.max_column_comment:
                add("comment", f"The comment is longer than {capabilities.max_column_comment} characters.")
        return issues

    @staticmethod
    def _parameter_issues(data_type: DataType, params: dict[str, ParamValue]) -> list[Issue]:
        issues = [Issue(f"params.{key}", f"{data_type.sql_name} has no parameter {key}.")
                  for key in params if key not in {parameter.id for parameter in data_type.parameters}]
        skipped: TypeParameter | None = None
        for parameter in data_type.parameters:
            value = params.get(parameter.id)
            path = f"params.{parameter.id}"
            if value is None or value == "" or value == []:
                if parameter.required:
                    issues.append(Issue(path, f"{data_type.sql_name} needs a {parameter.label.lower()}."))
                skipped = skipped or parameter
                continue
            # Parameters are positional: a later one cannot be written without the ones before it.
            if skipped is not None:
                issues.append(Issue(path, f"Set the {skipped.label.lower()} before the {parameter.label.lower()}."))
            elif problem := parameter_problem(parameter, value):
                issues.append(Issue(path, problem))
        return issues

    def _validate_indexes(self, capabilities: Capabilities, draft: TableDraft) -> list[Issue]:
        if not draft.indexes:
            return []
        support = capabilities.indexes
        if support is None:
            return [Issue("indexes", "This server's designer does not support indexes.")]
        issues: list[Issue] = []
        names: set[str] = set()
        columns = {column.id: column for column in draft.columns}
        for index in draft.indexes:
            base = f"indexes.{index.id}"
            if problem := self.identifier_problem(index.name, capabilities, "index"):
                issues.append(Issue(f"{base}.name", problem))
            elif self._fold(capabilities, index.name) in names or index.name.upper() == "PRIMARY":
                issues.append(Issue(f"{base}.name", f"Another index is already named {index.name}."))
            names.add(self._fold(capabilities, index.name))
            kind = support.type(index.type_id)
            if kind is None:
                issues.append(Issue(f"{base}.type", f"{index.type_id} is not an index type of this server."))
                continue
            if index.unique and not kind.unique:
                issues.append(Issue(f"{base}.unique", f"{kind.label} indexes cannot be unique."))
            if index.constraint and not (support.unique_constraints and index.unique):
                issues.append(Issue(f"{base}.constraint", "Only unique indexes can be UNIQUE constraints on this server."))
            if not index.columns:
                issues.append(Issue(f"{base}.columns", "Choose at least one column."))
            elif len(index.columns) > support.max_columns:
                issues.append(Issue(f"{base}.columns", f"An index can have at most {support.max_columns} columns."))
            seen: set[str] = set()
            for part in index.columns:
                if part.column_id not in columns:
                    issues.append(Issue(f"{base}.columns", "An indexed column no longer exists."))
                elif part.column_id in seen:
                    issues.append(Issue(f"{base}.columns", f"{columns[part.column_id].name} is indexed twice."))
                seen.add(part.column_id)
                if part.descending and not kind.descending:
                    issues.append(Issue(f"{base}.columns", f"{kind.label} indexes do not support descending columns."))
                if part.length is not None and (not kind.prefix_length or part.length < 1):
                    issues.append(Issue(f"{base}.columns", "Prefix lengths are not supported here." if not kind.prefix_length
                                        else "A prefix length must be at least 1."))
            if index.included:
                if not kind.included_columns:
                    issues.append(Issue(f"{base}.included", f"{kind.label} indexes cannot include columns."))
                elif any(column_id not in columns or column_id in seen for column_id in index.included):
                    issues.append(Issue(f"{base}.included", "Included columns must exist and not be key columns."))
            if index.filter.strip():
                if not kind.filter:
                    issues.append(Issue(f"{base}.filter", f"{kind.label} indexes cannot be filtered."))
                elif problem := expression_problem(index.filter, self.expression_syntax):
                    issues.append(Issue(f"{base}.filter", problem))
            if index.comment and not support.comments:
                issues.append(Issue(f"{base}.comment", "This server does not support index comments."))
        return issues

    def _validate_foreign_keys(self, capabilities: Capabilities, draft: TableDraft, references: References | None) -> list[Issue]:
        if not draft.foreign_keys:
            return []
        support = capabilities.foreign_keys
        if support is None:
            return [Issue("foreignKeys", "This server's designer does not support foreign keys.")]
        issues: list[Issue] = []
        names: set[str] = set()
        columns = {column.id: column for column in draft.columns}
        for key in draft.foreign_keys:
            base = f"foreignKeys.{key.id}"
            if problem := self.identifier_problem(key.name, capabilities, "foreign key"):
                issues.append(Issue(f"{base}.name", problem))
            elif self._fold(capabilities, key.name) in names:
                issues.append(Issue(f"{base}.name", f"Another foreign key is already named {key.name}."))
            names.add(self._fold(capabilities, key.name))
            if not key.referenced_table:
                issues.append(Issue(f"{base}.referencedTable", "Choose the referenced table."))
            if not support.cross_schema and key.referenced_schema and key.referenced_schema != draft.schema:
                issues.append(Issue(f"{base}.referencedSchema", "The referenced table must be in the same schema."))
            for action, allowed, label in ((key.on_delete, support.on_delete, "onDelete"), (key.on_update, support.on_update, "onUpdate")):
                if action and action not in allowed:
                    issues.append(Issue(f"{base}.{label}", f"{action} is not available here."))
            if not key.columns:
                issues.append(Issue(f"{base}.columns", "Choose at least one column pair."))
                continue
            referenced = self._referenced_columns(capabilities, draft, key, references)
            local_seen: set[str] = set()
            for pair in key.columns:
                column = columns.get(pair.column_id)
                if column is None:
                    issues.append(Issue(f"{base}.columns", "A local column no longer exists."))
                    continue
                if pair.column_id in local_seen:
                    issues.append(Issue(f"{base}.columns", f"{column.name} is used twice."))
                local_seen.add(pair.column_id)
                if not pair.referenced_column:
                    issues.append(Issue(f"{base}.columns", f"Choose the column {column.name} references."))
                elif referenced is not None:
                    target = referenced.get(self._fold(capabilities, pair.referenced_column))
                    if target is None:
                        issues.append(Issue(f"{base}.columns", f"{key.referenced_table} has no column {pair.referenced_column}."))
                    elif problem := self.reference_problem(column, capabilities.data_type(column.type_id), str(target.get("type", ""))):
                        issues.append(Issue(f"{base}.columns", f"{column.name} → {pair.referenced_column}: {problem}"))
        return issues

    def _referenced_columns(self, capabilities: Capabilities, draft: TableDraft, key: ForeignKeyDraft,
                            references: References | None) -> dict[str, Mapping[str, Any]] | None:
        """Referenced columns by folded name; the draft's own columns for a self-reference; ``None`` when unknown."""
        if (key.referenced_schema or draft.schema) == draft.schema and key.referenced_table == draft.name:
            return {self._fold(capabilities, column.name): {"name": column.name, "type": self._declared_type(column, capabilities)}
                    for column in draft.columns}
        if references is None:
            return None
        listed = references.get((key.referenced_schema or draft.schema, key.referenced_table))
        return None if listed is None else {self._fold(capabilities, str(item["name"])): item for item in listed}

    def _declared_type(self, column: ColumnDraft, capabilities: Capabilities) -> str:
        """A draft column's type as text, for self-referencing compatibility checks."""
        return column.type_id or ""

    def model_references(self, capabilities: Capabilities, tables: Iterable[TableDraft]) -> References:
        """Referenced columns of offline model tables, typed as declared, so foreign keys between model tables are
        checked with the same compatibility rules as references read from a server."""
        return {(table.schema, table.name): [{"name": column.name, "type": self._declared_type(column, capabilities)} for column in table.columns]
                for table in tables}

    def _validate_triggers(self, capabilities: Capabilities, draft: TableDraft) -> list[Issue]:
        if not draft.triggers:
            return []
        support = capabilities.triggers
        if support is None:
            return [Issue("triggers", "This server's designer does not support triggers.")]
        issues: list[Issue] = []
        names: set[str] = set()
        for trigger in draft.triggers:
            base = f"triggers.{trigger.id}"
            if problem := self.identifier_problem(trigger.name, capabilities, "trigger"):
                issues.append(Issue(f"{base}.name", problem))
            elif self._fold(capabilities, trigger.name) in names:
                issues.append(Issue(f"{base}.name", f"Another trigger is already named {trigger.name}."))
            names.add(self._fold(capabilities, trigger.name))
            if trigger.timing not in support.timings:
                issues.append(Issue(f"{base}.timing", f"Choose one of {', '.join(support.timings)}."))
            if not trigger.events:
                issues.append(Issue(f"{base}.events", "Choose the event that fires the trigger."))
            elif len(trigger.events) > 1 and not support.multiple_events:
                issues.append(Issue(f"{base}.events", "A trigger on this server fires for one event only."))
            elif any(event not in support.events for event in trigger.events):
                issues.append(Issue(f"{base}.events", f"Events must be among {', '.join(support.events)}."))
            if not trigger.body.strip():
                issues.append(Issue(f"{base}.body", "Enter the trigger body."))
        return issues

    def _validate_partitioning(self, capabilities: Capabilities, draft: TableDraft) -> list[Issue]:
        partitioning = draft.partitioning
        if partitioning is None:
            return []
        support = capabilities.partitioning
        if support is None:
            return [Issue("partitioning", "This server's designer does not support partitioning.")]
        strategy = support.strategy(partitioning.strategy)
        if strategy is None:
            return [Issue("partitioning.strategy", f"{partitioning.strategy} is not a partitioning method of this server.")]
        issues: list[Issue] = []
        columns = {column.id for column in draft.columns}
        if strategy.input == "expression":
            if not partitioning.expression.strip():
                issues.append(Issue("partitioning.expression", "Enter the partitioning expression."))
            elif problem := expression_problem(partitioning.expression, self.expression_syntax):
                issues.append(Issue("partitioning.expression", problem))
        else:
            wanted = 1 if strategy.input == "column" else None
            if not partitioning.columns or (wanted and len(partitioning.columns) != wanted):
                issues.append(Issue("partitioning.columns", "Choose the partitioning column." if wanted else "Choose the partitioning columns."))
            elif any(column_id not in columns for column_id in partitioning.columns):
                issues.append(Issue("partitioning.columns", "A partitioning column no longer exists."))
        for setting in strategy.settings:
            value = partitioning.settings.get(setting.id)
            if value is None or value == "":
                if setting.default is None and setting.kind != "flag":
                    issues.append(Issue(f"partitioning.settings.{setting.id}", f"Enter the {setting.label.lower()}."))
            elif problem := attribute_problem(setting, value, columns, partitioning.settings):
                issues.append(Issue(f"partitioning.settings.{setting.id}", problem))
        if strategy.definitions == "count":
            if partitioning.count is None or not 1 <= partitioning.count <= support.max_partitions:
                issues.append(Issue("partitioning.count", f"Enter a partition count between 1 and {support.max_partitions}."))
            return issues
        if not partitioning.partitions:
            issues.append(Issue("partitioning.partitions", "Add at least one partition."))
        elif len(partitioning.partitions) > support.max_partitions:
            issues.append(Issue("partitioning.partitions", f"At most {support.max_partitions} partitions are allowed."))
        names: set[str] = set()
        for definition in partitioning.partitions:
            base = f"partitioning.partitions.{definition.id}"
            if strategy.definitions != "boundaries":
                if problem := self.identifier_problem(definition.name, capabilities, "partition"):
                    issues.append(Issue(f"{base}.name", problem))
                elif definition.name.casefold() in names:
                    issues.append(Issue(f"{base}.name", f"Another partition is already named {definition.name}."))
                names.add(definition.name.casefold())
            if not definition.values.strip():
                issues.append(Issue(f"{base}.values", "Enter the partition's values."))
            elif problem := expression_problem(definition.values, self.expression_syntax):
                issues.append(Issue(f"{base}.values", problem))
        return issues

    # -- plans ----------------------------------------------------------------------------------------------------

    def plan(self, context: DesignerContext, draft: TableDraft, original: TableDraft | None = None,
             references: References | None = None) -> Plan:
        """Validate and write SQL: CREATE TABLE for a new draft, or the migration from ``original`` for an existing table."""
        capabilities = self.capabilities(context)
        issues = self.validate(context, draft, references)
        if original is None:
            if issues:
                return Plan(issues=issues, statements=[])
            statements = self.create_table(context, capabilities, draft)
            return Plan(issues=[], statements=statements, script=self.script(statements))
        if not capabilities.alter:
            return Plan(issues=[Issue("name", "Altering existing tables is not supported for this engine.")], statements=[])
        changes = diff_tables(original, draft)
        issues.extend(self.validate_changes(context, capabilities, changes))
        if issues:
            return Plan(issues=issues, statements=[])
        if changes.is_empty:
            return Plan(issues=[], statements=[], script="")
        statements = self.alter_table(context, capabilities, changes)
        warnings = generic_warnings(changes) + list(self.change_warnings(context, capabilities, changes))
        return Plan(issues=[], statements=statements, warnings=warnings, script=self.script(statements))


def parse_version(text: str) -> tuple[int, ...]:
    """Leading dotted numbers of a version string: ``8.0.36-0ubuntu`` → (8, 0, 36)."""
    match = re.match(r"\s*(\d+(?:\.\d+)*)", text)
    return tuple(int(part) for part in match.group(1).split(".")) if match else ()


# Imported last: the diff module needs the draft types above.
from app.plugins.table_diff import TableChanges, diff_tables, generic_warnings  # noqa: E402
