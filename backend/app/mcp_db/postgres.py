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

"""PostgreSQL engine of the assistant database tools.

Read-only is enforced by the database, never by inspecting the SQL: the session starts with
``default_transaction_read_only=on``, every call runs in a ``READ ONLY`` transaction, and the user's SQL goes through a
server-side cursor (``DECLARE ... CURSOR``), which PostgreSQL only accepts for one SELECT/VALUES style statement. The
session setting alone is not a boundary. Check the login and its roles before opening the cursor.
"""

from __future__ import annotations

import logging
from typing import Any
from uuid import uuid4

from app.database.connection_store import ConnectionProfile
from app.mcp_db.cancel import CancelToken
from app.mcp_db.engine import McpEngine
from app.mcp_db.errors import McpToolError
from app.mcp_db.limits import SCHEMA_OBJECTS, TABLE_COLUMNS, QueryLimits
from app.mcp_db.results import collect_rows
from app.plugins.base import ConnectorPlugin
from app.plugins.pgwire import psycopg

logger = logging.getLogger(__name__)

APPLICATION_NAME = "sqlstudio2-mcp"
SYSTEM_SCHEMAS = ("pg_catalog", "information_schema", "pg_toast")
RELATION_KINDS = {"r": "table", "p": "table", "v": "view", "m": "materialized view", "f": "foreign table"}
#: SQLSTATE classes whose server message only talks about the agent's own SQL: syntax, undefined names, data errors.
SQL_ERROR_CLASSES = ("42", "22", "21", "0A", "25")
MESSAGE_CHARS = 200

UNVERIFIED_ACCOUNT_MESSAGE = ("Cannot verify that this connection's database user is read-only, so queries are disabled. "
                              "Share a read-only user to enable them.")
ROLE_REFUSALS = {
    "privileged": "This connection's database user has elevated privileges. Share a restricted read-only user to enable queries.",
    "write": "This connection's database user can modify data. Share a read-only user to enable queries.",
    "dblink": "This connection's database user can execute dblink functions. Revoke that access to enable queries.",
}

# MEMBER includes indirect and NOINHERIT memberships. Include an already active role too. Qualify even
# operators and types so a schema before pg_catalog cannot change the verdict. Never change search_path.
# TRUE = ANY retains NULL for a vanished object unless another object gives a definite violation.
# Each check produces one result. Only the final verdict crosses the wire.
ROLE_CHECK_SQL = """
WITH roles AS (
    SELECT oid, rolname, rolsuper, rolcreaterole, rolreplication, rolbypassrls
    FROM pg_catalog.pg_roles
    WHERE pg_catalog.pg_has_role(SESSION_USER, oid, 'MEMBER')
       OR rolname OPERATOR(pg_catalog.=) CURRENT_USER
), checks AS (
    SELECT 'privileged' AS reason, TRUE OPERATOR(pg_catalog.=) ANY (
        SELECT pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE')
        FROM pg_catalog.pg_proc p
        CROSS JOIN roles r
        WHERE p.pronamespace OPERATOR(pg_catalog.=) 'pg_catalog'::pg_catalog.regnamespace
          AND (p.proname OPERATOR(pg_catalog.=) ANY (ARRAY[
                   'pg_read_file', 'pg_read_binary_file', 'pg_stat_file', 'lo_import', 'lo_export',
                   'pg_ls_dir', 'pg_ls_logdir', 'pg_ls_waldir', 'pg_ls_archive_statusdir', 'pg_ls_tmpdir',
                   'pg_ls_logicalsnapdir', 'pg_ls_logicalmapdir', 'pg_ls_replslotdir',
                   'pg_file_write', 'pg_file_unlink', 'pg_file_sync'
               ]::pg_catalog.name[])
               -- adminpack's PUBLIC two-argument wrapper requires EXECUTE on this overload.
               OR (p.proname OPERATOR(pg_catalog.=) 'pg_file_rename' AND p.pronargs OPERATOR(pg_catalog.=) 3))
    ) AS violation
    UNION ALL
    SELECT 'dblink', TRUE OPERATOR(pg_catalog.=) ANY (
        SELECT pg_catalog.has_function_privilege(r.oid, d.objid, 'EXECUTE')
        FROM pg_catalog.pg_extension e
        JOIN pg_catalog.pg_depend d ON d.refobjid OPERATOR(pg_catalog.=) e.oid
        CROSS JOIN roles r
        WHERE e.extname OPERATOR(pg_catalog.=) 'dblink'
          AND d.refclassid OPERATOR(pg_catalog.=) 'pg_catalog.pg_extension'::pg_catalog.regclass
          AND d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass
          AND d.deptype OPERATOR(pg_catalog.=) 'e'
    )
    UNION ALL
    SELECT 'write', TRUE OPERATOR(pg_catalog.=) ANY (
        SELECT c.relowner OPERATOR(pg_catalog.=) r.oid
               OR pg_catalog.has_table_privilege(r.oid, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE')
               OR pg_catalog.has_any_column_privilege(r.oid, c.oid, 'INSERT,UPDATE')
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
        CROSS JOIN roles r
        WHERE c.relkind OPERATOR(pg_catalog.=) ANY (ARRAY['r','p','v','f']::pg_catalog."char"[])
          AND c.relpersistence OPERATOR(pg_catalog.<>) 't'
          AND n.nspname OPERATOR(pg_catalog.<>) ALL (ARRAY['pg_catalog','information_schema','pg_toast']::pg_catalog.name[])
    )
)
SELECT CASE
    WHEN NOT EXISTS (SELECT FROM roles WHERE rolname OPERATOR(pg_catalog.=) SESSION_USER)
      OR NOT EXISTS (SELECT FROM roles WHERE rolname OPERATOR(pg_catalog.=) CURRENT_USER) THEN NULL
    WHEN EXISTS (
        SELECT FROM roles
        WHERE rolsuper OR rolcreaterole OR rolreplication OR rolbypassrls
           OR rolname OPERATOR(pg_catalog.=) ANY (ARRAY[
               'pg_read_server_files', 'pg_write_server_files', 'pg_execute_server_program',
               'pg_write_all_data', 'pg_read_all_data', 'pg_signal_backend', 'pg_monitor', 'pg_read_all_stats',
               'pg_read_all_settings'
           ]::pg_catalog.name[])
    ) THEN 'privileged'
    -- If there are only unknowns and no definite violation, the scalar subquery returns NULL.
    WHEN EXISTS (SELECT FROM checks WHERE violation IS NOT FALSE)
        THEN (SELECT reason FROM checks WHERE violation LIMIT 1)
    ELSE 'ok'
END
"""

