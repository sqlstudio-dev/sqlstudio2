"""Steps 13-14 of the migration wizard: copy table rows from the source to the target, safely and resumably.

Rows are streamed from the source in key order inside a read-only snapshot where the engine offers one, converted to the
target's representations without losing NULLs, precision, Unicode or binary content, and written in batches bounded by
rows *and* bytes. Each batch is one target transaction; the journal records a batch before it is committed and again once
it is, so a run that stops leaves committed batches and at most one uncertain batch per table, which the next run
reconciles against the target (by key range) before it continues. Tables without a stable key cannot be resumed part-way.
Nothing is ever deleted unless the user confirmed truncating that table. Data never passes through the frontend.
"""

import hashlib
import logging
import threading
import uuid
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal
from time import monotonic
from typing import Any

from app.database.session import SqlSession
from app.migration import execution
from app.migration.execution import ExecutionRefused, ExecutionStore
from app.migration.jobs import JobCancelled, JobControl
from app.modeling.engineering import _creation_order
from app.plugins.base import ConnectorPlugin
from app.plugins.table_designer import TableDraft
from app.services.table_designer_service import run_locked, session_designer

log = logging.getLogger(__name__)

ROW_POLICIES = ("fail", "append", "skip", "upsert", "truncate")
KEYED_POLICIES = ("skip", "upsert")
#: SQL Server accepts at most 2100 parameters per request and 1000 rows per VALUES list.
TSQL_PARAMETERS, TSQL_ROWS = 2000, 1000
_FIXED = {"char", "nchar", "binary"}
_UNWRITABLE = {"rowversion"}
#: Types whose values cannot be copied as client values between these drivers.
_UNSUPPORTED = {"hierarchyid", "sql_variant", "vector"}
#: Spatial types: copied as WKB with their SRID and rebuilt by the target's own function.
_MYSQL_SPATIAL = {"geometry", "point", "linestring", "polygon", "multipoint", "multilinestring", "multipolygon", "geometrycollection"}
_SPATIAL = _MYSQL_SPATIAL | {"geography"}
_CATEGORIES = {
    "integer": {"tinyint", "smallint", "mediumint", "int", "bigint", "year", "bit", "boolean"},
    "number": {"decimal", "numeric", "float", "double", "real", "money", "smallmoney"},
    "text": {"char", "varchar", "nchar", "nvarchar", "tinytext", "text", "mediumtext", "longtext", "ntext", "enum", "set", "json", "xml",
             "uniqueidentifier"},
    "binary": {"binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob", "image"},
    "temporal": {"date", "time", "datetime", "datetime2", "smalldatetime", "timestamp", "datetimeoffset"},
}


def _category(type_id: str | None) -> str | None:
    return next((name for name, members in _CATEGORIES.items() if type_id in members), None)


# -- values --------------------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Spatial:
    """A spatial value in transit: well-known binary and its spatial reference id. ``wkb`` is ``None`` for NULL."""

    wkb: bytes | None
    srid: int


def spatial_problem(source_type: str | None, target_type: str | None) -> str | None:
    """Why a spatial column cannot be copied into another, or ``None`` when it can (or neither side is spatial)."""
    if source_type not in _SPATIAL and target_type not in _SPATIAL:
        return None
    if source_type not in _SPATIAL or target_type not in _SPATIAL:
        return f"{(source_type or '?').upper()} values cannot go into a {(target_type or '?').upper()} column."
    if (source_type == "geography") != (target_type == "geography"):
        return "GEOGRAPHY values can only be copied into GEOGRAPHY columns (SQL Server to SQL Server)."
    return None


class ValueProblem(ValueError):
    """A value the target type cannot hold as it is (a MySQL TIME outside the time of day)."""


def adapt(value: Any, target_dialect: str, target_type: str | None, source_type: str | None) -> Any:
    """A source value as the target driver should receive it. NULL stays NULL, empty strings stay empty strings."""
    if value is None:
        return None
    if isinstance(value, uuid.UUID):
        return str(value)
    if isinstance(value, bytearray):
        value = bytes(value)
    if isinstance(value, bytes) and source_type == "bit" and target_type in ("bit", "boolean", "tinyint", "smallint", "int", "bigint"):
        return int.from_bytes(value, "big")
    if isinstance(value, datetime) and value.tzinfo is not None:
        value = value.astimezone(timezone.utc).replace(tzinfo=None)  # the offset cannot be stored; keep the instant, in UTC
    if isinstance(value, timedelta):  # MySQL TIME is a duration
        seconds = value.total_seconds()
        if target_dialect == "tsql":
            if not 0 <= seconds < 86_400:
                raise ValueProblem(f"TIME value {value} is outside SQL Server's time of day.")
            value = (datetime.min + value).time()
    if target_dialect == "tsql":
        # pymssql sends bytes that look like ASCII (and empty bytes) as a string literal, which SQL Server refuses for
        # VARBINARY; a bytearray is always sent as a 0x literal.
        if isinstance(value, bytes):
            return bytearray(value)
        # pymssql writes datetime parameters with milliseconds only; precise types get the full text.
        if isinstance(value, datetime) and target_type in ("datetime2", "datetimeoffset"):
            return value.isoformat(sep=" ", timespec="microseconds")
        if isinstance(value, time):
            return value.isoformat(timespec="microseconds")
        if isinstance(value, date) and not isinstance(value, datetime):
            return value.isoformat()
    elif isinstance(value, bool):
        return int(value)
    return value


def value_size(value: Any) -> int:
    """Approximate bytes a value takes in a batch, so batches are bounded by size as well as rows."""
    if value is None:
        return 1
    if isinstance(value, Spatial):
        return len(value.wkb or b"") + 16
    if isinstance(value, (bytes, bytearray)):
        return len(value) + 8
    if isinstance(value, str):
        return len(value) * 2 + 8
    return 16


def canonical(value: Any, fixed: bool, source_type: str | None) -> str:
    """One text form per value across drivers and dialects, for checksums: equal values give equal text."""
    if value is None:
        return "\x00N"
    if isinstance(value, Spatial):
        return "\x00N" if value.wkb is None else f"g{value.srid}:{bytes(value.wkb).hex()}"
    if isinstance(value, bytearray):
        value = bytes(value)
    if isinstance(value, bytes) and source_type == "bit":
        value = int.from_bytes(value, "big")
    if isinstance(value, bool):
        return str(int(value))
    if isinstance(value, int):
        return str(value)
    if isinstance(value, Decimal):
        text = format(value.normalize(), "f")
        return "0" if text in ("-0", "0") else text
    if isinstance(value, float):
        return format(value, ".7g")
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            value = value.astimezone(timezone.utc).replace(tzinfo=None)
        return value.isoformat(timespec="microseconds")
    if isinstance(value, timedelta):
        micros = round(value.total_seconds() * 1_000_000)
        return f"t{micros}"
    if isinstance(value, time):
        return f"t{((value.hour * 60 + value.minute) * 60 + value.second) * 1_000_000 + value.microsecond}"
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, bytes):
        return "0x" + (value.rstrip(b"\x00") if fixed else value).hex()
    if isinstance(value, uuid.UUID):
        return str(value).lower()
    text = str(value)
    return text.rstrip(" ") if fixed else text


class MultisetHash:
    """An order-independent hash of rows: the sum of row hashes modulo 2**256. Collations may order rows differently."""

    def __init__(self) -> None:
        self.total = 0
        self.rows = 0

    def add(self, parts: Iterable[str]) -> None:
        digest = hashlib.sha256("\x1f".join(parts).encode("utf-8", "surrogatepass")).digest()
        self.total = (self.total + int.from_bytes(digest, "big")) % (1 << 256)
        self.rows += 1

    def hexdigest(self) -> str:
        return f"{self.total:064x}"


