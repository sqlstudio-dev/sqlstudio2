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

"""Contract implemented by every ``backend/plugins/*_connector.py`` module.

A plugin module exposes a module-level ``plugin`` instance of a
:class:`ConnectorPlugin` subclass. The loader imports every matching file at
startup; the frontend lists loaded plugins as selectable database engines.
"""

import re
from abc import ABC, abstractmethod
from dataclasses import asdict, dataclass, field
from typing import TYPE_CHECKING, Any, Callable

from app.plugins.administration import AdministrationProvider
from app.plugins.keyspace import KeyspaceProvider
from app.plugins.parameters import Parameter

if TYPE_CHECKING:
    from app.plugins.table_designer import TableDesigner

#: Normalised column kinds used by the frontend for time-series detection.
COLUMN_KINDS = ("timestamp", "date", "time", "number", "boolean", "string", "binary", "other")
LIVE_MODES = ("polling", "streaming")
AGGREGATIONS = ("avg", "sum", "min", "max", "count")
_LEADING_COMMENTS = re.compile(r"^(?:\s|--[^\n]*\n|/\*.*?\*/)+", re.S)
_READ_ONLY_KEYWORDS = ("select", "with", "show", "explain", "describe", "desc", "table", "values")


class UnsupportedCapabilityError(RuntimeError):
    pass


#: Node kinds the schema browser can list; every kind but ``schemas`` needs a schema, table children need a table.
METADATA_KINDS = ("schemas", "tables", "views", "procedures", "functions", "columns", "indexes", "foreignKeys", "triggers")
TABLE_METADATA_KINDS = ("columns", "indexes", "foreignKeys", "triggers")
#: Why a metadata request failed, so the browser can show a fitting state instead of a generic error.
METADATA_FAILURES = ("unauthorized", "disconnected", "busy", "unsupported", "failed")


@dataclass(frozen=True)
class MetadataRequest:
    """One lazily loaded level of the schema tree."""

    kind: str
    schema: str | None = None
    table: str | None = None
    #: Case-insensitive substring of object names; matched with ``LIKE``, never interpolated.
    filter: str | None = None
    offset: int = 0
    limit: int = 500


@dataclass(frozen=True)
class MetadataPage:
    items: list[dict[str, Any]]
    has_more: bool


def like_pattern(text: str | None) -> str:
    """A ``LIKE ... ESCAPE '!'`` pattern matching ``text`` anywhere, with wildcards in ``text`` taken literally."""
    escaped = (text or "").replace("!", "!!").replace("%", "!%").replace("_", "!_")
    return f"%{escaped}%"


@dataclass(frozen=True)
class TimeSeriesQuerySpec:
    """Server-side window/aggregation request over a user-authored read-only query."""

    sql: str
    time_column: str
    value_columns: tuple[str, ...] = ()
    group_column: str | None = None
    aggregation: str = "avg"
    #: ``None`` keeps individual rows (windowed / incremental fetch); otherwise bucket size.
    interval_seconds: int | None = None
    since: str | None = None
    until: str | None = None
    since_exclusive: bool = False
    limit: int | None = None
    options: dict[str, Any] = field(default_factory=dict)


def strip_statement(sql: str) -> str:
    """Trim whitespace and trailing semicolons so the query can be used as a derived table."""
    return sql.strip().rstrip(";").strip()


def is_read_only_statement(sql: str) -> bool:
    body = _LEADING_COMMENTS.sub("", sql.strip() + "\n").lstrip("(").strip().lower()
    return any(body.startswith(keyword) and not body[len(keyword):len(keyword) + 1].isalnum() for keyword in _READ_ONLY_KEYWORDS)


def privilege_check(check_id: str, label: str, granted: bool | None, required: bool, detail: str = "") -> dict[str, Any]:
    """One row of a migration probe's ``checks``; ``granted=None`` means the login's privileges could not be established."""
    status = "unknown" if granted is None else "granted" if granted else "missing"
    return {"id": check_id, "label": label, "status": status, "required": required, "detail": detail}