# A relation is listed only when the login may read it, as information_schema does (which lacks materialized views).
_READABLE = "(has_table_privilege(c.oid, 'SELECT') OR has_any_column_privilege(c.oid, 'SELECT'))"
_KINDS = "c.relkind = ANY(%s::\"char\"[])"

# Partitions are left out of the listing (a time-series table can have thousands) and counted on their parent instead; they
# stay reachable by schema and table name.
TABLES_SQL = f"""
SELECT n.nspname, c.relname, c.relkind,
       CASE WHEN c.relkind = 'p' THEN (SELECT count(*) FROM pg_inherits i WHERE i.inhparent = c.oid) END
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE {_KINDS} AND {_READABLE} AND NOT c.relispartition
  AND (n.nspname = %s OR (%s::text IS NULL AND n.nspname <> ALL(%s) AND n.nspname NOT LIKE 'pg\\_temp\\_%%'
                          AND n.nspname NOT LIKE 'pg\\_toast\\_temp\\_%%'))
ORDER BY n.nspname, c.relname
LIMIT %s
"""

COLUMNS_SQL = f"""
SELECT a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, pg_get_expr(d.adbin, d.adrelid), c.relkind
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE n.nspname = %s AND c.relname = %s AND {_KINDS} AND {_READABLE}
  AND (has_table_privilege(c.oid, 'SELECT') OR has_column_privilege(c.oid, a.attnum, 'SELECT'))
  AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum
LIMIT %s
"""

PRIMARY_KEY_SQL = """
SELECT array_agg(a.attname::text ORDER BY k.position)
FROM pg_index i
JOIN pg_class c ON c.oid = i.indrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, position) ON k.position <= i.indnkeyatts
JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
WHERE i.indisprimary AND n.nspname = %s AND c.relname = %s
HAVING bool_and(has_column_privilege(c.oid, a.attnum, 'SELECT'))
"""


