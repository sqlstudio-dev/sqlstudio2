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

"""SQLite engine of the assistant database tools.

The database file is opened read-only by SQLite itself (``file:<path>?mode=ro``), and an authorizer then denies everything
but reading: ``ATTACH`` and ``DETACH`` (so no other file is reachable, and ``VACUUM INTO`` cannot write one), writes,
transactions, every pragma outside a short read-only list and the few functions that touch files or load code. ``PRAGMA
query_only`` is set as well, but it can be switched off by SQL, so it is not a boundary; the authorizer is. SQLite has no
statement timeout: a progress handler stops a statement at the call's limit, and ``Connection.interrupt()`` (thread safe)
serves the watchdog and a client cancel.
"""

from __future__ import annotations

import sqlite3
import time
from pathlib import Path
from typing import Any

from app.database.connection_store import ConnectionProfile
from app.mcp_db.cancel import CancelToken
from app.mcp_db.engine import McpEngine
from app.mcp_db.errors import McpToolError
from app.mcp_db.files import database_file
from app.mcp_db.limits import SCHEMA_OBJECTS, TABLE_COLUMNS, QueryLimits
from app.mcp_db.results import collect_rows
from app.plugins.base import ConnectorPlugin

#: A single string or blob (and so one cell or one intermediate value) may not exceed this; the library default is 1 GB.
MAX_VALUE_BYTES = 64 * 1024 * 1024
#: Virtual machine steps between two looks at the clock.
PROGRESS_STEPS = 10_000
#: How long to wait for a lock held by another program (a writer in rollback-journal mode).
BUSY_SECONDS = 5.0
MESSAGE_CHARS = 200
MAIN_SCHEMA = "main"
NOT_FOUND = "Table or view not found, or not readable by this connection."

#: Functions that read or write files or load code. None exists in the usual builds (the ``readfile`` family belongs to the
#: command line shell); the authorizer refuses them in case a build provides them.
DENIED_FUNCTIONS = frozenset({"load_extension", "fts3_tokenizer", "readfile", "writefile", "edit"})
#: Pragmas that read catalog data. ``database_list`` is left out on purpose: it prints the absolute path of the file.
CATALOG_PRAGMAS = frozenset({"table_info", "table_xinfo", "table_list", "index_list", "index_info", "index_xinfo", "foreign_key_list"})
VALUE_PRAGMAS = frozenset({"collation_list", "function_list", "module_list", "pragma_list", "compile_options", "encoding",
                           "page_count", "page_size", "user_version", "data_version", "freelist_count", "schema_version",
                           "application_id"})
#: Python types of the converted cells (a blob arrives as ``{"binary": true, ...}``).
STORAGE_CLASSES = {int: "integer", float: "real", str: "text", dict: "blob"}
#: Authorizer action codes of statements that only read.
READ_ACTIONS = frozenset({sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_RECURSIVE})

TABLES_SQL = """
SELECT name, type FROM pragma_table_list
WHERE schema = 'main' AND type IN ('table', 'view', 'virtual') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
ORDER BY name LIMIT ?
"""
KINDS = {"table": "table", "view": "view", "virtual": "virtual table"}

#: SQLite error codes (primary result codes) that get a fixed message.
_AUTH, _READONLY, _INTERRUPT, _BUSY, _LOCKED, _NOMEM, _NOTADB, _CANTOPEN, _CORRUPT, _IOERR, _ERROR = 23, 8, 9, 5, 6, 7, 26, 14, 11, 10, 1


def authorize(action: int, first: str | None, second: str | None, database: str | None, source: str | None) -> int:
    """SQLite authorizer: allow reading, refuse everything else (ATTACH, writes, transactions, most pragmas)."""
    if action in READ_ACTIONS:
        return sqlite3.SQLITE_OK
    if action == sqlite3.SQLITE_FUNCTION:  # the function's name is the second argument
        return sqlite3.SQLITE_DENY if (second or "").lower() in DENIED_FUNCTIONS else sqlite3.SQLITE_OK
    if action == sqlite3.SQLITE_PRAGMA:  # the pragma is the first argument, its value (or table) the second
        name = (first or "").lower()
        if name in CATALOG_PRAGMAS or (name in VALUE_PRAGMAS and second is None):
            return sqlite3.SQLITE_OK
    return sqlite3.SQLITE_DENY


