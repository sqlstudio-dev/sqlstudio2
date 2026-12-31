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

"""DuckDB engine of the assistant database tools.

The file is opened with ``read_only=True`` whatever the saved profile says, and the same ``connect`` call sets
``enable_external_access=false`` (no reading or writing of other files, no ``COPY``, ``ATTACH``, ``EXPORT``, extension
install or load, persistent secrets) and ``lock_configuration=true`` (the agent cannot ``SET`` them back); the values are read
back before any user SQL runs. DuckDB executes every statement of a multi-statement string, so the SQL is parsed first and
must be exactly one ``SELECT``, or an ``EXPLAIN`` of a plain ``SELECT`` without ``ANALYZE`` (an extra layer: the database already
refuses what writes). The profile's saved options are all ignored, so two profiles of one file always ask for the same
configuration, which DuckDB requires of connections to one file in a process. DuckDB has no
statement timeout, so a timer interrupts the connection at the call's limit; ``Connection.interrupt()`` is thread safe and
also serves the watchdog and a client cancel.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field
from typing import Any

from app.database.connection_store import ConnectionProfile
from app.mcp_db.cancel import CancelToken
from app.mcp_db.engine import McpEngine
from app.mcp_db.errors import McpToolError
from app.mcp_db.files import database_file
from app.mcp_db.limits import SCHEMA_OBJECTS, TABLE_COLUMNS, QueryLimits
from app.mcp_db.results import collect_rows
from app.plugins.base import ConnectorPlugin

try:
    import duckdb
except ImportError:  # pragma: no cover - the driver is optional; the service reports it as not installed
    duckdb = None  # type: ignore[assignment]

#: Applied when the file is opened. Extension auto-install and auto-load are off so that no statement can fetch or run code.
#: ``secret_directory`` is added per file (see ``DuckDbEngine.connect``): its default lies in the OS user's home directory, which
#: ``current_setting('secret_directory')`` would reveal.
FIXED_CONFIG: dict[str, Any] = {"enable_external_access": False, "lock_configuration": True,
                                "autoinstall_known_extensions": False, "autoload_known_extensions": False,
                                "allow_community_extensions": False, "allow_unsigned_extensions": False,
                                "memory_limit": "2GB", "max_temp_directory_size": "2GB", "allow_persistent_secrets": False}
#: Settings read back after connecting; each must have this value or the connection is refused.
VERIFIED = {"enable_external_access": False, "lock_configuration": True}
MESSAGE_CHARS = 200
NOT_FOUND = "Table or view not found, or not readable by this connection."
STATEMENT_MESSAGE = ("run_query takes exactly one SELECT statement, or EXPLAIN of one without ANALYZE "
                     "(VALUES, WITH ... SELECT, DESCRIBE and SUMMARIZE are fine).")
#: Keywords that make EXPLAIN run the statement it explains.
EXECUTING_KEYWORDS = frozenset({"ANALYZE", "ANALYSE"})
#: After EXPLAIN (, these start a parenthesized query instead of an option list.
QUERY_STARTS = frozenset({"(", "SELECT", "WITH", "VALUES", "FROM", "TABLE"})

TABLES_SQL = """
SELECT schema_name, name, kind FROM (
    SELECT schema_name, table_name AS name, 'table' AS kind FROM duckdb_tables()
    WHERE database_name = current_database() AND NOT internal
    UNION ALL
    SELECT schema_name, view_name, 'view' FROM duckdb_views()
    WHERE database_name = current_database() AND NOT internal)
