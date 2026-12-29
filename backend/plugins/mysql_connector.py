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


"""MySQL / MariaDB connector plugin backed by PyMySQL."""

import ssl
import shutil
from app.plugins.administration import AdministrationPage, AdministrationTable, Metric
from typing import Any

from app.plugins.parameters import CONNECT_TIMEOUT, Parameter

from app.plugins.tls import VerifiedTLS
from app.plugins.base import (ConnectorPlugin, MetadataPage, MetadataRequest, TimeSeriesQuerySpec, is_read_only_statement, like_pattern,
                              privilege_check, strip_statement)
from app.plugins.mysql_designer import MySqlDesigner

try:
    import pymysql
    from pymysql.constants import FIELD_TYPE
    from pymysql.cursors import Cursor, SSCursor
except ImportError as error:  # pragma: no cover - depends on the environment
    pymysql = None
    DRIVER_ERROR = str(error)
    FIELD_NAMES: dict[int, str] = {}
else:
    DRIVER_ERROR = ""
    FIELD_NAMES = {value: name for name, value in vars(FIELD_TYPE).items() if isinstance(value, int)}

KILL_TIMEOUT_SECONDS = 5

KINDS = {
    "TIMESTAMP": "timestamp", "DATETIME": "timestamp", "DATE": "date", "NEWDATE": "date", "TIME": "time", "YEAR": "number",
    "TINY": "number", "SHORT": "number", "INT24": "number", "LONG": "number", "LONGLONG": "number", "FLOAT": "number",
    "DOUBLE": "number", "DECIMAL": "number", "NEWDECIMAL": "number", "BIT": "binary", "VARCHAR": "string",
    "VAR_STRING": "string", "STRING": "string", "ENUM": "string", "SET": "string", "JSON": "string", "BLOB": "string",
    "TINY_BLOB": "string", "MEDIUM_BLOB": "string", "LONG_BLOB": "string", "GEOMETRY": "other", "NULL": "other",
}


#: Privilege errors: database, table, column, global privilege and routine access denied.
_SYSTEM_SCHEMAS = frozenset({"mysql", "information_schema", "performance_schema", "sys"})
ACCESS_DENIED = {1044, 1045, 1142, 1143, 1227, 1370}
#: The server went away or the connection broke.
CONNECTION_LOST = {2006, 2013, 2055}

# INFORMATION_SCHEMA filters by privilege on its own, so nothing here hides system schemas. Every value is a driver
# parameter; LIKE patterns escape their wildcards (see like_pattern). Paged levels fetch one extra row to detect more.
_LIST_QUERIES: dict[str, str] = {
    "schemas": "SELECT SCHEMA_NAME AS name, DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation "
               "FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME LIKE %s ESCAPE '!' ORDER BY SCHEMA_NAME LIMIT %s OFFSET %s",
    # MariaDB reports system-versioned tables with their own type.
    "tables": "SELECT TABLE_NAME AS name, ENGINE AS engine, TABLE_ROWS AS estimatedRows, TABLE_COMMENT AS comment "
              "FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = %s AND TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED') "
              "AND TABLE_NAME LIKE %s ESCAPE '!' ORDER BY TABLE_NAME LIMIT %s OFFSET %s",
    "views": "SELECT TABLE_NAME AS name, TABLE_COMMENT AS comment FROM INFORMATION_SCHEMA.TABLES "
             "WHERE TABLE_SCHEMA = %s AND TABLE_TYPE = 'VIEW' AND TABLE_NAME LIKE %s ESCAPE '!' ORDER BY TABLE_NAME LIMIT %s OFFSET %s",
    "procedures": "SELECT ROUTINE_NAME AS name, ROUTINE_COMMENT AS comment FROM INFORMATION_SCHEMA.ROUTINES "
                  "WHERE ROUTINE_SCHEMA = %s AND ROUTINE_TYPE = 'PROCEDURE' AND ROUTINE_NAME LIKE %s ESCAPE '!' "
                  "ORDER BY ROUTINE_NAME LIMIT %s OFFSET %s",
    "functions": "SELECT ROUTINE_NAME AS name, DTD_IDENTIFIER AS returns, ROUTINE_COMMENT AS comment FROM INFORMATION_SCHEMA.ROUTINES "
                 "WHERE ROUTINE_SCHEMA = %s AND ROUTINE_TYPE = 'FUNCTION' AND ROUTINE_NAME LIKE %s ESCAPE '!' "
                 "ORDER BY ROUTINE_NAME LIMIT %s OFFSET %s",
    "columns": "SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS columnKey, "
               "COLUMN_DEFAULT AS defaultValue, EXTRA AS extra, COLUMN_COMMENT AS comment FROM INFORMATION_SCHEMA.COLUMNS "
               "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s AND COLUMN_NAME LIKE %s ESCAPE '!' "
               "ORDER BY ORDINAL_POSITION LIMIT %s OFFSET %s",
}
# Table children that need several rows per item are read whole (a table has few) and grouped here.
_INDEX_QUERY = ("SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, INDEX_TYPE AS indexType, COLUMN_NAME AS columnName "
                "FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s ORDER BY INDEX_NAME, SEQ_IN_INDEX")