def observed_type(values: tuple[Any, ...]) -> str:
    """SQLite results carry no column types (a column holds whatever each row stores), so name the storage classes seen."""
    seen = {STORAGE_CLASSES.get(type(value), "text") for value in values if value is not None}
    return next(iter(seen)) if len(seen) == 1 else "mixed" if seen else "null"


class SqliteEngine(McpEngine):
    engine_id = "sqlite"
    connection_types = ("sqlite",)

    def connect(self, plugin: ConnectorPlugin, profile: ConnectionProfile, password: str, limits: QueryLimits) -> Any:
        # No driver option of the profile is used: this session must not be configurable by what the user saved for the editor.
        path = database_file(profile)
        connection = sqlite3.connect(self.read_only_uri(path), uri=True, timeout=min(BUSY_SECONDS, limits.statement_timeout_seconds),
                                     isolation_level=None, check_same_thread=False)
        try:
            self.restrict(connection, time.monotonic() + limits.statement_timeout_seconds)
        except Exception:
            plugin.close(connection)
            raise
        return connection

    @staticmethod
    def read_only_uri(path: Path) -> str:
        """``as_uri`` percent-encodes ``?``, ``#`` and ``%``, so nothing in the path can add a parameter or change the mode."""
        return f"{path.as_uri()}?mode=ro"

    @staticmethod
    def restrict(connection: sqlite3.Connection, deadline: float) -> None:
        connection.setconfig(sqlite3.SQLITE_DBCONFIG_DEFENSIVE, True)
        connection.setconfig(sqlite3.SQLITE_DBCONFIG_TRUSTED_SCHEMA, False)
        connection.setconfig(sqlite3.SQLITE_DBCONFIG_ENABLE_LOAD_EXTENSION, False)
        connection.setconfig(sqlite3.SQLITE_DBCONFIG_ENABLE_FTS3_TOKENIZER, False)
        connection.setlimit(sqlite3.SQLITE_LIMIT_ATTACHED, 0)
        connection.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, MAX_VALUE_BYTES)
        connection.execute("PRAGMA query_only = ON")
        # Force a header read even on SQLite versions that can run SELECT 1 without opening the schema.
        connection.execute("PRAGMA schema_version").fetchone()
        # From here on every statement is checked, including the ones of ``inspect_schema``.
        connection.set_authorizer(authorize)
        connection.set_progress_handler(lambda: int(time.monotonic() > deadline), PROGRESS_STEPS)

    def cancel_action(self, plugin: ConnectorPlugin, connection: Any, profile: ConnectionProfile, password: str) -> Any:
        return connection.interrupt

    # -- run_query -------------------------------------------------------------------------------------------------

    def run_query(self, plugin: ConnectorPlugin, connection: Any, sql: str, max_rows: int,
                  token: CancelToken | None = None) -> dict[str, Any]:
        # ``execute`` takes one statement: a second one is a ProgrammingError before anything runs.
        if token is not None:
            token.raise_if_cancelled()
        cursor = connection.execute(sql)
        try:
            if cursor.description is None:
                return {"columns": [], "rows": [], "row_count": 0, "truncated": False}
            names = [column["name"] for column in plugin.describe_columns(cursor.description)]
            result = collect_rows(cursor.fetchmany, max_rows)
            by_column = list(zip(*result["rows"], strict=True)) if result["rows"] else [()] * len(names)
            columns = [{"name": name, "type": observed_type(values)} for name, values in zip(names, by_column, strict=True)]
            return {"columns": columns, **result}
        finally:
            cursor.close()

    # -- inspect_schema --------------------------------------------------------------------------------------------

    def inspect_schema(self, connection: Any, schema: str | None, table: str | None) -> dict[str, Any]:
        if table is not None:
            if schema is None:
                raise McpToolError("Pass schema together with table.")
            return self._columns(connection, schema, table)
        return self._tables(connection, schema)

    @staticmethod
    def _tables(connection: sqlite3.Connection, schema: str | None) -> dict[str, Any]:
        # A file has one schema, "main" (ATTACH is denied, temporary objects cannot be created).
        rows = [] if schema is not None and schema.lower() != MAIN_SCHEMA else connection.execute(TABLES_SQL, (SCHEMA_OBJECTS + 1,)).fetchall()
        tables = [{"name": name, "kind": KINDS[kind]} for name, kind in rows[:SCHEMA_OBJECTS]]
        return {"schemas": [{"name": MAIN_SCHEMA, "tables": tables}] if tables else [],
                "object_count": len(tables), "truncated": len(rows) > SCHEMA_OBJECTS}

    @staticmethod
    def _columns(connection: sqlite3.Connection, schema: str, table: str) -> dict[str, Any]:
        if schema.lower() != MAIN_SCHEMA:
            raise McpToolError(NOT_FOUND)
        # Table names are case-insensitive in SQLite; report the name as stored.
        found = connection.execute("SELECT name, type FROM pragma_table_list WHERE schema = 'main' AND name = ? COLLATE NOCASE", (table,)).fetchone()
        if found is None:
            raise McpToolError(NOT_FOUND)
        name, kind = found
        # ``hidden`` 1 marks the hidden columns of a virtual table, which ``SELECT *`` does not return.
        rows = connection.execute("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_xinfo(?, 'main') WHERE hidden <> 1 "
                                  "ORDER BY cid LIMIT ?", (name, TABLE_COLUMNS + 1)).fetchall()
        shown = rows[:TABLE_COLUMNS]
        key = sorted((position, column) for column, _, _, _, position in shown if position > 0)
        # A lone ``INTEGER PRIMARY KEY`` is the row id: it is never NULL although SQLite reports notnull = 0.
        rowid = len(key) == 1 and any(position > 0 and str(declared).upper() == "INTEGER" for _, declared, _, _, position in shown)
        columns = [{"name": column, "type": declared, "nullable": not (required or (rowid and position > 0)), "default": default}
                   for column, declared, required, default, position in shown]
        return {"schema": MAIN_SCHEMA, "table": name, "kind": KINDS.get(kind, kind), "columns": columns,
                "primary_key": [column for _, column in key], "truncated": len(rows) > TABLE_COLUMNS}

    # -- errors ----------------------------------------------------------------------------------------------------

    def log_label(self, error: BaseException) -> str:
        return f"{type(error).__name__}, {getattr(error, 'sqlite_errorname', None)}"

    def translate_error(self, error: BaseException, cancel_reason: str | None, limits: QueryLimits) -> McpToolError:
        if cancel_reason == "client":
            return McpToolError("The call was cancelled.")

        def timeout(seconds: float) -> McpToolError:
            return McpToolError(f"The call exceeded its time limit of {seconds:g} s and was cancelled.")

        if cancel_reason == "timeout":
            return timeout(limits.watchdog_seconds)
        if not isinstance(error, sqlite3.Error):
            return McpToolError("The database request failed.")
        code = (getattr(error, "sqlite_errorcode", None) or 0) & 0xFF
        if code == _INTERRUPT:
            return timeout(limits.statement_timeout_seconds)
        if code in (_AUTH, _READONLY):
            return McpToolError("The database refused this statement: the connection is read-only and cannot attach files or use "
                                "most pragmas.")
        if code in (_BUSY, _LOCKED):
            return McpToolError("The database is locked by another program. Try again later.")
        if code == _NOMEM:
            return McpToolError("The query ran out of memory.")
        if code == _NOTADB or code == _CORRUPT:
            return McpToolError("The file is not a readable SQLite database.")
        if code in (_CANTOPEN, _IOERR):
            return McpToolError("Could not read the database file.")
        if isinstance(error, sqlite3.ProgrammingError) and not code:
            return McpToolError("run_query takes exactly one SQL statement.")
        if isinstance(error, sqlite3.DataError):
            return McpToolError(f"A value is larger than the limit of {MAX_VALUE_BYTES // (1024 * 1024)} MB.")
        if code == _ERROR:
            # Syntax errors, unknown tables, columns and functions: the message only talks about the agent's own SQL.
            return McpToolError(f"The database rejected the SQL: {str(error).strip()[:MESSAGE_CHARS]}")
        return McpToolError("The database request failed.")
