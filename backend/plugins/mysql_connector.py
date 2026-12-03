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

from typing import Any

from app.plugins.base import (ConnectorPlugin, MetadataPage, MetadataRequest, TimeSeriesQuerySpec, is_read_only_statement, like_pattern,
                              strip_statement)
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

KINDS = {
    "TIMESTAMP": "timestamp", "DATETIME": "timestamp", "DATE": "date", "NEWDATE": "date", "TIME": "time", "YEAR": "number",
    "TINY": "number", "SHORT": "number", "INT24": "number", "LONG": "number", "LONGLONG": "number", "FLOAT": "number",
    "DOUBLE": "number", "DECIMAL": "number", "NEWDECIMAL": "number", "BIT": "binary", "VARCHAR": "string",
    "VAR_STRING": "string", "STRING": "string", "ENUM": "string", "SET": "string", "JSON": "string", "BLOB": "string",
    "TINY_BLOB": "string", "MEDIUM_BLOB": "string", "LONG_BLOB": "string", "GEOMETRY": "other", "NULL": "other",
}


#: Privilege errors: database, table, column, global privilege and routine access denied.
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


class MySqlConnector(ConnectorPlugin):
    id = "mysql"
    name = "MySQL"
    default_port = 3306
    watermark = "mysql"
    driver = "PyMySQL"
    aliases = ("mariadb",)
    sql_dialect = "mysql"

    def __init__(self) -> None:
        self._designer = MySqlDesigner(_rows, pymysql.Error) if pymysql else None

    def availability(self) -> str | None:
        return None if pymysql else f"Install PyMySQL to use MySQL connections ({DRIVER_ERROR})."

    def connect(self, host: str, port: int, username: str, password: str, database: str) -> Any:
        # The streaming cursor lets the executor drain large results in batches.
        options = {"host": host, "port": port, "user": username, "password": password, "database": database or None,
                   "connect_timeout": 8, "charset": "utf8mb4", "autocommit": True, "cursorclass": SSCursor}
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
        options = {"host": host, "port": port, "user": username, "password": password, "connect_timeout": 5, "autocommit": True}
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