WHERE schema_name = ? OR (? IS NULL AND schema_name NOT IN ('information_schema', 'pg_catalog'))
ORDER BY schema_name, name LIMIT ?
"""
KIND_SQL = """
SELECT 'table' FROM duckdb_tables() WHERE database_name = current_database() AND NOT internal AND schema_name = ? AND table_name = ?
UNION ALL
SELECT 'view' FROM duckdb_views() WHERE database_name = current_database() AND NOT internal AND schema_name = ? AND view_name = ?
"""
COLUMNS_SQL = """
SELECT column_name, data_type, is_nullable, column_default FROM duckdb_columns()
WHERE database_name = current_database() AND NOT internal AND schema_name = ? AND table_name = ?
ORDER BY column_index LIMIT ?
"""
PRIMARY_KEY_SQL = """
SELECT constraint_column_names FROM duckdb_constraints()
WHERE database_name = current_database() AND schema_name = ? AND table_name = ? AND constraint_type = 'PRIMARY KEY'
"""


@dataclass
class DuckDbSession:
    """The connection of one call and what limits it: the timer that interrupts it, and whether that already happened."""

    connection: Any
    statement_timeout_seconds: float
    expired: threading.Event = field(default_factory=threading.Event)
    timer: threading.Timer | None = None

    def start_timer(self) -> None:
        self.timer = threading.Timer(self.statement_timeout_seconds, self.expire)
        self.timer.daemon = True
        self.timer.start()

    def expire(self) -> None:
        self.expired.set()
        self.interrupt()

    def interrupt(self) -> None:
        try:
            self.connection.interrupt()
        except Exception:  # noqa: BLE001 - the connection may be closed already
            pass

    def raise_if_expired(self) -> None:
        if self.expired.is_set():
            raise McpToolError(f"The call exceeded its time limit of {self.statement_timeout_seconds:g} s and was cancelled.")


class DuckDbEngine(McpEngine):
    engine_id = "duckdb"
    connection_types = ("duckdb",)
    #: ``SELECT`` covers VALUES, WITH, FROM-first, DESCRIBE, SUMMARIZE and SHOW; everything else (PRAGMA, CALL, SET, COPY, ...) is refused.
    #: ``EXPLAIN`` is accepted only through ``explained_sql``, which checks what it explains.
    statement_types = ("SELECT", "EXPLAIN")

    def connect(self, plugin: ConnectorPlugin, profile: ConnectionProfile, password: str, limits: QueryLimits) -> DuckDbSession:
        path = database_file(profile)
        # Same-process connections to one file must use one configuration, so everything is set here and not by later SET statements.
        # No saved option is kept (``read_only`` is forced, ``threads`` would differ between two profiles of one file), and the
        # secret directory is a fixed name beside the file that is never created because persistent secrets are off.
        config = {**FIXED_CONFIG, "secret_directory": f"{path}.secrets"}
        connection = plugin.api.connect(database=str(path), read_only=True, config=config)
        session = DuckDbSession(connection, limits.statement_timeout_seconds)
        try:
            for name, expected in VERIFIED.items():
                if connection.execute("SELECT current_setting(?)", [name]).fetchone() != (expected,):
                    raise RuntimeError(f"{name} is not as required")
            session.start_timer()
        except Exception:
            plugin.close(connection)
            raise
        return session

    def cancel_action(self, plugin: ConnectorPlugin, connection: DuckDbSession, profile: ConnectionProfile, password: str) -> Any:
        return connection.interrupt

    def finish(self, plugin: ConnectorPlugin, connection: DuckDbSession) -> None:
        if connection.timer is not None:
            connection.timer.cancel()
        plugin.close(connection.connection)

    # -- run_query -------------------------------------------------------------------------------------------------

    def run_query(self, plugin: ConnectorPlugin, connection: DuckDbSession, sql: str, max_rows: int,
                  token: CancelToken | None = None) -> dict[str, Any]:
        # DuckDB runs every statement of a multi-statement string, so count them with the parser before running anything.
        statements = duckdb.extract_statements(sql)
        if len(statements) != 1 or statements[0].type.name not in self.statement_types:
            raise McpToolError(STATEMENT_MESSAGE)
        if statements[0].type.name == "EXPLAIN":
            self.check_explain(sql)
        driver = connection.connection
        if token is not None:
            token.raise_if_cancelled()
        driver.execute(sql)
        if driver.description is None:
            return {"columns": [], "rows": [], "row_count": 0, "truncated": False}
        columns = [{"name": column["name"], "type": column["type"]} for column in plugin.describe_columns(driver.description)]

        def fetch(size: int) -> Any:
            connection.raise_if_expired()  # an interrupt that arrived between two fetches is not seen by the driver
            return driver.fetchmany(size)

        return {"columns": columns, **collect_rows(fetch, max_rows)}

    @staticmethod
    def check_explain(sql: str) -> None:
        """Accept ``EXPLAIN [(options)] [VERBOSE] <statement>`` only when ``ANALYZE`` is absent and the statement is one ``SELECT``.

        ``EXPLAIN ANALYZE`` executes whatever follows it, so the parser's ``EXPLAIN`` type says nothing about the statement. The
        options and the explained statement are told apart with DuckDB's own tokenizer, and the statement is parsed again alone.
        """
        # Offsets are UTF-8 bytes. Even a discarded comment marks the end of the preceding token.
        encoded = sql.encode("utf-8")
        tokens = duckdb.tokenize(sql)
        ends = [offset for offset, _ in tokens[1:]] + [len(encoded)]
        words, starts = [], []
        for (start, kind), end in zip(tokens, ends):
            if kind != duckdb.token_type.comment:
                words.append(encoded[start:end].decode("utf-8").strip().upper())
                starts.append(start)
        position = 1  # words[0] is EXPLAIN
        if len(words) > 2 and words[1] == "(" and words[2] not in QUERY_STARTS:
            depth = 0
            for position, word in enumerate(words[position:], start=position):
                if word.strip('"') in EXECUTING_KEYWORDS:
                    raise McpToolError(STATEMENT_MESSAGE)
                depth += (word == "(") - (word == ")")
                if depth == 0:
                    break
            else:
                raise McpToolError(STATEMENT_MESSAGE)
            position += 1
        while position < len(words) and words[position] == "VERBOSE":
            position += 1
        if position >= len(words) or words[position] in EXECUTING_KEYWORDS:
            raise McpToolError(STATEMENT_MESSAGE)
        explained = duckdb.extract_statements(encoded[starts[position]:].decode("utf-8"))
        if len(explained) != 1 or explained[0].type.name != "SELECT":
            raise McpToolError(STATEMENT_MESSAGE)

    # -- inspect_schema --------------------------------------------------------------------------------------------

    def inspect_schema(self, connection: DuckDbSession, schema: str | None, table: str | None) -> dict[str, Any]:
        if table is not None:
            if schema is None:
                raise McpToolError("Pass schema together with table.")
            return self._columns(connection.connection, schema, table)
        return self._tables(connection.connection, schema)

    @staticmethod
    def _tables(connection: Any, schema: str | None) -> dict[str, Any]:
        rows = connection.execute(TABLES_SQL, [schema, schema, SCHEMA_OBJECTS + 1]).fetchall()
        schemas: dict[str, list[dict[str, Any]]] = {}
        for schema_name, name, kind in rows[:SCHEMA_OBJECTS]:
            schemas.setdefault(schema_name, []).append({"name": name, "kind": kind})
        return {"schemas": [{"name": name, "tables": tables} for name, tables in schemas.items()],
                "object_count": min(len(rows), SCHEMA_OBJECTS), "truncated": len(rows) > SCHEMA_OBJECTS}

    @staticmethod
    def _columns(connection: Any, schema: str, table: str) -> dict[str, Any]:
        kinds = connection.execute(KIND_SQL, [schema, table, schema, table]).fetchall()
        rows = connection.execute(COLUMNS_SQL, [schema, table, TABLE_COLUMNS + 1]).fetchall()
        if not kinds or not rows:
            raise McpToolError(NOT_FOUND)
        keys = connection.execute(PRIMARY_KEY_SQL, [schema, table]).fetchall()
        return {"schema": schema, "table": table, "kind": kinds[0][0],
                "columns": [{"name": name, "type": type_name, "nullable": nullable, "default": default}
                            for name, type_name, nullable, default in rows[:TABLE_COLUMNS]],
                "primary_key": list(keys[0][0]) if keys else [], "truncated": len(rows) > TABLE_COLUMNS}

    # -- errors ----------------------------------------------------------------------------------------------------

    def log_label(self, error: BaseException) -> str:
        return type(error).__name__

    def translate_error(self, error: BaseException, cancel_reason: str | None, limits: QueryLimits) -> McpToolError:
        if cancel_reason == "client":
            return McpToolError("The call was cancelled.")

        def timeout(seconds: float) -> McpToolError:
            return McpToolError(f"The call exceeded its time limit of {seconds:g} s and was cancelled.")

        if cancel_reason == "timeout":
            return timeout(limits.watchdog_seconds)
        if duckdb is None or not isinstance(error, duckdb.Error):
            return McpToolError("The database request failed.")
        message = str(error)
        if isinstance(error, duckdb.ConnectionException) and "different configuration" in message.lower():
            return McpToolError("The DuckDB file is open in the app. Disconnect it there or use a copy of the file.")
        if isinstance(error, duckdb.InterruptException):
            return timeout(limits.statement_timeout_seconds)
        if isinstance(error, duckdb.IOException):
            return self._file_error(message)
        if isinstance(error, duckdb.PermissionException):
            return McpToolError("This connection cannot read or write files or load extensions.")
        if "read-only" in message:  # InvalidInputException: Cannot execute statement of type "INSERT" on database ... attached in read-only mode
            return McpToolError("The database refused a write: this connection is read-only.")
        if isinstance(error, duckdb.OutOfMemoryException):
            return McpToolError("The query ran out of memory.")
        if isinstance(error, (duckdb.ParserException, duckdb.SyntaxException, duckdb.CatalogException, duckdb.BinderException,
                              duckdb.ConversionException, duckdb.TypeMismatchException, duckdb.OutOfRangeException,
                              duckdb.InvalidInputException, duckdb.InvalidTypeException, duckdb.NotImplementedException)):
            # The message talks about the agent's own SQL; its first line is the diagnosis, the rest quotes the statement again.
            return McpToolError(f"The database rejected the SQL: {(message.splitlines() or [''])[0].strip()[:MESSAGE_CHARS]}")
        return McpToolError("The database request failed.")

    @staticmethod
    def _file_error(message: str) -> McpToolError:
        lowered = message.lower()
        if "lock" in lowered or "used by another process" in lowered or "file is already open in" in lowered:
            return McpToolError("The database file is in use by another program (DuckDB lets one program write or several read, "
                                "never both). Close it there, or share a copy of the file, and try again.")
        if "does not exist" in lowered:
            return McpToolError("The database file was not found.")
        if "not a valid duckdb" in lowered:
            return McpToolError("The file is not a DuckDB database.")
        return McpToolError("Could not read the database file.")
