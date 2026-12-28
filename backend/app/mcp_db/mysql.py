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

"""MySQL and MariaDB engines of the assistant database tools.

Unlike PostgreSQL, these servers cannot make a session read-only in a way the session cannot undo, and a stored procedure that
issues ``COMMIT`` leaves a ``READ ONLY`` transaction (probed on MySQL 8.4 and MariaDB 11.8). The boundary is therefore the
account: ``run_query`` is refused unless ``SHOW GRANTS`` (user plus roles) shows nothing but read privileges (see ``grants``).
The layers below it are defence in depth: a read-only session default, ``START TRANSACTION READ ONLY`` per call, a database-side
time limit, one statement per call (the multi-statement client flag is verified off) and a first-keyword allowlist.
"""

from __future__ import annotations

import logging
import math
import re
from collections.abc import Iterable
from typing import Any

from app.database.connection_store import ConnectionProfile
from app.mcp_db.cancel import CancelToken
from app.mcp_db.engine import McpEngine
from app.mcp_db.errors import McpToolError
from app.mcp_db.grants import (
    GRANT_OPTION, OBJECT_READ_PRIVILEGES, PROTECTED_SCHEMAS, Role, UnreadableGrantError, parse_grant, parse_role_list, unsafe_privileges,
)
from app.mcp_db.limits import SCHEMA_OBJECTS, TABLE_COLUMNS, QueryLimits
from app.mcp_db.results import collect_rows
from app.plugins.base import ConnectorPlugin

try:
    import pymysql
    from pymysql.constants import CLIENT, SERVER_STATUS
except ImportError:  # pragma: no cover - the driver is optional; the service reports it as not installed
    pymysql = None  # type: ignore[assignment]
    CLIENT = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)
SYSTEM_SCHEMAS = ("mysql", "sys", "information_schema", "performance_schema")
TABLE_KINDS = {"BASE TABLE": "table", "SYSTEM VERSIONED": "table", "VIEW": "view", "SYSTEM VIEW": "view", "SEQUENCE": "sequence"}
#: Seconds added to the call's watchdog for socket reads and writes: a dead server cannot hold a worker thread forever.
IO_TIMEOUT_MARGIN_SECONDS = 10
MAX_GRANT_LINES = 2000
MESSAGE_CHARS = 200

WRITE_PRIVILEGES = {"INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER", "INDEX", "ALL PRIVILEGES"}
BROAD_READS = {f"{name} ON {scope}" for name in OBJECT_READ_PRIVILEGES
               for scope in ("*.*", *(f"the {schema} schema" for schema in PROTECTED_SCHEMAS))}
KNOWN_UNSAFE = WRITE_PRIVILEGES | BROAD_READS | {"PROCESS", "EXECUTE", GRANT_OPTION, "FILE", "SUPER", "TRIGGER", "EVENT"}
DISALLOWED_ACCOUNT_MESSAGE = "This connection's database user has privileges the assistant may not use."
READ_ONLY_ACCOUNT_MESSAGE = "This connection's database user can modify data; share a read-only user to enable queries."
BROAD_READ_ACCOUNT_MESSAGE = ("This connection's database user can read every database or a system schema (mysql, "
                              "performance_schema, sys); share a user limited to the databases it needs to enable queries.")
UNVERIFIED_ACCOUNT_MESSAGE = ("Cannot verify that this connection's database user is read-only, so queries are disabled. "
                              "Share a read-only user to enable them.")
STATEMENT_MESSAGE = ("run_query takes one read-only statement that starts with {keywords} "
                     "(EXPLAIN ANALYZE is not allowed).")
SHOW_MESSAGE = ("SHOW is limited to TABLES, FULL TABLES, COLUMNS, FULL COLUMNS, INDEX, CREATE TABLE, CREATE VIEW, "
                "TABLE STATUS and DATABASES; use SELECT on information_schema for anything else.")