_FOREIGN_KEY_QUERY = ("SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS columnName, k.REFERENCED_TABLE_SCHEMA AS referencedSchema, "
                      "k.REFERENCED_TABLE_NAME AS referencedTable, k.REFERENCED_COLUMN_NAME AS referencedColumn, "
                      "r.UPDATE_RULE AS onUpdate, r.DELETE_RULE AS onDelete "
                      "FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS r "
                      "ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME "
                      "WHERE k.TABLE_SCHEMA = %s AND k.TABLE_NAME = %s AND k.REFERENCED_TABLE_NAME IS NOT NULL "
                      "ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION")
_TRIGGER_QUERY = ("SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event "
                  "FROM INFORMATION_SCHEMA.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = %s AND EVENT_OBJECT_TABLE = %s ORDER BY TRIGGER_NAME")


def _text(value: Any) -> Any:
    # Some servers return INFORMATION_SCHEMA text as bytes.
    return value.decode("utf-8", "replace") if isinstance(value, (bytes, bytearray)) else value


def _fetch(connection: Any, sql: str, params: tuple[Any, ...]) -> list[dict[str, Any]]:
    # A buffered cursor: the session's default streaming cursor would leave unread rows on a shared connection.
    with connection.cursor(Cursor) as cursor:
        cursor.execute(sql, params)
        names = [column[0] for column in cursor.description or ()]
        return [{name: _text(value) for name, value in zip(names, row)} for row in cursor.fetchall()]


def _rows(connection: Any, sql: str, params: tuple[Any, ...]) -> list[tuple[Any, ...]]:
    with connection.cursor(Cursor) as cursor:
        cursor.execute(sql, params)
        return [tuple(_text(value) for value in row) for row in cursor.fetchall()]


def _grouped(rows: list[dict[str, Any]], keep: tuple[str, ...], many: tuple[str, ...]) -> list[dict[str, Any]]:
    """Merge consecutive rows of one index or key: ``keep`` fields from the first row, ``many`` fields collected in lists."""
    items: dict[str, dict[str, Any]] = {}
    for row in rows:
        item = items.setdefault(row["name"], {"name": row["name"], **{key: row[key] for key in keep}, **{key + "s": [] for key in many}})
        for key in many:
            if row[key] is not None:
                item[key + "s"].append(row[key])
    return list(items.values())


def _page(items: list[dict[str, Any]], request: MetadataRequest) -> MetadataPage:
    return MetadataPage(items=items[:request.limit], has_more=len(items) > request.limit)


def quote(identifier: str) -> str:
    return "`" + identifier.replace("`", "``") + "`"


def literal(value: str) -> str:
    return "'" + value.replace("\\", "\\\\").replace("'", "''") + "'"