class ConnectorPlugin(ABC):
    administration: AdministrationProvider | None = None
    #: Key browser for engines addressed by key (see app/plugins/keyspace.py); ``None`` for SQL engines.
    keyspace: KeyspaceProvider | None = None
    #: Whether sessions accept SQL text. Engines without SQL get no editor, console, schema or SQL dump actions.
    sql: bool = True
    connection_parameters: tuple[Parameter, ...] = ()

    def database_error(self, database: str) -> str | None:
        """Why a profile's database field is invalid for this engine, or ``None`` when it is acceptable."""
        return None

    def driver_options(self, values: dict[str, str]) -> dict[str, str | int | bool]:
        supported = {param.key: param for param in self.connection_parameters}
        if not isinstance(values, dict) or values.keys() - supported.keys():
            raise ValueError(f"Unsupported connection parameter for {self.name}.")
        return {key: supported[key].parse(value) for key, value in values.items()}

    tls_mode: str = "unavailable"
    #: Stable identifier stored in connection.json as the connection ``type``.
    id: str = ""
    #: Human readable engine name used for grouping tiles.
    name: str = ""
    default_port: int = 0
    #: Watermark logo drawn on connection tiles (mysql, postgresql, mssql, database).
    watermark: str = "database"
    #: Python package providing the driver, shown when the driver is missing.
    driver: str = ""
    #: Additional connection ``type`` values served by this plugin.
    aliases: tuple[str, ...] = ()
    #: SQL dialect the editor uses for quoting and generated statements (``mysql``, ``tsql``); ``None`` when it has none.
    sql_dialect: str | None = None

    def availability(self) -> str | None:
        """Return ``None`` when the driver can be used, otherwise a reason."""
        return None

    @abstractmethod
    def connect(self, host: str, port: int, username: str, password: str, database: str) -> Any:
        """Open an autocommit DB-API connection, raising a driver error on failure."""

    @abstractmethod
    def describe_columns(self, description: Any) -> list[dict[str, Any]]:
        """Map ``cursor.description`` to ``[{"name": ..., "type": ..., "kind": ...}]``."""

    @abstractmethod
    def error_details(self, error: BaseException) -> dict[str, Any] | None:
        """Normalize a driver exception, or return ``None`` for foreign errors."""

    def warning_count(self, cursor: Any) -> int:
        return 0

    def query_cursor(self, connection: Any) -> Any:
        """Return a cursor scoped to one statement on the session's connection."""
        return connection.cursor()

    def next_result(self, cursor: Any) -> bool:
        return bool(cursor.nextset())

    def close(self, connection: Any) -> None:
        try:
            connection.close()
        except Exception:
            pass

    # -- optional visualisation / live-query capabilities -------------------------------

    def visualization_capabilities(self) -> dict[str, Any]:
        """Describe optional time-series features; plugins override what they implement."""
        return {"timeSeries": True, "supportedLiveModes": [], "serverSideAggregation": False, "timeBucketing": False,
                "incrementalQueries": False, "latestValueQueries": False, "queryCancellation": False}

    def cancel(self, connection: Any, host: str, port: int, username: str, password: str) -> bool:
        """Cancel the statement running on ``connection``; return whether a cancel was sent."""
        raise UnsupportedCapabilityError(f"{self.name} connections do not support query cancellation.")

    def time_series_query(self, spec: TimeSeriesQuerySpec) -> str:
        """Wrap a read-only user query into a windowed or time-bucketed statement."""
        raise UnsupportedCapabilityError(f"{self.name} connections do not support server-side time-series queries.")

    def subscribe(self, connection: Any, sql: str, on_batch: Callable[[list[list[Any]]], None]) -> Callable[[], None]:
        """Start a native push subscription and return an unsubscribe callable.

        No shipped plugin implements streaming; the frontend only offers the mode when a
        plugin lists ``"streaming"`` in ``supportedLiveModes``.
        """
        raise UnsupportedCapabilityError(f"{self.name} connections do not support streaming queries.")

    # -- optional schema browser ---------------------------------------------------------

    def schema_browser(self) -> bool:
        """Whether :meth:`metadata` is implemented; the frontend shows the schema tree only then."""
        return False

    def metadata(self, connection: Any, request: MetadataRequest) -> MetadataPage:
        """List one level of schema objects on the session's own connection, using driver parameters only."""
        raise UnsupportedCapabilityError(f"{self.name} connections do not support schema browsing.")

    def metadata_failure(self, error: BaseException) -> str:
        """Classify a driver error raised by :meth:`metadata` as one of ``METADATA_FAILURES``."""
        return "failed"

    # -- optional table designer ---------------------------------------------------------------------------------

    def table_designer(self) -> "TableDesigner | None":
        """The Create Table support of this engine (see app/plugins/table_designer.py), or ``None`` without it."""
        return None

    # -- optional offline modeling ----------------------------------------------------------------------------------

    def modeling_versions(self) -> tuple[dict[str, str], ...]:
        """Target versions an offline model can declare for this engine (``{"id", "label"}``), newest first; empty without modeling.

        Offline capabilities for a version are resolved without a server; live discovery stays authoritative when connected.
        """
        return ()

    # -- optional database migration ---------------------------------------------------------------------------------

    def migration_support(self) -> bool:
        """Whether the migration wizard can use this engine as a source or target (:meth:`migration_probe` is implemented)."""
        return False

    def migration_system_schemas(self) -> frozenset[str]:
        """Schemas the server owns; the wizard lists them but does not select them by default. Compared case-insensitively."""
        return frozenset()

    def migration_probe(self, connection: Any, role: str) -> dict[str, Any]:
        """Identity and privileges of the connected login for the migration wizard; ``role`` is ``source`` or ``target``.

        Runs read-only catalog queries only. Returns ``{"identity": {...}, "settings": {...}, "checks": [...], "notes": [...]}``
        where each check is ``{"id", "label", "status": "granted" | "missing" | "unknown", "required": bool}``.
        """
        raise UnsupportedCapabilityError(f"{self.name} connections cannot take part in a migration.")

    def migration_object_definition(self, connection: Any, schema: str, kind: str, name: str) -> str | None:
        """The source text of a view, procedure or function (``kind``), or ``None`` when the login may not read it."""
        raise UnsupportedCapabilityError(f"{self.name} connections cannot read object definitions.")

    def migration_check_constraints(self, connection: Any, schema: str, table: str) -> list[dict[str, Any]]:
        """CHECK constraints of a table (``{"name", "expression", "enabled"}``), which table designer drafts do not carry."""
        return []

    def migration_sequences(self, connection: Any, schema: str) -> list[dict[str, Any]]:
        """Sequence objects of a schema (``{"name", "dataType", "start", "increment", "minimum", "maximum", "cycle"}``)."""
        return []

    def to_json(self) -> dict[str, Any]:
        reason = self.availability()
        return {"id": self.id, "name": self.name, "defaultPort": self.default_port, "watermark": self.watermark, "tlsMode": self.tls_mode,
                "parameters": [asdict(param) for param in self.connection_parameters],
                "driver": self.driver, "aliases": list(self.aliases), "available": reason is None, "unavailableReason": reason,
                "capabilities": self.visualization_capabilities(), "schemaBrowser": self.schema_browser(),
                "exportPage": next((p.id for p in self.administration.pages if p.kind == "export"), None) if self.administration else None,
                "tableDesigner": self.table_designer() is not None, "sqlDialect": self.sql_dialect,
                "modelingVersions": list(self.modeling_versions()), "migration": self.migration_support(),
                "sql": self.sql, "keyspace": self.keyspace is not None}