HINT_MESSAGE = "The optimizer hints MAX_EXECUTION_TIME and SET_VAR are not allowed."
SCHEMA_MESSAGE = ("The tab's default schema cannot be used: it does not exist, or the database user of this connection "
                  "may not use it.")

#: Server error codes whose message only talks about the agent's own SQL (names it used, syntax, data it wrote in literals).
SQL_ERRORS = frozenset({1046, 1052, 1054, 1064, 1065, 1066, 1109, 1111, 1140, 1146, 1241, 1242, 1248, 1267, 1292, 1305, 1318, 1582,
                        1583, 1630, 1690})
PRIVILEGE_ERRORS = frozenset({1044, 1095, 1142, 1143, 1227, 1370})
READ_ONLY_ERRORS = frozenset({1290, 1792})
#: ``USE`` refused: no access to the database, unknown database, name too long (MySQL) or invalid.
SCHEMA_ERRORS = frozenset({1044, 1049, 1059, 1102})
#: Server unreachable, login refused, protocol broken: the message would quote the host, port or user.
CONNECTION_ERRORS = frozenset({1040, 1042, 1043, 1045, 1049, 1129, 1130, 2002, 2003, 2005, 2006, 2013, 2026, 2055})
TIMEOUT_ERRORS = frozenset({3024, 1969})  # MySQL max_execution_time, MariaDB max_statement_time

#: What ``SHOW`` may be followed by (first words after it). Everything else (GRANTS, CREATE USER, PROCESSLIST, VARIABLES, STATUS,
#: BINLOG EVENTS, REPLICA STATUS, ...) can reveal credentials, other sessions' SQL or server internals.
SHOW_FORMS = frozenset({
    ("TABLES",), ("DATABASES",), ("SCHEMAS",), ("COLUMNS",), ("FIELDS",), ("INDEX",), ("INDEXES",), ("KEYS",),
    ("FULL", "TABLES"), ("FULL", "COLUMNS"), ("FULL", "FIELDS"), ("CREATE", "TABLE"), ("CREATE", "VIEW"), ("TABLE", "STATUS"),
})
#: Statements whose ANALYZE variant runs the statement; DESCRIBE and DESC are synonyms of EXPLAIN.
EXPLAIN_WORDS = frozenset({"EXPLAIN", "DESCRIBE", "DESC"})
_EXECUTABLE_COMMENT = re.compile(r"/\*[Mm]?!")
_LINE_COMMENT = r"--(?=[\x00-\x20]|\Z)[^\n]*|#[^\n]*"
_COMMENT_OR_SPACE = re.compile(rf"\s+|{_LINE_COMMENT}|/\*(?![!+]|[Mm]!)(?:[^*]|\*(?!/))*\*/")
# Scan comments and quotes together so a quote in a comment cannot hide a later hint, or vice versa.
# Doubled delimiters can be read as two adjacent quoted tokens.
_COMMENT_OR_IDENTIFIER = rf"{_LINE_COMMENT}|/\*.*?(?:\*/|\Z)|`[^`]*`"
_COMMENT_OR_QUOTE = re.compile(_COMMENT_OR_IDENTIFIER + r"|'(?:[^'\\]|\\.)*+(?:'|\Z)", re.DOTALL)
_NO_ESCAPES = re.compile(_COMMENT_OR_IDENTIFIER + r"|'[^']*'", re.DOTALL)
_LIMIT_HINT = re.compile(r"\b(?:MAX_EXECUTION_TIME|SET_VAR)\s*\(", re.IGNORECASE)
_WORD = re.compile(r"[A-Za-z]+(?![\w$])")  # a whole word: ``analyze_me`` is a name, not ANALYZE


def detach(cursor: Any) -> None:
    """Make the cursor forget its connection. ``SSCursor.close()``, which garbage collection runs too, otherwise reads the
    whole rest of an unfinished result from the server; the caller ends such a result by closing the connection."""
    cursor.connection = None