def encode_key(values: tuple[Any, ...]) -> list[Any]:
    """A key in the journal (JSON): every value tagged with its type so it reads back identically."""
    encoded = []
    for value in values:
        if value is None:
            encoded.append(None)
        elif isinstance(value, bool):
            encoded.append({"b": value})
        elif isinstance(value, int):
            encoded.append({"i": str(value)})
        elif isinstance(value, Decimal):
            encoded.append({"d": str(value)})
        elif isinstance(value, float):
            encoded.append({"f": repr(value)})
        elif isinstance(value, datetime):
            encoded.append({"dt": value.isoformat()})
        elif isinstance(value, date):
            encoded.append({"da": value.isoformat()})
        elif isinstance(value, time):
            encoded.append({"ti": value.isoformat()})
        elif isinstance(value, timedelta):
            encoded.append({"td": value.total_seconds()})
        elif isinstance(value, (bytes, bytearray)):
            encoded.append({"x": bytes(value).hex()})
        elif isinstance(value, uuid.UUID):
            encoded.append({"u": str(value)})
        else:
            encoded.append({"s": str(value)})
    return encoded


def decode_key(values: list[Any]) -> tuple[Any, ...]:
    decoded = []
    for item in values:
        if item is None:
            decoded.append(None)
            continue
        (tag, value), = item.items()
        decoded.append({"b": lambda v: bool(v), "i": int, "d": Decimal, "f": float, "dt": datetime.fromisoformat, "da": date.fromisoformat,
                        "ti": time.fromisoformat, "td": lambda v: timedelta(seconds=v), "x": bytes.fromhex, "u": uuid.UUID,
                        "s": str}[tag](value))
    return tuple(decoded)


# -- SQL per dialect -----------------------------------------------------------------------------------------------------