INSPECTION_PAGES = {
    "statement-histogram": (
        ("Bucket end (ps)", "Statements"),
        "SELECT BUCKET_TIMER_HIGH, COUNT_BUCKET FROM performance_schema.events_statements_histogram_global "
        "ORDER BY BUCKET_NUMBER LIMIT 501",
        "Global statement times. Percentiles show the upper bound of the matching server bucket.",
    ),
    "thread-memory": (
        ("Thread ID", "Current count", "Current bytes", "Total allocated bytes"),
        "SELECT THREAD_ID, SUM(CURRENT_COUNT_USED), SUM(CURRENT_NUMBER_OF_BYTES_USED), "
        "SUM(SUM_NUMBER_OF_BYTES_ALLOC) FROM performance_schema.memory_summary_by_thread_by_event_name "
        "GROUP BY THREAD_ID ORDER BY SUM(CURRENT_NUMBER_OF_BYTES_USED) DESC LIMIT 201",
        "Instrumented allocations by thread, ranked by current memory usage.",
    ),
    "io-waits": (
        ("I/O event", "Operations", "Total wait (ms)", "Average wait (ms)"),
        "SELECT EVENT_NAME, COUNT_STAR, ROUND(SUM_TIMER_WAIT / 1e9, 2), ROUND(AVG_TIMER_WAIT / 1e9, 2) "
        "FROM performance_schema.events_waits_summary_global_by_event_name WHERE EVENT_NAME LIKE 'wait/io/%' AND COUNT_STAR > 0 "
        "ORDER BY SUM_TIMER_WAIT DESC LIMIT 201",
        "Instrumented I/O events ranked by cumulative wait time.",
    ),
    "table-io": (
        ("Schema", "Table", "Reads", "Writes", "Total latency (ms)"),
        "SELECT OBJECT_SCHEMA, OBJECT_NAME, COUNT_READ, COUNT_WRITE, ROUND(SUM_TIMER_WAIT / 1e9, 2) "
        "FROM performance_schema.table_io_waits_summary_by_table WHERE COUNT_STAR > 0 ORDER BY SUM_TIMER_WAIT DESC LIMIT 201",
        "Table I/O measured since the counters were last reset.",
    ),
    "general-log": (
        ("Timestamp", "Account", "Thread", "Command", "Statement"),
        "SELECT event_time, user_host, thread_id, command_type, LEFT(CONVERT(argument USING utf8mb4), 2048) "
        "FROM mysql.general_log ORDER BY event_time DESC LIMIT 201",
        "Recent general log table entries.",
    ),
    "slow-log": (
        ("Timestamp", "Account", "Duration", "Rows examined", "Statement"),
        "SELECT start_time, user_host, query_time, rows_examined, LEFT(CONVERT(sql_text USING utf8mb4), 2048) "
        "FROM mysql.slow_log ORDER BY start_time DESC LIMIT 201",
        "Recent slow query log table entries.",
    ),
    "performance-reports": (
        ("Schema", "Statement pattern", "Executions", "Total latency (ms)", "Average latency (ms)", "Rows examined"),
        "SELECT SCHEMA_NAME, LEFT(DIGEST_TEXT, 1024), COUNT_STAR, ROUND(SUM_TIMER_WAIT / 1e9, 2), "
        "ROUND(AVG_TIMER_WAIT / 1e9, 2), SUM_ROWS_EXAMINED FROM performance_schema.events_statements_summary_by_digest "
        "WHERE DIGEST IS NOT NULL ORDER BY SUM_TIMER_WAIT DESC LIMIT 201",
        "Statement digests ranked by total measured latency. Collection depends on Performance Schema instrumentation.",
    ),
    "server-logs": (
        ("Timestamp", "Priority", "Subsystem", "Error code", "Message"),
        "SELECT LOGGED, PRIO, SUBSYSTEM, ERROR_CODE, LEFT(DATA, 2048) FROM performance_schema.error_log ORDER BY LOGGED DESC LIMIT 201",
        "Most recent entries from the server's SQL-accessible error log.",
    ),
    "options-file": (
        ("File on server", "Option", "Effective value", "Source"),
        "SELECT i.VARIABLE_PATH, i.VARIABLE_NAME, LEFT(v.VARIABLE_VALUE, 1024), i.VARIABLE_SOURCE "
        "FROM performance_schema.variables_info i LEFT JOIN performance_schema.global_variables v USING (VARIABLE_NAME) "
        "WHERE i.VARIABLE_PATH IS NOT NULL AND i.VARIABLE_PATH <> '' ORDER BY i.VARIABLE_PATH, i.VARIABLE_NAME LIMIT 201",
        "Effective settings with a configuration file path reported by MySQL. Paths refer to the database host.",
    ),
}