def _skip_filler(sql: str, position: int, parentheses: bool) -> int:
    """Position after whitespace, plain comments and (optionally) opening parentheses."""
    while True:
        match = _COMMENT_OR_SPACE.match(sql, position)
        if match is not None and match.end() > position:
            position = match.end()
        elif parentheses and sql.startswith("(", position):
            position += 1
        else:
            return position


def leading_keywords(sql: str, count: int = 2) -> list[str]:
    """Upper-case first ``count`` words of the statement, after whitespace, plain comments and opening parentheses.

    An executable comment (``/*! ... */``, ``/*M! ... */``) is not skipped, so a statement hidden in one has no keyword.
    """
    position, words = 0, []
    while len(words) < count:
        position = _skip_filler(sql, position, parentheses=not words)
        match = _WORD.match(sql, position)
        if match is None:
            break
        words.append(match.group().upper())
        position = match.end()
    return words


class MySqlEngine(McpEngine):
    engine_id = "mysql"
    connection_types = ("mysql",)
    keywords = ("SELECT", "WITH", "VALUES", "TABLE", "SHOW", "DESCRIBE", "DESC", "EXPLAIN")

    def __init__(self, *, require_read_only_account: bool = True, require_read_statement: bool = True) -> None:
        #: Only tests switch these off, to show what the transaction layer alone does and does not stop.
        self._require_read_only_account = require_read_only_account
        self._require_read_statement = require_read_statement

    # -- connection ------------------------------------------------------------------------------------------------

    def time_limit_statement(self, limits: QueryLimits) -> str:
        return f"SET SESSION max_execution_time = {max(1, round(limits.statement_timeout_seconds * 1000))}"

    def connect(self, plugin: ConnectorPlugin, profile: ConnectionProfile, password: str, limits: QueryLimits) -> Any:
        options = dict(profile.transport_kwargs(plugin))
        io_timeout = max(1, math.ceil(limits.watchdog_seconds)) + IO_TIMEOUT_MARGIN_SECONDS
        options["read_timeout"] = options["write_timeout"] = io_timeout
        connection = plugin.connect(profile.host, profile.port, profile.username, password, profile.database, **options)
        try:
            flags = int(getattr(connection, "client_flag", 0))
            if flags & (CLIENT.MULTI_STATEMENTS | CLIENT.LOCAL_FILES):
                raise RuntimeError("the client allows several statements or local files")
            cursor = connection.cursor()
            cursor.execute("SET SESSION TRANSACTION READ ONLY")
            cursor.execute(self.time_limit_statement(limits))
            cursor.close()
        except Exception:
            plugin.close(connection)
            raise
        return connection

    def finish(self, plugin: ConnectorPlugin, connection: Any) -> None:
        # A result that was not read to its end (row or byte cut, cancel, error) must never be drained: closing the socket
        # stops the server. Only a quiet connection gets a rollback (the call's READ ONLY transaction ends either way).
        result = getattr(connection, "_result", None)
        streaming = bool(getattr(result, "unbuffered_active", True)) if result is not None else False
        if not streaming:
            try:
                connection.rollback()
            except Exception:  # noqa: BLE001 - the session may be broken or killed; closing it ends the transaction anyway
                pass
        plugin.close(connection)
        if streaming:
            # Garbage collection of the abandoned result would try to read the rest from the closed socket.
            result.unbuffered_active = False

    def use_schema(self, connection: Any, schema: str) -> None:
        try:
            connection.select_db(schema)  # sent as a protocol command, never as SQL text
        except pymysql.Error as error:
            if error.args and error.args[0] in SCHEMA_ERRORS:
                raise McpToolError(SCHEMA_MESSAGE) from None
            raise

    # -- run_query -------------------------------------------------------------------------------------------------

    def run_query(self, plugin: ConnectorPlugin, connection: Any, sql: str, max_rows: int,
                  token: CancelToken | None = None) -> dict[str, Any]:
        if self._require_read_statement:
            status = getattr(connection, "server_status", 0)
            self.require_allowed_statement(sql, no_backslash_escapes=bool(status & SERVER_STATUS.SERVER_STATUS_NO_BACKSLASH_ESCAPES))
        if self._require_read_only_account:
            self.require_read_only_account(connection)
            if token is not None:
                token.raise_if_cancelled()
        cursor = connection.cursor()
        drained = False
        try:
            cursor.execute("START TRANSACTION READ ONLY")
            if token is not None:
                token.raise_if_cancelled()
            cursor.execute(sql)
            if cursor.description is None:
                drained = True
                return {"columns": [], "rows": [], "row_count": 0, "truncated": False}
            columns = [{"name": column["name"], "type": column["type"]} for column in plugin.describe_columns(cursor.description)]
            result = collect_rows(cursor.fetchmany, max_rows)
            if not result["truncated"]:
                cursor.close()  # read to the end: nothing left to drain
                drained = True
            return {"columns": columns, **result}
        finally:
            if not drained:
                detach(cursor)

    def keyword_list(self) -> str:
        return ", ".join(self.keywords[:-1]) + " or " + self.keywords[-1]

    def require_allowed_statement(self, sql: str, *, no_backslash_escapes: bool = False) -> None:
        if _EXECUTABLE_COMMENT.search(sql):
            raise McpToolError("Executable comments (/*! or /*M!) are not allowed in run_query.")
        words = leading_keywords(sql, 3)
        if not words or words[0] not in self.keywords or (words[0] in EXPLAIN_WORDS and words[1:2] == ["ANALYZE"]):
            raise McpToolError(STATEMENT_MESSAGE.format(keywords=self.keyword_list()))
        if words[0] == "SHOW" and not any(tuple(words[1:1 + size]) in SHOW_FORMS for size in (1, 2)):
            raise McpToolError(SHOW_MESSAGE)
        if "/*+" in sql:
            # Server status cannot tell us whether ANSI_QUOTES changes how double quotes are escaped.
            if '"' in sql:
                raise McpToolError("Optimizer hints (/*+) cannot be combined with double quotes in run_query.")
            scanner = _NO_ESCAPES if no_backslash_escapes else _COMMENT_OR_QUOTE
            for token in scanner.finditer(sql):
                if sql.startswith("/*+", token.start()) and _LIMIT_HINT.search(sql, token.start(), token.end()):
                    raise McpToolError(HINT_MESSAGE)

    # -- the account ------------------------------------------------------------------------------------------------

    def require_read_only_account(self, connection: Any) -> None:
        """Refuse unless the account's grants (user and roles) are all read-only; refuse as well when they cannot be read."""
        try:
            lines = [parse_grant(text) for text in self.grant_lines(connection)]
        except Exception as error:  # noqa: BLE001 - any failure to read the grants means: refuse
            logger.warning("Cannot verify the account's privileges (%s).", type(error).__name__)
            raise McpToolError(UNVERIFIED_ACCOUNT_MESSAGE) from None
        unsafe = unsafe_privileges(line for line in lines if line is not None)
        if unsafe:
            # Fixed privilege texts only: no account, host or user schema names.
            labels = [name if name in KNOWN_UNSAFE else "an unrecognized privilege" for name in unsafe]
            logger.warning("Queries are disabled; the account has: %s.", ", ".join(labels))
            if WRITE_PRIVILEGES.intersection(unsafe):
                raise McpToolError(READ_ONLY_ACCOUNT_MESSAGE)
            if BROAD_READS.issuperset(unsafe):
                raise McpToolError(BROAD_READ_ACCOUNT_MESSAGE)
            raise McpToolError(DISALLOWED_ACCOUNT_MESSAGE)

    @staticmethod
    def _query(connection: Any, sql: str, limit: int = MAX_GRANT_LINES) -> list[tuple[Any, ...]]:
        cursor = connection.cursor()
        try:
            cursor.execute(sql)
            rows = cursor.fetchmany(limit + 1)
            if len(rows) > limit:
                raise UnreadableGrantError("too many rows")
            cursor.close()
            return rows
        except BaseException:
            detach(cursor)
            raise

    def _show_grants(self, connection: Any, statement: str = "SHOW GRANTS") -> list[str]:
        return [str(row[0]) for row in self._query(connection, statement)]

    def _roles_of(self, grants: Iterable[str]) -> list[Role]:
        roles: list[Role] = []
        for text in grants:
            line = parse_grant(text)
            if line is not None:
                roles.extend(line.roles)
        return roles

    def grant_lines(self, connection: Any) -> list[str]:
        """The account's own grants plus, through ``USING``, those of every role granted to it (active or not)."""
        own = self._show_grants(connection)
        roles = self._roles_of(own)
        mandatory = self._query(connection, "SELECT @@GLOBAL.mandatory_roles")
        roles += [role for role in parse_role_list(str(mandatory[0][0] or "")) if role not in roles]
        if not roles:
            return own
        using = ", ".join(role.quoted() for role in roles)
        return own + self._show_grants(connection, f"SHOW GRANTS FOR CURRENT_USER() USING {using}")

    # -- inspect_schema --------------------------------------------------------------------------------------------

    def inspect_schema(self, connection: Any, schema: str | None, table: str | None) -> dict[str, Any]:
        cursor = connection.cursor()
        if table is not None:
            if schema is None:
                raise McpToolError("Pass schema together with table.")
            return self._columns(cursor, schema, table)
        return self._tables(cursor, schema)

    def _tables(self, cursor: Any, schema: str | None) -> dict[str, Any]:
        placeholders = ", ".join(["%s"] * len(SYSTEM_SCHEMAS))
        cursor.execute("SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES "
                       f"WHERE (TABLE_SCHEMA = %s OR (%s IS NULL AND TABLE_SCHEMA NOT IN ({placeholders}))) "
                       "ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT %s", (schema, schema, *SYSTEM_SCHEMAS, SCHEMA_OBJECTS + 1))
        rows = cursor.fetchall()
        schemas: dict[str, list[dict[str, Any]]] = {}
        for schema_name, name, kind in rows[:SCHEMA_OBJECTS]:
            schemas.setdefault(str(schema_name), []).append({"name": str(name), "kind": self._kind(kind)})
        return {"schemas": [{"name": name, "tables": tables} for name, tables in schemas.items()],
                "object_count": min(len(rows), SCHEMA_OBJECTS), "truncated": len(rows) > SCHEMA_OBJECTS}

    @staticmethod
    def _kind(table_type: Any) -> str:
        return TABLE_KINDS.get(str(table_type).upper(), str(table_type).lower())

    def column_default(self, value: Any, nullable: bool) -> Any:
        return value

    def _columns(self, cursor: Any, schema: str, table: str) -> dict[str, Any]:
        cursor.execute("SELECT TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s", (schema, table))
        kinds = cursor.fetchall()
        cursor.execute("SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS "
                       "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s ORDER BY ORDINAL_POSITION LIMIT %s",
                       (schema, table, TABLE_COLUMNS + 1))
        rows = cursor.fetchall()
        if not rows or not kinds:
            raise McpToolError("Table or view not found, or not readable by this connection.")
        cursor.execute("SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE CONSTRAINT_NAME = 'PRIMARY' "
                       "AND TABLE_SCHEMA = %s AND TABLE_NAME = %s ORDER BY ORDINAL_POSITION", (schema, table))
        primary_key = [str(name) for (name,) in cursor.fetchall()]
        columns = []
        for name, type_name, nullable, default in rows[:TABLE_COLUMNS]:
            is_nullable = str(nullable).upper() == "YES"
            columns.append({"name": str(name), "type": str(type_name), "nullable": is_nullable,
                            "default": self.column_default(default, is_nullable)})
        return {"schema": schema, "table": table, "kind": self._kind(kinds[0][0]), "columns": columns,
                "primary_key": primary_key, "truncated": len(rows) > TABLE_COLUMNS}

    # -- errors ----------------------------------------------------------------------------------------------------

    def log_label(self, error: BaseException) -> str:
        code = error.args[0] if pymysql is not None and isinstance(error, pymysql.Error) and error.args else None
        return f"{type(error).__name__}, {code if isinstance(code, int) else None}"

    def translate_error(self, error: BaseException, cancel_reason: str | None, limits: QueryLimits) -> McpToolError:
        if cancel_reason == "client":
            return McpToolError("The call was cancelled.")

        def timeout(seconds: float) -> McpToolError:
            return McpToolError(f"The call exceeded its time limit of {seconds:g} s and was cancelled.")

        if cancel_reason == "timeout":
            return timeout(limits.watchdog_seconds)
        if pymysql is None or not isinstance(error, pymysql.Error):
            return McpToolError("The database request failed.")
        code = error.args[0] if error.args and isinstance(error.args[0], int) else 0
        if code in TIMEOUT_ERRORS:
            return timeout(limits.statement_timeout_seconds)
        if code in READ_ONLY_ERRORS:
            return McpToolError("The database refused a write: this connection is read-only.")
        if code in PRIVILEGE_ERRORS:
            return McpToolError("The database user of this connection is not allowed to do that.")
        if code in SQL_ERRORS:
            message = str(error.args[1]).strip()[:MESSAGE_CHARS] if len(error.args) > 1 else ""
            hint = f" {STATEMENT_MESSAGE.format(keywords=self.keyword_list())}" if code == 1064 else ""
            return McpToolError(f"The database rejected the SQL ({code}): {message}{hint}".rstrip())
        if code in CONNECTION_ERRORS or isinstance(error, pymysql.InterfaceError):
            return McpToolError("Could not use the database. Check that the server is reachable and that the stored "
                                "credentials for this connection are valid.")
        return McpToolError("The database request failed.")