class Sql:
    """Statements for one dialect. Identifiers are quoted with the dialect's rules; values are always parameters.

    ``spatial`` names the spatial columns (column → ``geometry`` or ``geography``): they are read as WKB plus SRID and
    written back through the dialect's constructor. ``long_lat`` makes MySQL 8 use longitude-latitude axis order, as
    SQL Server does, when values cross between the dialects.
    """

    def __init__(self, dialect: str, spatial: dict[str, str] | None = None, long_lat: bool = False) -> None:
        self.dialect = dialect
        self.spatial = spatial or {}
        self.long_lat = long_lat

    def read(self, column: str) -> str:
        quoted = self.quote(column)
        if column not in self.spatial:
            return quoted
        if self.dialect == "tsql":
            return f"{quoted}.STAsBinary(), {quoted}.STSrid"
        option = ", 'axis-order=long-lat'" if self.long_lat else ""
        return f"ST_AsBinary({quoted}{option}), ST_SRID({quoted})"

    def placeholder(self, column: str) -> str:
        if column not in self.spatial:
            return "%s"
        if self.dialect == "tsql":
            return f"{self.spatial[column]}::STGeomFromWKB(%s, %s)"
        option = ", 'axis-order=long-lat'" if self.long_lat else ""
        return f"ST_GeomFromWKB(%s, %s{option})"

    def layout(self, columns: list[str]) -> list[int]:
        """How many selected values make up each column (two for a spatial column)."""
        return [2 if column in self.spatial else 1 for column in columns]

    @staticmethod
    def fold(row: tuple[Any, ...], layout: list[int]) -> tuple[Any, ...]:
        """A fetched row with each spatial column's (WKB, SRID) pair as one :class:`Spatial` value."""
        if all(width == 1 for width in layout):
            return tuple(row)
        values, index = [], 0
        for width in layout:
            if width == 1:
                values.append(row[index])
            else:
                wkb, srid = row[index], row[index + 1]
                values.append(None if wkb is None else Spatial(bytes(wkb), int(srid or 0)))
            index += width
        return tuple(values)

    def flatten(self, columns: list[str], row: tuple[Any, ...]) -> list[Any]:
        params: list[Any] = []
        for column, value in zip(columns, row):
            if column not in self.spatial:
                params.append(value)
                continue
            wkb = value.wkb if isinstance(value, Spatial) else None
            if wkb is not None and self.dialect == "tsql":
                wkb = bytearray(wkb)
            params.extend((wkb, value.srid if isinstance(value, Spatial) else 0))
        return params

    def quote(self, name: str) -> str:
        quoted = "`" + name.replace("`", "``") + "`" if self.dialect == "mysql" else "[" + name.replace("]", "]]") + "]"
        # Both drivers %-format statements that have parameters, so a literal % in a name is doubled.
        return quoted.replace("%", "%%")

    def table(self, schema: str, name: str) -> str:
        return f"{self.quote(schema)}.{self.quote(name)}"

    def after(self, keys: list[str], count: int) -> str:
        """``WHERE`` text selecting rows after a key value, as nested comparisons both dialects understand."""
        clauses = []
        for position in range(count):
            equal = [f"{self.quote(keys[index])} = %s" for index in range(position)]
            clauses.append("(" + " AND ".join([*equal, f"{self.quote(keys[position])} > %s"]) + ")")
        return " OR ".join(clauses)

    @staticmethod
    def after_params(values: tuple[Any, ...]) -> tuple[Any, ...]:
        params: list[Any] = []
        for position in range(len(values)):
            params.extend(values[:position])
            params.append(values[position])
        return tuple(params)

    def select(self, schema: str, table: str, columns: list[str], keys: list[str], resume: tuple[Any, ...] | None) -> tuple[str, tuple[Any, ...]]:
        sql = f"SELECT {', '.join(self.read(column) for column in columns)} FROM {self.table(schema, table)}"
        params: tuple[Any, ...] = ()
        if resume is not None and keys:
            sql += f" WHERE {self.after(keys, len(keys))}"
            params = self.after_params(resume)
        if keys:
            sql += " ORDER BY " + ", ".join(self.quote(key) for key in keys)
        return sql, params

    def count_between(self, schema: str, table: str, keys: list[str], low: tuple[Any, ...] | None, high: tuple[Any, ...]) -> tuple[str, tuple[Any, ...]]:
        """Rows with a key after ``low`` (when given) and not after ``high``: how much of an uncertain batch was committed."""
        conditions, params = [], []
        if low is not None:
            conditions.append(f"({self.after(keys, len(keys))})")
            params.extend(self.after_params(low))
        conditions.append(f"NOT ({self.after(keys, len(keys))})")
        params.extend(self.after_params(high))
        return f"SELECT COUNT(*) FROM {self.table(schema, table)} WHERE " + " AND ".join(conditions), tuple(params)

    def insert(self, schema: str, table: str, columns: list[str], rows: list[tuple[Any, ...]], upsert_keys: list[str] | None,
               identity: str | None) -> list[tuple[str, Any]]:
        """``(sql, params)`` pairs inserting ``rows``; ``upsert_keys`` updates rows whose key exists instead."""
        target = self.table(schema, table)
        names = ", ".join(self.quote(column) for column in columns)
        placeholders = "(" + ", ".join(self.placeholder(column) for column in columns) + ")"
        width = sum(self.layout(columns))
        if self.dialect == "mysql":
            duplicate = ""
            if upsert_keys is not None:
                updates = [column for column in columns if column not in upsert_keys] or upsert_keys[:1]
                duplicate = " ON DUPLICATE KEY UPDATE " + ", ".join(f"{self.quote(column)} = VALUES({self.quote(column)})" for column in updates)
            if not self.spatial:
                return [("many", (f"INSERT INTO {target} ({names}) VALUES {placeholders}{duplicate}", rows))]
            # PyMySQL only batches plain %s rows itself; rows with constructors are written as multi-row statements here.
            statements = []
            for start in range(0, len(rows), 500):
                chunk = rows[start:start + 500]
                params = tuple(value for row in chunk for value in self.flatten(columns, row))
                statements.append(("one", (f"INSERT INTO {target} ({names}) VALUES {', '.join([placeholders] * len(chunk))}{duplicate}", params)))
            return statements
        per_statement = max(1, min(TSQL_ROWS, TSQL_PARAMETERS // max(width, 1)))
        statements = []
        for start in range(0, len(rows), per_statement):
            chunk = rows[start:start + per_statement]
            values = ", ".join([placeholders] * len(chunk))
            params = tuple(value for row in chunk for value in self.flatten(columns, row))
            if upsert_keys is None:
                statements.append(("one", (f"INSERT INTO {target} ({names}) VALUES {values}", params)))
                continue
            on = " AND ".join(f"t.{self.quote(key)} = s.{self.quote(key)}" for key in upsert_keys)
            updatable = [column for column in columns if column not in upsert_keys and column != identity]
            matched = (" WHEN MATCHED THEN UPDATE SET " + ", ".join(f"t.{self.quote(column)} = s.{self.quote(column)}" for column in updatable)) \
                if updatable else ""
            statements.append(("one", (f"MERGE INTO {target} AS t USING (VALUES {values}) AS s ({names}) ON {on}{matched} "
                                       f"WHEN NOT MATCHED THEN INSERT ({names}) VALUES ({', '.join('s.' + self.quote(c) for c in columns)});", params)))
        return statements

    def existing_keys(self, schema: str, table: str, keys: list[str], values: list[tuple[Any, ...]]) -> tuple[str, tuple[Any, ...]]:
        condition = " OR ".join("(" + " AND ".join(f"{self.quote(key)} = %s" for key in keys) + ")" for _ in values)
        return (f"SELECT {', '.join(self.quote(key) for key in keys)} FROM {self.table(schema, table)} WHERE {condition}",
                tuple(value for row in values for value in row))


# -- the plan ------------------------------------------------------------------------------------------------------------


@dataclass
class ColumnPlan:
    source: str
    target: str
    source_type: str | None
    target_type: str | None
    identity: bool = False


@dataclass
class TablePlan:
    key: str
    source_schema: str
    source_table: str
    target_schema: str
    target_table: str
    columns: list[ColumnPlan] = field(default_factory=list)
    #: Stable key, as (source name, target name) pairs; empty when the table has none.
    keys: list[tuple[str, str]] = field(default_factory=list)
    estimated_rows: int | None = None
    target_rows: int | None = None
    depends_on: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    target_triggers: int = 0

    @property
    def label(self) -> str:
        return f"{self.target_schema}.{self.target_table}"

    def to_json(self) -> dict[str, Any]:
        return {"key": self.key, "label": self.label, "source": {"schema": self.source_schema, "name": self.source_table},
                "target": {"schema": self.target_schema, "name": self.target_table},
                "columns": [{"source": c.source, "target": c.target, "sourceType": c.source_type, "targetType": c.target_type,
                             "identity": c.identity} for c in self.columns],
                "keys": [target for _, target in self.keys], "estimatedRows": self.estimated_rows, "targetRows": self.target_rows,
                "dependsOn": self.depends_on, "errors": self.errors, "warnings": self.warnings}


def stable_key(draft: TableDraft) -> list[str]:
    """The primary key, else the first unfiltered unique index over NOT NULL columns; ``[]`` when the table has neither."""
    primary = [column.name for column in draft.primary_key_columns()]
    if primary:
        return primary
    columns = {column.id: column for column in draft.columns}
    for index in draft.indexes:
        parts = [columns.get(part.column_id) for part in index.columns]
        if index.unique and not index.filter and parts and all(part is not None and part.not_null for part in parts):
            return [part.name for part in parts if part is not None]
    return []


def _read(session: SqlSession, schema: str, table: str) -> TableDraft:
    designer, context = session_designer(session, execution.LOCK_TIMEOUT_SECONDS)
    return run_locked(session, lambda: designer.read_table(session.connection, context, schema, table), execution.LOCK_TIMEOUT_SECONDS)


def _scalar(session: SqlSession, sql: str, params: tuple[Any, ...] = ()) -> Any:
    def read() -> Any:
        cursor = session.connection.cursor()
        try:
            cursor.execute(sql, params or None)
            row = cursor.fetchone()
            while cursor.fetchone() is not None:  # drain a streaming cursor
                pass
            return row[0] if row else None
        finally:
            cursor.close()
    return run_locked(session, read, execution.LOCK_TIMEOUT_SECONDS)


def analyze(source: SqlSession, target: SqlSession, tables: list[dict[str, Any]]) -> list[TablePlan]:
    """Reads both sides of every table and plans its copy: column mapping, key, row counts, and what blocks it."""
    sql = Sql(target.plugin.sql_dialect or "mysql")
    plans: list[TablePlan] = []
    for request in tables:
        plan = TablePlan(key=request["key"], source_schema=request["source"]["schema"], source_table=request["source"]["name"],
                         target_schema=request["target"]["schema"], target_table=request["target"]["name"],
                         estimated_rows=request.get("estimatedRows"))
        plans.append(plan)
        try:
            source_draft = _read(source, plan.source_schema, plan.source_table)
        except Exception as error:  # noqa: BLE001 - reported per table
            plan.errors.append(f"The source table could not be read: {error}")
            continue
        try:
            target_draft = _read(target, plan.target_schema, plan.target_table)
        except Exception as error:  # noqa: BLE001 - reported per table
            plan.errors.append(f"The target table does not exist or cannot be read ({error}). Create it first (steps 10-12), or check the "
                               "target names.")
            continue
        _map_columns(plan, source_draft, target_draft, request.get("columns"))
        plan.target_triggers = len(target_draft.triggers)
        if plan.target_triggers:
            plan.warnings.append(f"The target table has {plan.target_triggers} trigger(s); they run for every copied row.")
        source_keys = stable_key(source_draft)
        by_source = {column.source.casefold(): column.target for column in plan.columns}
        if source_keys and all(key.casefold() in by_source for key in source_keys):
            plan.keys = [(key, by_source[key.casefold()]) for key in source_keys]
        else:
            plan.warnings.append("No stable key: the copy cannot resume part-way and rows are read in no particular order.")
        plan.depends_on = sorted({f"{key.referenced_schema or target_draft.schema}.{key.referenced_table}".casefold()
                                  for key in target_draft.foreign_keys} - {plan.label.casefold()})
        try:
            plan.target_rows = int(_scalar(target, f"SELECT COUNT(*) FROM {sql.table(plan.target_schema, plan.target_table)}"))
        except Exception as error:  # noqa: BLE001
            plan.errors.append(f"The target rows could not be counted: {error}")
        if source.session_id != target.session_id and _same_table(source, target, plan):
            plan.errors.append("Source and target are the same table. The wizard never writes to a source table.")
    return plans


def _same_table(source: SqlSession, target: SqlSession, plan: TablePlan) -> bool:
    probe = lambda session: run_locked(session, lambda: session.plugin.migration_probe(session.connection, "source")["identity"],  # noqa: E731
                                       execution.LOCK_TIMEOUT_SECONDS)
    a, b = probe(source), probe(target)
    same_server = str(a.get("instance")).casefold() == str(b.get("instance")).casefold() and \
        str(a.get("database") or "").casefold() == str(b.get("database") or "").casefold()
    return same_server and plan.source_schema.casefold() == plan.target_schema.casefold() and \
        plan.source_table.casefold() == plan.target_table.casefold()


def _map_columns(plan: TablePlan, source: TableDraft, target: TableDraft, mapping: list[dict[str, str]] | None) -> None:
    targets = {column.name.casefold(): column for column in target.columns}
    pairs = [(item["source"], item["target"]) for item in mapping] if mapping else [(column.name, column.name) for column in source.columns]
    sources = {column.name.casefold(): column for column in source.columns}
    used: set[str] = set()
    for source_name, target_name in pairs:
        source_column = sources.get(source_name.casefold())
        target_column = targets.get(target_name.casefold())
        if source_column is None:
            plan.errors.append(f"Source column {source_name} does not exist.")
            continue
        if target_column is None:
            plan.warnings.append(f"Column {source_name} has no target column and is not copied.")
            continue
        if target_column.computed is not None:
            plan.warnings.append(f"{target_column.name} is computed on the target and is not written; the target computes it.")
            used.add(target_column.name.casefold())
            continue
        if target_column.type_id in _UNWRITABLE:
            plan.warnings.append(f"{target_column.name} ({target_column.type_id}) is generated by the target and is not written.")
            used.add(target_column.name.casefold())
            continue
        if source_column.computed is not None:
            plan.warnings.append(f"{source_column.name} is computed on the source; its values are copied as data.")
        unsupported = next((column.type_id for column in (source_column, target_column) if column.type_id in _UNSUPPORTED), None)
        if unsupported:
            plan.errors.append(f"{source_column.name}: {unsupported.upper()} values cannot be copied by the wizard. Exclude the table, or "
                               "remove the column from the target.")
        elif problem := spatial_problem(source_column.type_id, target_column.type_id):
            plan.errors.append(f"{source_column.name}: {problem}")
        a, b = _category(source_column.type_id), _category(target_column.type_id)
        if a and b and a != b and not {a, b} <= {"integer", "number"} and b != "text":
            plan.warnings.append(f"{source_column.name}: {source_column.type_id} values go into {target_column.type_id}; check the conversion.")
        identity = bool(target_column.attributes.get("identity") or target_column.attributes.get("autoIncrement"))
        plan.columns.append(ColumnPlan(source_column.name, target_column.name, source_column.type_id, target_column.type_id, identity))
        used.add(target_column.name.casefold())
    for column in target.columns:
        if column.name.casefold() in used or column.computed is not None or column.type_id in _UNWRITABLE:
            continue
        if column.attributes.get("identity") or column.attributes.get("autoIncrement"):
            continue
        if (column.not_null or column.primary_key) and column.default.kind == "none":
            plan.errors.append(f"Target column {column.name} is NOT NULL without a default, and nothing is copied into it.")
    if not plan.columns:
        plan.errors.append("No column of the source table matches a column of the target table.")


def plan_fingerprint(plans: list[TablePlan]) -> str:
    """Identifies what an approval allows: tables, column mapping and keys; not row counts, which move, nor options, checked apart."""
    content = [{key: value for key, value in plan.to_json().items() if key not in ("targetRows", "estimatedRows", "warnings")} for plan in plans]
    return hashlib.sha256(repr(content).encode("utf-8")).hexdigest()


# -- running -------------------------------------------------------------------------------------------------------------


@dataclass
class Resume:
    """Where each table of an earlier run stands, reconciled: completed tables are skipped, others continue after ``checkpoint``."""

    completed: set[str] = field(default_factory=set)
    checkpoints: dict[str, tuple[Any, ...]] = field(default_factory=dict)
    #: Tables an earlier run wrote to: they are not empty because of the copy itself.
    started: set[str] = field(default_factory=set)
    uncertain: dict[str, dict[str, Any]] = field(default_factory=dict)
    finalized: set[str] = field(default_factory=set)


def resume_state(records: list[dict[str, Any]]) -> Resume:
    state = Resume()
    for record in records:
        kind, table = record.get("type"), record.get("table")
        if kind == "table" and record.get("status") == "started":
            state.started.add(table)
        elif kind == "table" and record.get("status") == "succeeded":
            state.completed.add(table)
        elif kind == "batch-start":
            state.uncertain[table] = record
        elif kind == "batch":
            state.uncertain.pop(table, None)
            if record.get("lastKey") is not None:
                state.checkpoints[table] = decode_key(record["lastKey"])
        elif kind == "statement" and record.get("status") == "succeeded":
            state.finalized.add(record["item"])
    for table in state.completed:
        state.uncertain.pop(table, None)
    if records and records[0].get("resume"):
        # A resumed run knows the earlier runs' state too: their record was folded into its start record.
        earlier = records[0]["resume"]
        state.completed |= set(earlier.get("completed", []))
        state.started |= set(earlier.get("started", []))
        state.finalized |= set(earlier.get("finalized", []))
        for table, key in earlier.get("checkpoints", {}).items():
            state.checkpoints.setdefault(table, decode_key(key))
    return state


@dataclass
class Transfer:
    execution_id: str
    project_id: str
    source: SqlSession
    target: SqlSession
    store: ExecutionStore
    plans: list[TablePlan]
    fingerprint: str
    expected: dict[str, Any]
    options: dict[str, Any]
    confirmed_truncate: frozenset[str] = frozenset()
    deferred: list[dict[str, Any]] = field(default_factory=list)
    resume_of: str | None = None
    #: Statements that took effect: committed batches, truncations, finalizing statements.
    applied: int = 0
    lock: threading.Lock = field(default_factory=threading.Lock)
    totals: dict[str, int] = field(default_factory=lambda: {"rows": 0, "bytes": 0})
    started: float = field(default_factory=monotonic)
    #: Set when a table failed under "stop at the first error": the other workers stop at their next batch.
    halt: threading.Event = field(default_factory=threading.Event)

    @property
    def target_dialect(self) -> str:
        return self.target.plugin.sql_dialect or "mysql"

    @property
    def source_dialect(self) -> str:
        return self.source.plugin.sql_dialect or "mysql"

    def journal(self, record: dict[str, Any]) -> None:
        self.store.append(self.execution_id, record)

    # -- connections -------------------------------------------------------------------------------------------------

    @staticmethod
    def open(session: SqlSession) -> Any:
        """A connection of its own, so the copy never shares the wizard's or another worker's session."""
        profile = session.profile
        return session.plugin.connect(profile.host, profile.port, profile.username, session.password, profile.database,
                                      **profile.transport_kwargs(session.plugin))

    @staticmethod
    def close(plugin: ConnectorPlugin, connection: Any) -> None:
        try:
            plugin.close(connection)
        except Exception:  # noqa: BLE001 - closing is best effort
            pass

    def begin_source(self, connection: Any) -> str | None:
        """A read-only snapshot where the source offers one; otherwise ``None`` and the run warns about concurrent changes."""
        cursor = connection.cursor()
        try:
            if self.source_dialect == "mysql":
                cursor.execute("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ")
                cursor.execute("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
                return "consistent snapshot (read-only transaction)"
            cursor.execute("SELECT snapshot_isolation_state FROM sys.databases WHERE name = DB_NAME()")
            row = cursor.fetchone()
            if row and int(row[0]) == 1:
                connection.autocommit(False)
                cursor.execute("SET TRANSACTION ISOLATION LEVEL SNAPSHOT")
                cursor.execute("BEGIN TRANSACTION")
                return "snapshot isolation"
            return None
        finally:
            cursor.close()

    def prepare_target(self, connection: Any) -> None:
        connection.autocommit(False)
        if self.target_dialect == "mysql":
            cursor = connection.cursor()
            try:
                # Explicit identity values of 0 stay 0 instead of drawing the next AUTO_INCREMENT value.
                cursor.execute("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_VALUE_ON_ZERO')")
            finally:
                cursor.close()

    # -- one table ---------------------------------------------------------------------------------------------------

    def spatial_sql(self, plan: TablePlan) -> tuple[Sql, Sql]:
        """(target writer, source reader) that carry the plan's spatial columns as WKB plus SRID."""
        kind = lambda type_id: "geography" if type_id == "geography" else "geometry"  # noqa: E731
        cross = self.source_dialect != self.target_dialect
        written = {column.target: kind(column.target_type) for column in plan.columns if column.target_type in _SPATIAL}
        read = {column.source: kind(column.source_type) for column in plan.columns if column.source_type in _SPATIAL}
        return (Sql(self.target_dialect, written, cross and self.mysql8(self.target)),
                Sql(self.source_dialect, read, cross and self.mysql8(self.source)))

    @staticmethod
    def mysql8(session: SqlSession) -> bool:
        """MySQL 8 knows geographic axis order (latitude first for SRID 4326); MariaDB and MySQL 5.7 do not."""
        if session.plugin.sql_dialect != "mysql":
            return False
        _, context = session_designer(session, execution.LOCK_TIMEOUT_SECONDS)
        return context.product == "MySQL" and context.version >= (8,)

    def run_table(self, control: JobControl, plan: TablePlan, source: Any, resume: Resume, policy: str) -> dict[str, Any]:
        sql, reader = self.spatial_sql(plan)
        target = self.open(self.target)
        hashes = MultisetHash() if self.options.get("checksum") else None
        try:
            self.prepare_target(target)
            checkpoint = resume.checkpoints.get(plan.key)
            if plan.key in resume.uncertain:
                checkpoint = self.reconcile(target, plan, resume.uncertain[plan.key], checkpoint)
            if plan.key in resume.started and not plan.keys and policy != "truncate":
                raise ExecutionRefused(f"{plan.label} has no stable key and was copied part-way: it cannot be resumed. Restart it with "
                                       "truncate and copy, or empty it yourself.")
            self.journal({"type": "table", "table": plan.key, "status": "started", "resumeFrom": encode_key(checkpoint) if checkpoint else None})
            columns = [column.source for column in plan.columns]
            keys_source = [source_name for source_name, _ in plan.keys]
            identity = next((column.target for column in plan.columns if column.identity), None)
            preserve = bool(self.options.get("preserveIdentity", True))
            written = [column for column in plan.columns if preserve or not column.identity]
            target_columns = [column.target for column in written]
            positions = [plan.columns.index(column) for column in written]
            key_positions = [columns.index(name) for name in keys_source]
            if identity and preserve and self.target_dialect == "tsql":
                self.execute(target, f"SET IDENTITY_INSERT {sql.table(plan.target_schema, plan.target_table)} ON")
            select, params = reader.select(plan.source_schema, plan.source_table, columns, keys_source,
                                           checkpoint if plan.keys else None)
            layout = reader.layout(columns)
            batch_rows = int(self.options.get("batchRows", 1000))
            batch_bytes = int(self.options.get("batchBytes", 8 * 1024 * 1024))
            cursor = source.cursor()
            rows_read = inserted = skipped = sequence = 0
            started = monotonic()
            try:
                cursor.execute(select, params or None)
                batch: list[tuple[Any, ...]] = []
                size = 0
                last_source_key: tuple[Any, ...] = ()
                while True:
                    control.check_cancelled()
                    if self.halt.is_set():
                        raise ExecutionRefused("Stopped because another table failed; committed batches stay and can be resumed.")
                    fetched = cursor.fetchmany(batch_rows)
                    for raw in fetched:
                        row = Sql.fold(raw, layout)
                        rows_read += 1
                        last_source_key = tuple(row[p] for p in key_positions)
                        try:
                            adapted = tuple(adapt(row[position], self.target_dialect, plan.columns[position].target_type,
                                                  plan.columns[position].source_type) for position in positions)
                        except ValueProblem as problem:
                            raise ExecutionRefused(f"{plan.label}, row with key {[row[p] for p in key_positions] or rows_read}: {problem}") from problem
                        if hashes is not None:
                            hashes.add(canonical(row[p], plan.columns[p].source_type in _FIXED or plan.columns[p].target_type in _FIXED,
                                                 plan.columns[p].source_type) for p in positions)
                        batch.append(adapted)
                        size += sum(value_size(value) for value in adapted)
                        if len(batch) >= batch_rows or size >= batch_bytes:
                            sequence += 1
                            done, ignored = self.write(control, target, sql, plan, policy, target_columns, batch, sequence, size,
                                                       last_source_key, identity, key_positions, positions)
                            inserted, skipped = inserted + done, skipped + ignored
                            batch, size = [], 0
                            control.log("info", f"{plan.label}: {rows_read:,} rows read") if sequence % 50 == 0 else None
                    if not fetched:
                        break
                if batch:
                    sequence += 1
                    done, ignored = self.write(control, target, sql, plan, policy, target_columns, batch, sequence, size, last_source_key,
                                               identity, key_positions, positions)
                    inserted, skipped = inserted + done, skipped + ignored
            finally:
                cursor.close()
            if identity and preserve and self.target_dialect == "tsql":
                self.execute(target, f"SET IDENTITY_INSERT {sql.table(plan.target_schema, plan.target_table)} OFF")
                target.commit()
            elapsed = monotonic() - started
            outcome = {"rowsRead": rows_read, "inserted": inserted, "skipped": skipped, "seconds": round(elapsed, 3),
                       "checksum": hashes.hexdigest() if hashes else None, "resumed": checkpoint is not None}
            self.journal({"type": "table", "table": plan.key, "status": "succeeded", **outcome})
            return outcome
        except BaseException:
            try:
                target.rollback()
            except Exception:  # noqa: BLE001 - the connection may be gone
                pass
            raise
        finally:
            self.close(self.target.plugin, target)

    def write(self, control: JobControl, target: Any, sql: Sql, plan: TablePlan, policy: str, columns: list[str], rows: list[tuple[Any, ...]],
              sequence: int, size: int, last_key: tuple[Any, ...], identity: str | None, key_positions: list[int], positions: list[int]
              ) -> tuple[int, int]:
        """Writes one batch in one transaction and records it before and after the commit; returns (inserted, skipped)."""
        control.check_cancelled()
        skipped = 0
        keys_target = [target_name for _, target_name in plan.keys]
        if policy == "skip" and keys_target:
            key_columns = [positions.index(p) for p in key_positions]  # keys are written: checked before the run
            present = self.present_keys(target, sql, plan, keys_target, [tuple(row[i] for i in key_columns) for row in rows])
            kept = [row for row in rows if _key_text(tuple(row[i] for i in key_columns)) not in present]
            skipped, rows = len(rows) - len(kept), kept
        encoded_key = encode_key(last_key) if plan.keys else None
        self.journal({"type": "batch-start", "table": plan.key, "seq": sequence, "rows": len(rows) + skipped, "lastKey": encoded_key})
        cursor = target.cursor()
        try:
            for kind, (statement, params) in sql.insert(plan.target_schema, plan.target_table, columns, rows,
                                                        keys_target if policy == "upsert" else None, identity):
                if not rows:
                    break
                if kind == "many":
                    cursor.executemany(statement, params)
                else:
                    cursor.execute(statement, params)
        finally:
            cursor.close()
        target.commit()
        with self.lock:
            self.applied += 1
            self.totals["rows"] += len(rows)
            self.totals["bytes"] += size
        self.journal({"type": "batch", "table": plan.key, "seq": sequence, "rows": len(rows), "skipped": skipped, "bytes": size,
                      "lastKey": encoded_key})
        return len(rows), skipped

    def present_keys(self, target: Any, sql: Sql, plan: TablePlan, keys: list[str], values: list[tuple[Any, ...]]) -> set[str]:
        found: set[str] = set()
        for start in range(0, len(values), 200):
            statement, params = sql.existing_keys(plan.target_schema, plan.target_table, keys, values[start:start + 200])
            cursor = target.cursor()
            try:
                cursor.execute(statement, params)
                found.update(_key_text(tuple(row)) for row in cursor.fetchall())
            finally:
                cursor.close()
        return found

    def reconcile(self, target: Any, plan: TablePlan, uncertain: dict[str, Any], checkpoint: tuple[Any, ...] | None) -> tuple[Any, ...] | None:
        """Decides whether an uncertain batch (journaled, commit unknown) took effect, from the rows the target has in its key range."""
        if not plan.keys or uncertain.get("lastKey") is None:
            raise ExecutionRefused(f"{plan.label} stopped during a batch whose commit is unknown, and without a stable key it cannot be "
                                   "reconciled. Restart it with truncate and copy.")
        high = decode_key(uncertain["lastKey"])
        types = {column.source: column for column in plan.columns}

        def on_target(values: tuple[Any, ...] | None) -> tuple[Any, ...] | None:
            if values is None:
                return None
            columns = [types[source_name] for source_name, _ in plan.keys]
            return tuple(adapt(value, self.target_dialect, column.target_type, column.source_type) for value, column in zip(values, columns))

        statement, params = Sql(self.target_dialect).count_between(plan.target_schema, plan.target_table,
                                                                    [target_name for _, target_name in plan.keys], on_target(checkpoint), on_target(high))
        cursor = target.cursor()
        try:
            cursor.execute(statement, params)
            present = int(cursor.fetchone()[0])
        finally:
            cursor.close()
        target.commit()
        expected = int(uncertain.get("rows") or 0)
        if present == 0:
            self.journal({"type": "reconcile", "table": plan.key, "result": "not committed", "rows": 0})
            return checkpoint
        if present == expected:
            self.journal({"type": "reconcile", "table": plan.key, "result": "committed", "rows": present})
            return high
        raise ExecutionRefused(f"{plan.label}: {present} of {expected} rows of the uncertain batch are in the target, so it cannot be resumed "
                               "safely. Restart the table with truncate and copy.")

    def execute(self, connection: Any, statement: str) -> None:
        cursor = connection.cursor()
        try:
            cursor.execute(statement)
        finally:
            cursor.close()

    # -- the run -----------------------------------------------------------------------------------------------------

    def __call__(self, control: JobControl) -> dict[str, Any]:
        resume = Resume()
        if self.resume_of:
            resume = resume_state(self.store.read(self.resume_of))
        self.journal({"type": "start", "kind": "transfer", "executionId": self.execution_id, "projectId": self.project_id,
                      "fingerprint": self.fingerprint, "target": self.expected.get("target", {}), "source": self.expected.get("source", {}),
                      "options": self.options, "retryOf": self.resume_of, "drops": sorted(self.confirmed_truncate),
                      "tables": [plan.to_json() for plan in self.plans],
                      "items": [{"id": item["id"], "key": item["key"], "phase": item["phase"], "label": item["label"], "kind": item.get("kind", "table"),
                                 "manual": bool(item.get("manual")), "statements": item["statements"]} for item in self.deferred],
                      "resume": {"completed": sorted(resume.completed), "started": sorted(resume.started), "finalized": sorted(resume.finalized),
                                 "checkpoints": {table: encode_key(key) for table, key in resume.checkpoints.items()}} if self.resume_of else None})
        try:
            status, error, verification = self.run(control, resume)
        except JobCancelled:
            self.journal({"type": "end", "status": "partially-applied" if self.applied else "cancelled",
                          "error": "Cancelled. Committed batches stay in the target; resume to continue from them."})
            raise
        except ExecutionRefused as refused:
            self.journal({"type": "end", "status": "partially-applied" if self.applied else "failed", "error": str(refused)})
            raise
        self.journal({"type": "end", "status": status, "error": error, "verification": verification})
        return {"executionId": self.execution_id, "status": status}

    def run(self, control: JobControl, resume: Resume) -> tuple[str, str | None, dict[str, Any] | None]:
        policy = str(self.options.get("existingRows", "fail"))
        control.log("info", "Checking the source and the target before the first write.")
        self.check_endpoints(resume, policy)
        plans = [plan for plan in self.plans if plan.key not in resume.completed]
        for plan in self.plans:
            if plan.key in resume.completed:
                self.journal({"type": "table", "table": plan.key, "status": "skipped", "reason": "Copied completely by the run that is resumed."})
        if policy == "truncate":
            self.truncate(control, [plan for plan in reversed(self.ordered(plans)) if plan.key not in resume.started])
        total = sum(plan.estimated_rows or 0 for plan in plans) or None
        control.progress(0, total, None)
        levels = self.levels(plans)
        concurrency = max(1, min(int(self.options.get("concurrency", 1)), 8))
        outcomes: dict[str, dict[str, Any]] = {}
        failed: dict[str, str] = {}
        shared = self.open(self.source) if concurrency == 1 else None
        snapshot = None
        try:
            if shared is not None:
                snapshot = self.begin_source(shared)
            self.journal({"type": "consistency", "mode": snapshot or "none", "scope": "all tables" if shared is not None else "each table"})
            if shared is None:
                control.log("warning", "Tables are copied in parallel, each in its own snapshot: rows changed on the source during the copy "
                                       "can be inconsistent between tables. Use one worker for a single snapshot.")
            elif snapshot is None:
                control.log("warning", "The source offers no snapshot (SQL Server without snapshot isolation): rows changed during the copy "
                                       "may be partly copied.")
            for level in levels:
                control.check_cancelled()
                ready = [plan for plan in level if not any(dependency in failed for dependency in plan.depends_on)]
                for plan in level:
                    if plan not in ready:
                        failed[plan.label.casefold()] = "depends on a failed table"
                        self.journal({"type": "table", "table": plan.key, "status": "skipped", "reason": "It references a table whose copy failed."})
                if shared is not None:
                    for plan in ready:
                        self.copy_one(control, plan, shared, resume, policy, outcomes, failed)
                    continue
                with ThreadPoolExecutor(max_workers=concurrency, thread_name_prefix="migration-copy") as pool:
                    futures = [pool.submit(self.copy_with_own_source, control, plan, resume, policy, outcomes, failed) for plan in ready]
                    try:
                        for future in as_completed(futures):
                            future.result()
                    except BaseException:
                        self.halt.set()
                        for future in futures:
                            future.cancel()
                        raise
        finally:
            if shared is not None:
                try:
                    shared.rollback()
                except Exception:  # noqa: BLE001
                    pass
                self.close(self.source.plugin, shared)
        finalize = self.finalize(control, resume) if not failed else {"ran": 0, "failed": 0, "skipped": len(self.deferred)}
        verification = self.verify(control, outcomes, policy)
        copied = sum(outcome["inserted"] for outcome in outcomes.values())
        if failed:
            return ("partially-applied" if self.applied else "failed"), f"{len(failed)} table(s) were not copied completely.", verification
        if finalize["failed"] or verification["failed"]:
            return "completed-with-warnings", f"{finalize['failed']} deferred statement(s) failed; {verification['failed']} check(s) failed.", verification
        warnings = verification["unavailable"] or snapshot is None or any(outcome["skipped"] for outcome in outcomes.values())
        control.log("info", f"Copied {copied:,} rows.")
        return ("completed-with-warnings" if warnings else "completed"), None, verification

    def copy_with_own_source(self, control: JobControl, plan: TablePlan, resume: Resume, policy: str, outcomes: dict[str, Any],
                             failed: dict[str, str]) -> None:
        source = self.open(self.source)
        try:
            snapshot = self.begin_source(source)
            self.journal({"type": "table-consistency", "table": plan.key, "mode": snapshot or "none"})
            self.copy_one(control, plan, source, resume, policy, outcomes, failed)
        finally:
            try:
                source.rollback()
            except Exception:  # noqa: BLE001
                pass
            self.close(self.source.plugin, source)

    def copy_one(self, control: JobControl, plan: TablePlan, source: Any, resume: Resume, policy: str, outcomes: dict[str, Any],
                 failed: dict[str, str]) -> None:
        control.log("info", f"Copying {plan.label}.")
        try:
            outcomes[plan.key] = self.run_table(control, plan, source, resume, policy)
        except (JobCancelled, KeyboardInterrupt):
            raise
        except ExecutionRefused as refused:
            failed[plan.label.casefold()] = str(refused)
            control.log("error", str(refused))
            self.journal({"type": "table", "table": plan.key, "status": "failed", "error": str(refused)})
            if self.options.get("errors", "stop") == "stop":
                self.halt.set()
                raise
        except Exception as error:  # noqa: BLE001 - every table failure is recorded with the server's message
            details = self.target.plugin.error_details(error) or self.source.plugin.error_details(error)
            message = str(details["message"]) if details else f"{type(error).__name__}: {error}"
            failed[plan.label.casefold()] = message
            control.log("error", f"{plan.label}: {message}")
            self.journal({"type": "table", "table": plan.key, "status": "failed", "error": message})
            if self.options.get("errors", "stop") == "stop":
                self.halt.set()
                raise ExecutionRefused(f"{plan.label}: {message}") from error

    def check_endpoints(self, resume: Resume, policy: str) -> None:
        """Right before the first write: same servers, every table still compatible, and target rows as the policy expects."""
        for role, session in (("source", self.source), ("target", self.target)):
            expected = self.expected.get(role) or {}
            identity = run_locked(session, lambda session=session: session.plugin.migration_probe(session.connection, role)["identity"],
                                  execution.LOCK_TIMEOUT_SECONDS)
            if str(identity.get("instance")).casefold() != str(expected.get("instance")).casefold() or \
                    str(identity.get("database") or "").casefold() != str(expected.get("database") or "").casefold():
                raise ExecutionRefused(f"The {role} session is connected to {identity.get('instance')}, not to the {role} that was approved.")
        current = analyze(self.source, self.target, [plan.to_json() | {"columns": [{"source": c.source, "target": c.target} for c in plan.columns]}
                                                    for plan in self.plans])
        if plan_fingerprint(current) != self.fingerprint:
            raise ExecutionRefused("The tables changed since the transfer was approved (columns, keys or types). Analyze and approve again.")
        for plan in current:
            if plan.errors:
                raise ExecutionRefused(f"{plan.label}: {plan.errors[0]}")
            if plan.key in resume.started or plan.key in resume.completed:
                continue
            if policy == "fail" and plan.target_rows:
                raise ExecutionRefused(f"{plan.label} has {plan.target_rows:,} rows on the target. Choose another policy for existing rows and approve again.")
            if policy == "truncate" and plan.target_rows and plan.key not in self.confirmed_truncate:
                raise ExecutionRefused(f"Truncating {plan.label} was not confirmed. Approve the transfer again.")
            if policy in KEYED_POLICIES and not plan.keys:
                raise ExecutionRefused(f"{plan.label} has no stable key, which {policy} needs.")
            identities = {column.target for column in plan.columns if column.identity}
            if policy in KEYED_POLICIES and not self.options.get("preserveIdentity", True) and any(key in identities for _, key in plan.keys):
                raise ExecutionRefused(f"{plan.label}: {policy} compares keys, but its key is an identity column whose values are not kept.")
        # The row counts as they are now, right before writing, are what verification compares with.
        self.plans = current

    def truncate(self, control: JobControl, plans: list[TablePlan]) -> None:
        sql = Sql(self.target_dialect)
        connection = self.open(self.target)
        try:
            for plan in plans:
                if plan.key not in self.confirmed_truncate:
                    continue
                control.log("warning", f"Emptying {plan.label} (confirmed).")
                table = sql.table(plan.target_schema, plan.target_table).replace("%%", "%")
                for statement in (f"TRUNCATE TABLE {table}", f"DELETE FROM {table}"):
                    item = f"truncate:{plan.key}"
                    self.journal({"type": "statement", "item": item, "index": 0, "sql": statement, "status": "started"})
                    try:
                        self.execute(connection, statement)
                        connection.commit()
                    except Exception as error:  # noqa: BLE001 - TRUNCATE is refused for referenced tables; DELETE then empties it
                        details = self.target.plugin.error_details(error)
                        connection.rollback()
                        self.journal({"type": "statement", "item": item, "index": 0, "status": "failed",
                                      "error": str(details["message"]) if details else str(error)})
                        continue
                    self.journal({"type": "statement", "item": item, "index": 0, "status": "succeeded"})
                    with self.lock:
                        self.applied += 1
                    break
                else:
                    raise ExecutionRefused(f"{plan.label} could not be emptied, so nothing was copied into it.")
        finally:
            self.close(self.target.plugin, connection)

    def ordered(self, plans: list[TablePlan]) -> list[TablePlan]:
        return [plan for level in self.levels(plans) for plan in level]

    def levels(self, plans: list[TablePlan]) -> list[list[TablePlan]]:
        """Tables grouped so referenced tables are copied before the tables that reference them (with foreign keys in place)."""
        by_label = {plan.label.casefold(): plan for plan in plans}
        dependencies = {plan.label.casefold(): {d for d in plan.depends_on if d in by_label} for plan in plans}
        remaining = dict(dependencies)
        levels: list[list[TablePlan]] = []
        while remaining:
            ready = sorted(label for label, deps in remaining.items() if not deps & remaining.keys())
            if not ready:  # a cycle: the rest goes in one level, in a stable order
                ready = [label for label in _creation_order({label: deps & remaining.keys() for label, deps in remaining.items()})]
            levels.append([by_label[label] for label in ready])
            for label in ready:
                remaining.pop(label, None)
        return levels

    def finalize(self, control: JobControl, resume: Resume) -> dict[str, int]:
        """Creates the foreign keys and triggers deferred by step 11, now that the rows are in place."""
        counts = {"ran": 0, "failed": 0, "skipped": 0}
        if not self.deferred:
            return counts
        control.log("info", "Creating the deferred foreign keys and triggers.")
        connection = self.open(self.target)
        try:
            for item in self.deferred:
                if item["id"] in resume.finalized:
                    counts["skipped"] += 1
                    continue
                for index, statement in enumerate(item["statements"]):
                    control.check_cancelled()
                    self.journal({"type": "statement", "item": item["id"], "index": index, "sql": statement, "status": "started"})
                    started = monotonic()
                    try:
                        self.execute(connection, statement)
                    except Exception as error:  # noqa: BLE001 - recorded per statement
                        details = self.target.plugin.error_details(error)
                        self.journal({"type": "statement", "item": item["id"], "index": index, "status": "failed",
                                      "durationMs": round((monotonic() - started) * 1000), "error": str(details["message"]) if details else str(error)})
                        counts["failed"] += 1
                        break
                    self.journal({"type": "statement", "item": item["id"], "index": index, "status": "succeeded",
                                  "durationMs": round((monotonic() - started) * 1000)})
                    with self.lock:
                        self.applied += 1
                else:
                    counts["ran"] += 1
                    self.journal({"type": "item", "item": item["id"], "status": "succeeded"})
        finally:
            self.close(self.target.plugin, connection)
        return counts

    def verify(self, control: JobControl, outcomes: dict[str, dict[str, Any]], policy: str) -> dict[str, int]:
        """Row counts, optional canonical checksums, and identity values: passed, failed, skipped or unavailable, per table."""
        control.log("info", "Verifying the copied tables.")
        counts = {"passed": 0, "failed": 0, "skipped": 0, "unavailable": 0}
        sql = Sql(self.target_dialect)

        def record(table: str, check: str, status: str, detail: str | None = None) -> None:
            counts[status] += 1
            self.journal({"type": "verify", "table": table, "check": check, "status": status, "detail": detail})

        connection = self.open(self.target)
        try:
            for plan in self.plans:
                outcome = outcomes.get(plan.key)
                if outcome is None:
                    continue
                target_rows = int(self.scalar(connection, f"SELECT COUNT(*) FROM {sql.table(plan.target_schema, plan.target_table)}"))
                start_rows = plan.target_rows or 0
                if outcome["resumed"]:
                    record(plan.key, "rows", "unavailable", f"Resumed copy: the target has {target_rows:,} rows.")
                elif policy in ("fail", "truncate") or (policy == "append" and not start_rows):
                    expected = outcome["inserted"]
                    record(plan.key, "rows", "passed" if target_rows == expected else "failed", f"source {outcome['rowsRead']:,}, target {target_rows:,}")
                elif policy in ("append", "skip"):
                    expected = start_rows + outcome["inserted"]
                    status = "passed" if target_rows == expected and outcome["inserted"] + outcome["skipped"] == outcome["rowsRead"] else "failed"
                    record(plan.key, "rows", status, f"{start_rows:,} before, {outcome['inserted']:,} inserted, {outcome['skipped']:,} skipped, "
                                                     f"{target_rows:,} now")
                else:
                    status = "passed" if target_rows >= outcome["rowsRead"] else "failed"
                    record(plan.key, "rows", status, f"source {outcome['rowsRead']:,}, target {target_rows:,} (upsert)")
                if outcome.get("checksum"):
                    if outcome["resumed"] or policy not in ("fail", "truncate") and not (policy == "append" and not start_rows):
                        record(plan.key, "checksum", "skipped", "The target holds other rows too, so its contents cannot equal the source.")
                    else:
                        target_hash = self.target_checksum(connection, plan)
                        record(plan.key, "checksum", "passed" if target_hash == outcome["checksum"] else "failed",
                               None if target_hash == outcome["checksum"] else "Contents differ; see the column notes about lossy conversions.")
                identity = next((column for column in plan.columns if column.identity), None)
                if identity and self.options.get("preserveIdentity", True):
                    record(plan.key, "identity", *self.check_identity(connection, sql, plan, identity.target))
                connection.commit()
        finally:
            self.close(self.target.plugin, connection)
        return counts

    def scalar(self, connection: Any, statement: str, params: tuple[Any, ...] = ()) -> Any:
        cursor = connection.cursor()
        try:
            cursor.execute(statement, params or None)
            row = cursor.fetchone()
            while cursor.fetchone() is not None:
                pass
            return row[0] if row else None
        finally:
            cursor.close()

    def target_checksum(self, connection: Any, plan: TablePlan) -> str:
        sql, _ = self.spatial_sql(plan)
        written = [column for column in plan.columns if self.options.get("preserveIdentity", True) or not column.identity]
        names = [column.target for column in written]
        statement, _ = sql.select(plan.target_schema, plan.target_table, names, [], None)
        layout = sql.layout(names)
        hashes = MultisetHash()
        cursor = connection.cursor()
        try:
            cursor.execute(statement.replace("%%", "%"))
            while rows := cursor.fetchmany(1000):
                for raw in rows:
                    row = Sql.fold(raw, layout)
                    hashes.add(canonical(value, column.source_type in _FIXED or column.target_type in _FIXED, column.source_type)
                               for value, column in zip(row, written))
        finally:
            cursor.close()
        return hashes.hexdigest()

    def check_identity(self, connection: Any, sql: Sql, plan: TablePlan, column: str) -> tuple[str, str]:
        """New rows must get identity values above the copied ones."""
        table = sql.table(plan.target_schema, plan.target_table).replace("%%", "%")
        highest = self.scalar(connection, f"SELECT MAX({sql.quote(column).replace('%%', '%')}) FROM {table}")
        if highest is None:
            return "passed", "The table is empty."
        if self.target_dialect == "tsql":
            current = self.scalar(connection, "SELECT IDENT_CURRENT(%s)", (f"{sql.quote(plan.target_schema)}.{sql.quote(plan.target_table)}".replace("%%", "%"),))
            ok = current is not None and Decimal(current) >= Decimal(highest)
            return ("passed" if ok else "failed"), f"highest {highest}, identity at {current}"
        try:
            # MySQL 8 caches INFORMATION_SCHEMA table statistics (AUTO_INCREMENT included) for a day by default.
            self.execute(connection, "SET SESSION information_schema_stats_expiry = 0")
        except Exception:  # noqa: BLE001 - MariaDB and older MySQL read the current value anyway
            connection.rollback()
        following = self.scalar(connection, "SELECT AUTO_INCREMENT FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s",
                                (plan.target_schema, plan.target_table))
        if following is None:
            return "unavailable", "The server did not report the next AUTO_INCREMENT value."
        return ("passed" if int(following) > int(highest) else "failed"), f"highest {highest}, next {following}"


def _key_text(values: tuple[Any, ...]) -> str:
    """Key values compared across drivers: case- and padding-insensitive, as the default collations compare them."""
    return "\x1f".join(canonical(value, True, None).casefold() for value in values)


def summarize_transfer(records: list[dict[str, Any]], live_status: str | None = None, progress: dict[str, Any] | None = None) -> dict[str, Any]:
    """The state of a transfer, replayed from its journal: per table rows, batches, checkpoints, verification and the outcome."""
    start = records[0]
    tables = {plan["key"]: {"key": plan["key"], "label": plan["label"], "status": "pending", "rows": 0, "skipped": 0, "bytes": 0, "batches": 0,
                            "estimatedRows": plan.get("estimatedRows"), "error": None, "checks": [], "uncertain": None, "resumedFrom": None,
                            "consistency": None} for plan in start["tables"]}
    items = {item["id"]: {**item, "status": "pending", "results": [], "verification": None, "reason": None} for item in start.get("items", [])}
    end = None
    consistency = None
    for record in records[1:]:
        kind, table = record.get("type"), tables.get(record.get("table", ""))
        if kind == "table" and table is not None:
            table["status"] = {"started": "running"}.get(record["status"], record["status"])
            table["error"] = record.get("error") or record.get("reason") or table["error"]
            if record["status"] == "started" and record.get("resumeFrom"):
                table["resumedFrom"] = record["resumeFrom"]
            if record["status"] == "succeeded":
                table["readRows"] = record.get("rowsRead")
                table["seconds"] = record.get("seconds")
        elif kind == "batch-start" and table is not None:
            table["uncertain"] = record.get("rows")
        elif kind == "batch" and table is not None:
            table["uncertain"] = None
            table["rows"] += record["rows"]
            table["skipped"] += record.get("skipped", 0)
            table["bytes"] += record.get("bytes", 0)
            table["batches"] += 1
        elif kind == "verify" and table is not None:
            table["checks"].append({"check": record["check"], "status": record["status"], "detail": record.get("detail")})
        elif kind == "table-consistency" and table is not None:
            table["consistency"] = record["mode"]
        elif kind == "consistency":
            consistency = {"mode": record["mode"], "scope": record["scope"]}
        elif kind == "statement" and record.get("item") in items:
            item = items[record["item"]]
            if record["status"] == "started":
                item["results"].append({"index": record["index"], "sql": record["sql"], "status": "running", "startedAt": record["at"]})
                item["status"] = "running"
            else:
                result = next((entry for entry in reversed(item["results"]) if entry["index"] == record["index"]), None)
                if result is not None:
                    result.update(status=record["status"], durationMs=record.get("durationMs"), error=record.get("error"))
                if record["status"] == "failed":
                    item["status"] = "failed"
        elif kind == "item" and record.get("item") in items:
            items[record["item"]]["status"] = record["status"]
        elif kind == "end":
            end = record
    if end is not None:
        for table in tables.values():
            if table["status"] in ("pending", "running"):
                table["status"] = "interrupted" if end.get("status") == "interrupted" else "not-run"
        for item in items.values():
            if item["status"] in ("pending", "running"):
                item["status"] = "not-run"
    status = live_status if end is None and live_status else (end or {}).get("status", "running")
    rows = sum(table["rows"] for table in tables.values())
    elapsed = None
    if progress is not None:
        elapsed = progress.get("elapsedMs")
    estimated = sum(table["estimatedRows"] or 0 for table in tables.values()) or None
    return {"id": start["executionId"], "kind": "transfer", "projectId": start["projectId"], "fingerprint": start["fingerprint"], "status": status,
            "startedAt": start["at"], "finishedAt": end["at"] if end else None, "options": start["options"], "error": (end or {}).get("error"),
            "resumeOf": start.get("retryOf"), "tables": list(tables.values()), "items": list(items.values()), "rows": rows,
            "bytes": sum(table["bytes"] for table in tables.values()), "estimatedRows": estimated, "elapsedMs": elapsed,
            "consistency": consistency, "verification": (end or {}).get("verification"),
            "counts": {status: sum(1 for table in tables.values() if table["status"] == status) for status in {t["status"] for t in tables.values()}}}