class MySqlAdministration:
    pages = (
        AdministrationPage("server-status", "Server Status", "Management", "server"),
        AdministrationPage("client-connections", "Client Connections", "Management", "table"),
        AdministrationPage("users-privileges", "Users and Privileges", "Management", "table"),
        AdministrationPage("status-variables", "Status and System Variables", "Management", "variables"),
        AdministrationPage("data-export", "Data Export", "Management", "export"),
        AdministrationPage("data-import", "Data Import/Restore", "Management", "restore"),
        AdministrationPage("server-logs", "Server Logs", "Instance", "table",
                           (("server-logs", "Error log"), ("general-log", "General log"), ("slow-log", "Slow queries"))),
        AdministrationPage("options-file", "Options File", "Instance", "table"),
        AdministrationPage("dashboard", "Dashboard", "Performance", "dashboard"),
        AdministrationPage("performance-reports", "Performance Reports", "Performance", "table",
                           (("performance-reports", "Statement latency"), ("statement-histogram", "Statement Histogram"),
                            ("thread-memory", "Memory"), ("io-waits", "I/O waits"), ("table-io", "Table I/O"))),
        AdministrationPage("performance-schema", "Performance Schema Setup", "Performance", "instrumentation"),
    )

    def configure_instrumentation(self, connection: Any, action: str) -> None:
        with connection.cursor(Cursor) as cursor:
            if action in {"enable", "disable"}:
                value = "YES" if action == "enable" else "NO"
                cursor.execute("UPDATE performance_schema.setup_instruments SET ENABLED=%s, TIMED=%s", (value, value))
                cursor.execute("UPDATE performance_schema.setup_consumers SET ENABLED=%s", (value,))
            elif action == "reset":
                cursor.execute("CALL sys.ps_setup_reset_to_default(FALSE)")
            elif action == "clear":
                for event in ("statements", "stages", "waits", "transactions"):
                    for suffix in ("history", "history_long"):
                        cursor.execute(f"TRUNCATE TABLE performance_schema.events_{event}_{suffix}")
            else:
                raise ValueError("Unknown instrumentation action.")

    def _client_connections(self, connection: Any) -> AdministrationTable:
        limit = 200
        columns = "ID, USER, HOST, DB, COMMAND, TIME, STATE"
        with connection.cursor(Cursor) as cursor:
            cursor.execute("SELECT @@performance_schema")
            source = "information_schema.processlist"
            if cursor.fetchone()[0]:
                source = "performance_schema.processlist"
            try:
                cursor.execute(f"SELECT {columns} FROM {source} ORDER BY ID LIMIT %s", (limit + 1,))
            except pymysql.Error as error:
                # Older servers and restricted accounts may only expose the information schema list.
                if source != "performance_schema.processlist" or error.args[0] not in {1044, 1142, 1146}:
                    raise
                cursor.execute(f"SELECT {columns} FROM information_schema.processlist ORDER BY ID LIMIT %s", (limit + 1,))
            sample = cursor.fetchmany(limit + 1)
        return AdministrationTable(
            ("ID", "User", "Host", "Database", "Command", "Time (seconds)", "State"),
            [[_text(value) for value in row] for row in sample[:limit]],
            "Sessions visible to this account. The PROCESS privilege allows visibility across users.",
            len(sample) > limit,
        )

    def read(self, connection: Any, page_id: str) -> list[Metric] | AdministrationTable:
        if page_id == "users-privileges":
            with connection.cursor(Cursor) as cursor:
                cursor.execute("SELECT CURRENT_USER()")
                account = _text(cursor.fetchone()[0])
                cursor.execute("SHOW GRANTS")
                rows = cursor.fetchmany(501)
            return AdministrationTable(("Account", "Grant"), [[account, _text(r[0])] for r in rows[:500]],
                                       "Grants and role assignments for the authenticated account.", len(rows) > 500)
        if page_id in INSPECTION_PAGES:
            columns, query, scope = INSPECTION_PAGES[page_id]
            limit = 500 if page_id == "statement-histogram" else 200
            with connection.cursor() as cursor:
                try:
                    if page_id in {"general-log", "slow-log"}:
                        cursor.execute("SELECT @@GLOBAL.log_output, @@GLOBAL.general_log, @@GLOBAL.slow_query_log")
                        output, general, slow = cursor.fetchone()
                        if "TABLE" not in str(_text(output)).split(",") or not (general if page_id == "general-log" else slow):
                            scope += " MySQL is not currently writing new entries to this log table."
                    if page_id in {"performance-reports", "io-waits", "table-io", "statement-histogram", "thread-memory"}:
                        cursor.execute("SELECT @@performance_schema")
                        if not cursor.fetchone()[0]:
                            return AdministrationTable(columns, [], "Performance Schema is disabled on this server.", False)
                    cursor.execute(query)
                    rows = cursor.fetchmany(limit + 1)
                except pymysql.Error as error:
                    if error.args[0] not in {1054, 1109, 1146}:
                        raise
                    return AdministrationTable(columns, [], "This MySQL version does not expose this information through SQL.", False)
            return AdministrationTable(columns, [[None if v is None else str(_text(v)) for v in row] for row in rows[:limit]],
                                       scope, len(rows) > limit)
        if page_id == "data-import":
            with connection.cursor() as cursor:
                cursor.execute("SHOW DATABASES")
                schemas = cursor.fetchmany(501)
            return AdministrationTable(("Schema",), [[_text(r[0])] for r in schemas[:500]],
                                       "" if shutil.which("mysql") else "Install the MySQL command-line client on the API host to restore a dump.",
                                       len(schemas) > 500)
        if page_id == "client-connections":
            return self._client_connections(connection)
        if page_id == "status-variables":
            rows = []
            truncated = False
            with connection.cursor() as cursor:
                for scope in ("GLOBAL", "SESSION"):
                    for kind in ("STATUS", "VARIABLES"):
                        cursor.execute(f"SHOW {scope} {kind}")
                        batch = cursor.fetchmany(2049)
                        truncated |= len(batch) > 2048
                        rows.extend([scope, kind, _text(k), _text(v)] for k, v in batch[:2048])
            return AdministrationTable(("Scope", "Type", "Name", "Value"), rows, "", truncated)
        if page_id == "performance-schema":
            with connection.cursor() as cursor:
                cursor.execute("SELECT @@performance_schema")
                if not cursor.fetchone()[0]:
                    return AdministrationTable(("Type", "Name", "Enabled"), [], "Disabled on this server", False)
                cursor.execute("SELECT 'Consumer', NAME, ENABLED FROM performance_schema.setup_consumers "
                               "UNION ALL SELECT 'Instrument', NAME, ENABLED FROM performance_schema.setup_instruments "
                               "ORDER BY 1, 2 LIMIT 4097")
                rows = cursor.fetchmany(4097)
            return AdministrationTable(("Type", "Name", "Enabled"),
                                       [[_text(v) for v in row] for row in rows[:4096]], "Enabled on this server", len(rows) > 4096)
        if page_id == "data-export":
            with connection.cursor() as cursor:
                cursor.execute("SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM information_schema.tables "
                               "WHERE TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys') "
                               "ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT 5001")
                rows = cursor.fetchmany(5001)
            requirement = "" if shutil.which("mysqldump") else "SQL and project exports require mysqldump on the API host's PATH."
            return AdministrationTable(("Schema", "Object", "Type"), [[_text(v) for v in row] for row in rows[:5000]], requirement, len(rows) > 5000)
        if page_id not in {"server-status", "dashboard"}:
            raise ValueError("Unknown administration page.")
        metrics = []
        variables = (
            ("version", "Server version", ""), ("hostname", "Hostname", ""), ("port", "Port", ""),
            ("socket", "Socket", ""), ("version_comment", "Edition", ""), ("version_compile_os", "Compiled for", ""),
            ("version_compile_machine", "Architecture", ""), ("basedir", "Base directory", ""),
            ("datadir", "Data directory", ""), ("plugin_dir", "Plugins directory", ""),
            ("tmpdir", "Temporary directory", ""), ("performance_schema", "Performance Schema", ""),
            ("log_bin", "Binary logging", ""), ("event_scheduler", "Event scheduler", ""),
            ("tls_version", "TLS protocols", ""), ("innodb_doublewrite", "Doublewrite buffer", ""),
            ("max_connections", "Connection limit", ""),
        )
        counters = (
            ("uptime", "Uptime", "seconds"), ("threads_connected", "Connected threads", "threads"),
            ("bytes_received", "Incoming bytes", "bytes"), ("bytes_sent", "Outgoing bytes", "bytes"),
            ("com_select", "Selects", "statements"), ("com_insert", "Inserts", "statements"),
            ("com_update", "Updates", "statements"), ("com_delete", "Deletes", "statements"),
            ("innodb_data_reads", "Disk reads", "reads"), ("innodb_data_writes", "Disk writes", "writes"),
            ("innodb_buffer_pool_pages_total", "Buffer pool pages", "pages"),
            ("innodb_buffer_pool_pages_free", "Free buffer pages", "pages"),
            ("table_open_cache_hits", "Table cache hits", "hits"), ("table_open_cache_misses", "Table cache misses", "misses"),
            ("innodb_os_log_written", "Redo log bytes", "bytes"),
            ("key_reads", "Key reads", "reads"), ("key_read_requests", "Key read requests", "requests"),
        )
        if page_id == "server-status":
            variables += (
                ("server_id", "Server ID", ""), ("server_uuid", "Server UUID", ""), ("bind_address", "Bind address", ""),
                ("read_only", "Read-only", ""), ("super_read_only", "Super read-only", ""), ("offline_mode", "Offline mode", ""),
                ("log_error", "Error log", ""), ("general_log", "General log", ""), ("slow_query_log", "Slow query log", ""),
                ("ssl_ca", "SSL CA", ""), ("ssl_cert", "SSL certificate", ""), ("ssl_cipher", "SSL cipher", ""),
            )
        if page_id == "dashboard":
            counters += (
                ("com_create_table", "Create table", "statements"), ("com_alter_table", "Alter table", "statements"),
                ("com_drop_table", "Drop table", "statements"), ("innodb_data_read", "Disk bytes read", "bytes"),
                ("innodb_data_written", "Disk bytes written", "bytes"),
                ("innodb_buffer_pool_read_requests", "Buffer read requests", "requests"),
                ("innodb_buffer_pool_write_requests", "Buffer write requests", "requests"),
                ("innodb_log_writes", "Redo writes", "writes"), ("innodb_dblwr_writes", "Doublewrite operations", "writes"),
            )
        for kind, fields in (("VARIABLES", variables), ("STATUS", counters)):
            names = ",".join("'" + key + "'" for key, _, _ in fields)
            query = f"SHOW GLOBAL {kind} WHERE Variable_name IN ({names})"
            restriction = ""
            values = {}
            try:
                with connection.cursor() as cursor:
                    cursor.execute(query)
                    values = {str(_text(key)).lower(): _text(value) for key, value in cursor.fetchmany(len(fields))}
            except pymysql.Error as error:
                if not error.args or error.args[0] not in ACCESS_DENIED:
                    raise
                restriction = "Access denied for this account"
            for key, label, unit in fields:
                value = values.get(key)
                metrics.append(Metric(label, int(value) if unit and value is not None else value, unit, restriction))
        if page_id == "server-status":
            plugins = {"thread_pool": "Thread pool", "audit_log": "Audit log", "mysql_firewall": "Firewall",
                       "validate_password": "Password validation plugin", "authentication_windows": "Windows authentication",
                       "rpl_semi_sync_source": "Semisynchronous source plugin", "daemon_memcached": "Memcached plugin"}
            try:
                with connection.cursor(Cursor) as cursor:
                    placeholders = ",".join(["%s"] * len(plugins))
                    cursor.execute("SELECT PLUGIN_NAME, PLUGIN_STATUS FROM information_schema.plugins "
                                   f"WHERE PLUGIN_NAME IN ({placeholders})", tuple(plugins))
                    installed = {str(_text(k)).lower(): _text(v) for k, v in cursor.fetchmany(len(plugins))}
                metrics.extend(Metric(label, installed.get(key, "Not installed")) for key, label in plugins.items())
            except pymysql.Error as error:
                if error.args[0] not in ACCESS_DENIED:
                    raise
                metrics.extend(Metric(label, None, restriction="Access denied") for label in plugins.values())
            try:
                with connection.cursor(Cursor) as cursor:
                    cursor.execute("SELECT DISTINCT VARIABLE_PATH FROM performance_schema.variables_info "
                                   "WHERE VARIABLE_PATH IS NOT NULL AND VARIABLE_PATH <> '' ORDER BY VARIABLE_PATH LIMIT 16")
                    paths = [str(_text(row[0])) for row in cursor.fetchmany(16)]
                metrics.append(Metric("Configuration files", ", ".join(paths) if paths else None))
            except pymysql.Error as error:
                if error.args[0] not in ACCESS_DENIED | {1054, 1109, 1146}:
                    raise
                metrics.append(Metric("Configuration files", None, restriction="Access denied" if error.args[0] in ACCESS_DENIED else "Unavailable"))
        return metrics