class PostgresEngine(McpEngine):
    engine_id = "postgresql"
    connection_types = ("postgresql", "postgres")

    def connect(self, plugin: ConnectorPlugin, profile: ConnectionProfile, password: str, limits: QueryLimits) -> Any:
        options = dict(profile.transport_kwargs(plugin))
        flags = f"-c default_transaction_read_only=on -c statement_timeout={max(1, round(limits.statement_timeout_seconds * 1000))}"
        existing = options.get("options")
        options["options"] = f"{existing} {flags}" if isinstance(existing, str) and existing else flags
        options["application_name"] = APPLICATION_NAME
        connection = plugin.connect(profile.host, profile.port, profile.username, password, profile.database, **options)
        try:
            # The plugin connects in autocommit mode. Leave it: psycopg then opens every transaction as READ ONLY.
            connection.autocommit = False
            connection.read_only = True
        except Exception:
            plugin.close(connection)
            raise
        return connection

    def run_query(self, plugin: ConnectorPlugin, connection: Any, sql: str, max_rows: int,
                  token: CancelToken | None = None) -> dict[str, Any]:
        if token is not None:
            token.raise_if_cancelled()
        self._check_roles(connection, token)
        # A named cursor sends DECLARE through the extended protocol, so a second statement is a syntax error.
        with connection.cursor(name=f"mcp_{uuid4().hex}") as cursor:
            if token is not None:
                token.raise_if_cancelled()
            cursor.execute(sql)
            columns = [{"name": column["name"], "type": column["type"]} for column in plugin.describe_columns(cursor.description)]
            result = collect_rows(cursor.fetchmany, max_rows)
        return {"columns": columns, **result}

    @staticmethod
    def _check_roles(connection: Any, token: CancelToken | None) -> None:
        try:
            with connection.cursor() as cursor:
                cursor.execute(ROLE_CHECK_SQL)
                rows = cursor.fetchall()
        except Exception as error:  # Catalog diagnostics must never be shown as user SQL errors.
            if (token is not None and token.reason) or (psycopg is not None and isinstance(error, psycopg.errors.QueryCanceled)):
                raise  # Let the service translate cancellation and statement timeouts.
            logger.warning("Cannot verify the role's privileges (%s).", type(error).__name__)
            raise McpToolError(UNVERIFIED_ACCOUNT_MESSAGE) from None
        if rows == [("ok",)]:
            return
        match rows:
            case [(str(verdict),)]:
                raise McpToolError(ROLE_REFUSALS.get(verdict, UNVERIFIED_ACCOUNT_MESSAGE))
            case _:
                raise McpToolError(UNVERIFIED_ACCOUNT_MESSAGE)

    def inspect_schema(self, connection: Any, schema: str | None, table: str | None) -> dict[str, Any]:
        with connection.cursor() as cursor:
            if table is not None:
                if schema is None:
                    raise McpToolError("Pass schema together with table.")
                return self._columns(cursor, schema, table)
            return self._tables(cursor, schema)

    @staticmethod
    def _tables(cursor: Any, schema: str | None) -> dict[str, Any]:
        cursor.execute(TABLES_SQL, (list(RELATION_KINDS), schema, schema, list(SYSTEM_SCHEMAS), SCHEMA_OBJECTS + 1))
        rows = cursor.fetchall()
        truncated = len(rows) > SCHEMA_OBJECTS
        schemas: dict[str, list[dict[str, Any]]] = {}
        for schema_name, name, kind, partitions in rows[:SCHEMA_OBJECTS]:
            entry: dict[str, Any] = {"name": name, "kind": RELATION_KINDS[kind]}
            if kind == "p":
                entry["partitions"] = partitions
            schemas.setdefault(schema_name, []).append(entry)
        return {"schemas": [{"name": name, "tables": tables} for name, tables in schemas.items()],
                "object_count": min(len(rows), SCHEMA_OBJECTS), "truncated": truncated}

    @staticmethod
    def _columns(cursor: Any, schema: str, table: str) -> dict[str, Any]:
        cursor.execute(COLUMNS_SQL, (schema, table, list(RELATION_KINDS), TABLE_COLUMNS + 1))
        rows = cursor.fetchall()
        if not rows:
            raise McpToolError("Table or view not found, or not readable by this connection.")
        cursor.execute(PRIMARY_KEY_SQL, (schema, table))
        key = cursor.fetchone()
        return {"schema": schema, "table": table, "kind": RELATION_KINDS[rows[0][4]],
                "columns": [{"name": name, "type": type_name, "nullable": nullable, "default": default}
                            for name, type_name, nullable, default, _ in rows[:TABLE_COLUMNS]],
                "primary_key": key[0] if key else [], "truncated": len(rows) > TABLE_COLUMNS}

    def translate_error(self, error: BaseException, cancel_reason: str | None, limits: QueryLimits) -> McpToolError:
        if cancel_reason == "client":
            return McpToolError("The call was cancelled.")

        def timeout(seconds: float) -> McpToolError:
            return McpToolError(f"The call exceeded its time limit of {seconds:g} s and was cancelled.")

        if cancel_reason == "timeout":
            return timeout(limits.watchdog_seconds)
        if psycopg is None or not isinstance(error, psycopg.Error):
            return McpToolError("The database request failed.")
        if isinstance(error, psycopg.errors.QueryCanceled):
            return timeout(limits.statement_timeout_seconds)
        sqlstate = error.sqlstate or ""
        if isinstance(error, psycopg.errors.ReadOnlySqlTransaction):
            return McpToolError("The database refused a write: this connection is read-only.")
        if isinstance(error, psycopg.errors.InsufficientPrivilege):
            return McpToolError("The database role of this connection is not allowed to do that.")
        if sqlstate.startswith(SQL_ERROR_CLASSES):
            message = (getattr(error.diag, "message_primary", None) or "").strip()[:MESSAGE_CHARS]
            hint = " run_query takes one SELECT, VALUES or WITH ... SELECT statement." if sqlstate == "42601" else ""
            return McpToolError(f"The database rejected the SQL ({sqlstate}): {message}{hint}".rstrip())
        if isinstance(error, (psycopg.OperationalError, psycopg.InterfaceError)):
            return McpToolError("Could not use the database. Check that the server is reachable and that the stored "
                                "credentials for this connection are valid.")
        return McpToolError("The database request failed.")

    def finish(self, plugin: ConnectorPlugin, connection: Any) -> None:
        try:
            connection.rollback()
        except Exception:  # noqa: BLE001 - the session may be broken or cancelled; closing it ends the transaction anyway
            pass
        plugin.close(connection)