class MariaDbEngine(MySqlEngine):
    engine_id = "mariadb"
    connection_types = ("mariadb",)
    keywords = ("SELECT", "WITH", "VALUES", "SHOW", "DESCRIBE", "DESC", "EXPLAIN")

    def time_limit_statement(self, limits: QueryLimits) -> str:
        return f"SET SESSION max_statement_time = {max(0.001, limits.statement_timeout_seconds):.3f}"

    def column_default(self, value: Any, nullable: bool) -> Any:
        # MariaDB reports a missing default of a nullable column as the text NULL, and quotes string literals.
        return None if nullable and str(value).upper() == "NULL" else value

    def grant_lines(self, connection: Any) -> list[str]:
        """Own grants, then those of each granted role, read by activating it: MariaDB shows only active roles' privileges.

        No role is active for the first ``SHOW GRANTS``, so its lines are the login's own and every role in it is directly granted
        (an active default role would add its nested roles, which the login cannot ``SET``). Nested roles are included in what
        ``SHOW GRANTS`` shows while their parent is active. The session's own active role is restored afterwards, so the query
        runs with the roles the login gave it."""
        initial = self._query(connection, "SELECT CURRENT_ROLE()")[0][0]
        changed = False
        try:
            if initial:
                changed = True
                self._query(connection, "SET ROLE NONE")
            lines = self._show_grants(connection)
            for role in self._roles_of(lines):
                changed = True
                self._query(connection, f"SET ROLE {role.quoted()}")
                lines += self._show_grants(connection)
        finally:
            if changed:
                self._query(connection, f"SET ROLE {Role(str(initial)).quoted()}" if initial else "SET ROLE NONE")
        return lines