class MySqlConnector(ConnectorPlugin):
    administration = MySqlAdministration()
    connection_parameters = (CONNECT_TIMEOUT,
                             Parameter("read_timeout", "Read timeout (seconds)", 1, 3600),
                             Parameter("write_timeout", "Write timeout (seconds)", 1, 3600),
                             Parameter("charset", "Character set", choices=("utf8mb4", "utf8", "latin1")),)

    tls_mode = "configurable"
    id = "mysql"
    name = "MySQL"
    default_port = 3306
    watermark = "mysql"
    driver = "PyMySQL"
    sql_dialect = "mysql"

    def __init__(self) -> None:
        self._designer = MySqlDesigner(_rows, pymysql.Error) if pymysql else None

    def availability(self) -> str | None:
        return None if pymysql else f"Install PyMySQL to use {self.name} connections ({DRIVER_ERROR})."

    def connect(self, host: str, port: int, username: str, password: str, database: str, *, tls: VerifiedTLS | None = None,
                **driver_options: Any) -> Any:
        # The streaming cursor lets the executor drain large results in batches.
        options = {"host": host, "port": port, "user": username, "password": password, "database": database or None,
                   "connect_timeout": 8, "charset": "utf8mb4", "autocommit": True, "cursorclass": SSCursor}
        options.update(driver_options)
        if tls is not None:
            if pymysql.VERSION[:3] < (1, 2, 3):
                raise RuntimeError("Verified TLS requires PyMySQL 1.2.3 or later.")
            options["ssl"] = tls.context()
        return pymysql.connect(**options)

    def describe_columns(self, description: Any) -> list[dict[str, Any]]:
        # The DB-API description cannot tell TEXT from BLOB; the frontend samples cell values for that.
        return [{"name": d[0], "type": FIELD_NAMES.get(d[1], str(d[1])), "kind": KINDS.get(FIELD_NAMES.get(d[1], ""), "other")}
                for d in description]

    def warning_count(self, cursor: Any) -> int:
        return int(getattr(cursor, "warning_count", 0) or 0)

    def error_details(self, error: BaseException) -> dict[str, Any] | None:
        if pymysql is None or not isinstance(error, pymysql.Error):
            return None
        return {"message": str(error.args[1]) if len(error.args) > 1 else "Database execution failed.",
                "code": error.args[0] if error.args else None, "sqlState": None}

    def close(self, connection: Any) -> None:
        if getattr(connection, "open", True):
            super().close(connection)

    def visualization_capabilities(self) -> dict[str, Any]:
        # MySQL has no push protocol for arbitrary queries, so only polling is offered.
        return {"timeSeries": True, "supportedLiveModes": ["polling"], "serverSideAggregation": True, "timeBucketing": True,
                "incrementalQueries": True, "latestValueQueries": False, "queryCancellation": True}

    def cancel(self, connection: Any, host: str, port: int, username: str, password: str) -> bool:
        # KILL QUERY must be sent from a second connection; it aborts the statement, not the session.
        options = {
            "host": host, "port": port, "user": username, "password": password, "autocommit": True,
            "connect_timeout": KILL_TIMEOUT_SECONDS, "read_timeout": KILL_TIMEOUT_SECONDS,
            "write_timeout": KILL_TIMEOUT_SECONDS,
        }
        context = getattr(connection, "ctx", None)
        if isinstance(context, ssl.SSLContext) and context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED:
            options["ssl"] = context
        killer = pymysql.connect(**options)
        try:
            with killer.cursor() as cursor:
                cursor.execute("KILL QUERY %s", (int(connection.thread_id()),))
            return True
        finally:
            killer.close()

    def schema_browser(self) -> bool:
        return True

    def metadata(self, connection: Any, request: MetadataRequest) -> MetadataPage:
        pattern = like_pattern(request.filter)
        if request.kind in _LIST_QUERIES:
            owner: tuple[Any, ...] = () if request.kind == "schemas" else (request.schema,)
            if request.kind == "columns":
                owner += (request.table,)
            rows = _fetch(connection, _LIST_QUERIES[request.kind], (*owner, pattern, request.limit + 1, request.offset))
            if request.kind == "tables":
                for row in rows:
                    row["estimatedRows"] = None if row["estimatedRows"] is None else int(row["estimatedRows"])
            return _page(rows, request)
        owner = (request.schema, request.table)
        if request.kind == "indexes":
            items = _grouped(_fetch(connection, _INDEX_QUERY, owner), ("nonUnique", "indexType"), ("columnName",))
            for item in items:
                item["unique"] = not int(item.pop("nonUnique"))
                item["primary"] = item["name"] == "PRIMARY"
                # MySQL's UNIQUE constraints are unique indexes; both are dropped with DROP INDEX.
                item["constraint"] = False
                item["columns"] = item.pop("columnNames")
        elif request.kind == "foreignKeys":
            items = _grouped(_fetch(connection, _FOREIGN_KEY_QUERY, owner), ("referencedSchema", "referencedTable", "onUpdate", "onDelete"),
                             ("columnName", "referencedColumn"))
            for item in items:
                item["columns"] = item.pop("columnNames")
        elif request.kind == "triggers":
            items = _fetch(connection, _TRIGGER_QUERY, owner)
        else:
            return super().metadata(connection, request)
        filtered = [item for item in items if (request.filter or "").lower() in item["name"].lower()]
        return _page(filtered[request.offset:], request)

    def table_designer(self) -> MySqlDesigner | None:
        return self._designer

    def modeling_versions(self) -> tuple[dict[str, str], ...]:
        return tuple({"id": version, "label": label} for version, label in (
            ("mysql-8.4", "MySQL 8.4 LTS"), ("mysql-8.0", "MySQL 8.0"), ("mysql-5.7", "MySQL 5.7"),
            ("mariadb-11.4", "MariaDB 11.4"), ("mariadb-10.11", "MariaDB 10.11"), ("mariadb-10.6", "MariaDB 10.6")))

    # -- migration ----------------------------------------------------------------------------------------------------

    def migration_support(self) -> bool:
        return True

    def migration_system_schemas(self) -> frozenset[str]:
        return _SYSTEM_SCHEMAS

    def migration_probe(self, connection: Any, role: str) -> dict[str, Any]:
        (hostname, port, current_user, database, version, version_comment, lower_case, charset, collation, packet,
         sql_mode) = _rows(connection, "SELECT @@hostname, @@port, CURRENT_USER(), DATABASE(), VERSION(), @@version_comment, "
                                       "@@lower_case_table_names, @@character_set_server, @@collation_server, @@max_allowed_packet, "
                                       "@@SESSION.sql_mode", ())[0]
        notes: list[str] = []
        try:
            instance = str(_rows(connection, "SELECT @@server_uuid", ())[0][0])
        except pymysql.Error:  # MariaDB has no server UUID; host and port identify the instance instead.
            instance = f"{hostname}:{port}"
        user, _, host = str(current_user).rpartition("@")
        grantee = f"'{user}'@'{host}'"
        granted: set[str] | None
        schema_level: dict[str, set[str]] = {}
        try:
            granted = {str(row[0]).upper() for row in _rows(
                connection, "SELECT PRIVILEGE_TYPE FROM INFORMATION_SCHEMA.USER_PRIVILEGES WHERE GRANTEE = %s", (grantee,))}
            for schema, privilege in _rows(connection, "SELECT TABLE_SCHEMA, PRIVILEGE_TYPE FROM INFORMATION_SCHEMA.SCHEMA_PRIVILEGES "
                                                       "WHERE GRANTEE = %s", (grantee,)):
                schema_level.setdefault(str(schema), set()).add(str(privilege).upper())
        except pymysql.Error as error:
            granted = None
            notes.append(f"The login's privileges could not be read ({self.error_details(error)['message']}).")
        notes.append("Privileges granted through roles are not listed by INFORMATION_SCHEMA; a missing check may still be granted by a role.")

        def check(check_id: str, label: str, privilege: str, required: bool) -> dict[str, Any]:
            if granted is None:
                return privilege_check(check_id, label, None, required)
            if privilege in granted:
                return privilege_check(check_id, label, True, required, "Granted on all schemas.")
            schemas = sorted(name for name, privileges in schema_level.items() if privilege in privileges)
            if schemas:
                return privilege_check(check_id, label, None, required, "Granted on " + ", ".join(schemas[:8]) + ("…" if len(schemas) > 8 else "") + " only.")
            return privilege_check(check_id, label, False, required)

        if role == "source":
            checks = [check("select", "Read table data (SELECT)", "SELECT", True),
                      check("show-view", "Read view definitions (SHOW VIEW)", "SHOW VIEW", False),
                      check("routines", "Read routine definitions (SHOW_ROUTINE or SELECT)", "SHOW_ROUTINE", False)]
        else:
            checks = [check("create", "Create databases and tables (CREATE)", "CREATE", True),
                      check("insert", "Insert rows (INSERT)", "INSERT", True),
                      check("alter", "Add deferred keys (ALTER)", "ALTER", False),
                      check("index", "Create indexes (INDEX)", "INDEX", False),
                      check("references", "Create foreign keys (REFERENCES)", "REFERENCES", False),
                      check("create-view", "Create views (CREATE VIEW)", "CREATE VIEW", False),
                      check("create-routine", "Create routines (CREATE ROUTINE)", "CREATE ROUTINE", False),
                      check("trigger", "Create triggers (TRIGGER)", "TRIGGER", False)]
        if granted and "ALL PRIVILEGES" in granted:
            checks = [{**item, "status": "granted", "detail": "ALL PRIVILEGES"} for item in checks]
        return {"identity": {"instance": instance, "hostname": str(hostname), "port": int(port), "user": str(current_user),
                             "database": database},
                "settings": {"version": str(version), "versionComment": str(version_comment or ""), "lowerCaseTableNames": int(lower_case),
                             "characterSet": str(charset), "collation": str(collation), "maxAllowedPacket": int(packet),
                             "sqlMode": str(sql_mode or "")},
                "checks": checks, "notes": notes}

    def migration_object_definition(self, connection: Any, schema: str, kind: str, name: str) -> str | None:
        statement, column = {"view": ("SHOW CREATE VIEW", "Create View"), "procedure": ("SHOW CREATE PROCEDURE", "Create Procedure"),
                             "function": ("SHOW CREATE FUNCTION", "Create Function")}[kind]
        with connection.cursor(Cursor) as cursor:
            # No parameters: PyMySQL would otherwise %-format the statement, and quoted names may contain %.
            cursor.execute(f"{statement} {quote(schema)}.{quote(name)}")
            names = [item[0] for item in cursor.description or ()]
            row = cursor.fetchone()
        # MySQL returns NULL for routine text when the login is not the definer and lacks SHOW_ROUTINE.
        return _text(dict(zip(names, row)).get(column)) if row else None

    def migration_check_constraints(self, connection: Any, schema: str, table: str) -> list[dict[str, Any]]:
        query = ("SELECT tc.CONSTRAINT_NAME, cc.CHECK_CLAUSE, {enforced} FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc "
                 "JOIN INFORMATION_SCHEMA.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA "
                 "AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME WHERE tc.TABLE_SCHEMA = %s AND tc.TABLE_NAME = %s "
                 "AND tc.CONSTRAINT_TYPE = 'CHECK' ORDER BY tc.CONSTRAINT_NAME")
        rows: list[tuple[Any, ...]] = []
        # MySQL 8.0.16+ reports ENFORCED; MariaDB lacks that column (1054); MySQL before 8.0.16 has no CHECK_CONSTRAINTS (1109).
        for enforced in ("tc.ENFORCED", "'YES'"):
            try:
                rows = _rows(connection, query.format(enforced=enforced), (schema, table))
                break
            except pymysql.Error as error:
                code = error.args[0] if error.args else None
                if code == 1109:
                    return []
                if code != 1054:
                    raise
        # MySQL 8 reports the clause with its quotes escaped (_utf8mb4\'x\'); MariaDB reports it as written.
        return [{"name": name, "expression": str(expression).replace("\\'", "'"), "enabled": str(enforced or "YES").upper() != "NO"}
                for name, expression, enforced in rows]

    def metadata_failure(self, error: BaseException) -> str:
        code = error.args[0] if pymysql is not None and isinstance(error, pymysql.Error) and error.args else None
        if code in ACCESS_DENIED:
            return "unauthorized"
        if code in CONNECTION_LOST or (pymysql is not None and isinstance(error, pymysql.err.InterfaceError)):
            return "disconnected"
        return "failed"

    def time_series_query(self, spec: TimeSeriesQuerySpec) -> str:
        source = strip_statement(spec.sql)
        if not is_read_only_statement(source):
            raise ValueError("Only read-only SELECT queries can be visualised as time series.")
        time = "`q`." + quote(spec.time_column)
        where = []
        if spec.since:
            where.append(f"{time} {'>' if spec.since_exclusive else '>='} {literal(spec.since)}")
        if spec.until:
            where.append(f"{time} <= {literal(spec.until)}")
        where_sql = (" WHERE " + " AND ".join(where)) if where else ""
        if spec.interval_seconds:
            seconds = int(spec.interval_seconds)
            # FROM_UNIXTIME(UNIX_TIMESTAMP()) round-trips through the session time zone, so DATETIME values keep their wall-clock.
            select = [f"FROM_UNIXTIME(FLOOR(UNIX_TIMESTAMP({time}) / {seconds}) * {seconds}) AS {quote(spec.time_column)}"]
            group = ["1"]
            if spec.group_column:
                select.append("`q`." + quote(spec.group_column) + " AS " + quote(spec.group_column))
                group.append("2")
            fn = spec.aggregation.upper()
            select.extend(f"{fn}(`q`.{quote(column)}) AS {quote(column)}" for column in spec.value_columns)
            sql = f"SELECT {', '.join(select)} FROM ({source}) AS `q`{where_sql} GROUP BY {', '.join(group)} ORDER BY {', '.join(group)}"
        else:
            sql = f"SELECT `q`.* FROM ({source}) AS `q`{where_sql} ORDER BY {time}"
        return sql + (f" LIMIT {int(spec.limit)}" if spec.limit else "")


plugin = MySqlConnector()
