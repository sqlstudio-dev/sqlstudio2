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

"""Microsoft SQL Server connector plugin backed by pymssql (FreeTDS)."""

import re
from typing import Any

from app.plugins.parameters import Parameter
from app.plugins.base import (ConnectorPlugin, MetadataPage, MetadataRequest, TimeSeriesQuerySpec, UnsupportedCapabilityError,
                              is_read_only_statement, privilege_check, strip_statement)
from app.plugins.sqlserver_designer import SqlServerDesigner

try:
    import pymssql
except ImportError as error:  # pragma: no cover - depends on the environment
    pymssql = None
    DRIVER_ERROR = str(error)
else:
    DRIVER_ERROR = ""

#: DB-API type codes reported by pymssql.
_TYPE_NAMES = {1: ("STRING", "string"), 2: ("BINARY", "binary"), 3: ("NUMBER", "number"), 4: ("DATETIME", "timestamp"), 5: ("DECIMAL", "number")}
#: Permission denied on an object, database or statement; login cannot open the database.
_SYSTEM_SCHEMAS = frozenset({"sys", "information_schema", "guest"})
#: Database permissions the migration wizard checks with HAS_PERMS_BY_NAME, per role: (id, label, permission, required).
_MIGRATION_PERMISSIONS = {
    "source": (("select", "Read table data (SELECT)", "SELECT", True),
               ("view-definition", "Read view and routine definitions (VIEW DEFINITION)", "VIEW DEFINITION", False)),
    "target": (("create-table", "Create tables (CREATE TABLE)", "CREATE TABLE", True),
               ("create-schema", "Create schemas (CREATE SCHEMA)", "CREATE SCHEMA", False),
               ("alter", "Alter schemas and add deferred keys (ALTER)", "ALTER", True),
               ("insert", "Insert rows (INSERT)", "INSERT", True),
               ("references", "Create foreign keys (REFERENCES)", "REFERENCES", False),
               ("create-view", "Create views (CREATE VIEW)", "CREATE VIEW", False),
               ("create-procedure", "Create procedures (CREATE PROCEDURE)", "CREATE PROCEDURE", False),
               ("create-function", "Create functions (CREATE FUNCTION)", "CREATE FUNCTION", False)),
}
ACCESS_DENIED = {229, 230, 262, 297, 300, 916, 4060}
#: DB-Lib errors for a broken connection: write failed, read failed, DBPROCESS dead, unexpected EOF.
CONNECTION_LOST = {20006, 20009, 20047, 20017}

# The current database's schemas and objects. Every value is a driver parameter; LIKE patterns escape their wildcards
# (including '[', a wildcard in SQL Server). Paged levels fetch one extra row to detect more.
_PAGE = " OFFSET %s ROWS FETCH NEXT %s ROWS ONLY"
_DESCRIPTION = ("LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = {object}.object_id AND ep.minor_id = {minor} "
                "AND ep.name = 'MS_Description'")
_LIST_QUERIES: dict[str, str] = {
    # Schemas of fixed database roles (db_owner …) have ids from 16384 and hold no objects of their own.
    "schemas": "SELECT s.name AS name FROM sys.schemas s WHERE s.schema_id < 16384 AND s.name LIKE %s ESCAPE '!' ORDER BY s.name" + _PAGE,
    "tables": "SELECT t.name AS name, CAST(NULL AS nvarchar(1)) AS engine, "
              "(SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = t.object_id AND p.index_id IN (0, 1)) AS estimatedRows, "
              "COALESCE(CAST(ep.value AS nvarchar(4000)), N'') AS comment FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id "
              + _DESCRIPTION.format(object="t", minor=0) + " WHERE s.name = %s AND t.name LIKE %s ESCAPE '!' ORDER BY t.name" + _PAGE,
    "views": "SELECT v.name AS name, COALESCE(CAST(ep.value AS nvarchar(4000)), N'') AS comment FROM sys.views v "
             "JOIN sys.schemas s ON s.schema_id = v.schema_id " + _DESCRIPTION.format(object="v", minor=0)
             + " WHERE s.name = %s AND v.name LIKE %s ESCAPE '!' ORDER BY v.name" + _PAGE,
    "procedures": "SELECT o.name AS name, COALESCE(CAST(ep.value AS nvarchar(4000)), N'') AS comment FROM sys.procedures o "
                  "JOIN sys.schemas s ON s.schema_id = o.schema_id " + _DESCRIPTION.format(object="o", minor=0)
                  + " WHERE s.name = %s AND o.name LIKE %s ESCAPE '!' ORDER BY o.name" + _PAGE,
    "functions": "SELECT o.name AS name, CASE WHEN o.type IN ('IF', 'TF', 'FT') THEN N'TABLE' ELSE "
                 "(SELECT TYPE_NAME(p.user_type_id) FROM sys.parameters p WHERE p.object_id = o.object_id AND p.parameter_id = 0) END AS returns, "
                 "COALESCE(CAST(ep.value AS nvarchar(4000)), N'') AS comment FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id "
                 + _DESCRIPTION.format(object="o", minor=0)
                 + " WHERE o.type IN ('FN', 'IF', 'TF', 'FS', 'FT') AND s.name = %s AND o.name LIKE %s ESCAPE '!' ORDER BY o.name" + _PAGE,
    "columns": "SELECT c.name AS name, TYPE_NAME(c.user_type_id) AS typeName, TYPE_NAME(c.system_type_id) AS baseType, "
               "c.max_length AS maxLength, c.precision AS precision, c.scale AS scale, c.is_nullable AS isNullable, "
               "c.is_identity AS isIdentity, c.is_computed AS isComputed, dc.definition AS defaultValue, "
               "COALESCE(CAST(ep.value AS nvarchar(4000)), N'') AS comment, "
               "CASE WHEN EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id "
               "WHERE ic.object_id = c.object_id AND ic.column_id = c.column_id AND i.is_primary_key = 1) THEN 'PRI' "
               "WHEN EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id "
               "WHERE ic.object_id = c.object_id AND ic.column_id = c.column_id AND i.is_unique = 1) THEN 'UNI' "
               "WHEN EXISTS (SELECT 1 FROM sys.index_columns ic WHERE ic.object_id = c.object_id AND ic.column_id = c.column_id) THEN 'MUL' "
               "ELSE '' END AS columnKey "
               "FROM sys.columns c JOIN sys.objects o ON o.object_id = c.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id "
               "LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id "
               + _DESCRIPTION.format(object="c", minor="c.column_id")
               + " WHERE s.name = %s AND o.name = %s AND c.name LIKE %s ESCAPE '!' ORDER BY c.column_id" + _PAGE,
}
_INDEX_QUERY = ("SELECT i.name AS name, i.type_desc AS indexType, i.is_unique AS isUnique, i.is_primary_key AS isPrimary, "
                "i.is_unique_constraint AS isConstraint, col.name AS columnName "
                "FROM sys.indexes i JOIN sys.objects o ON o.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id "
                "JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0 "
                "JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id "
                "WHERE s.name = %s AND o.name = %s AND i.index_id > 0 ORDER BY i.name, ic.key_ordinal")
_FOREIGN_KEY_QUERY = ("SELECT fk.name AS name, pc.name AS columnName, rs.name AS referencedSchema, ro.name AS referencedTable, "
                      "rc.name AS referencedColumn, fk.update_referential_action_desc AS onUpdate, fk.delete_referential_action_desc AS onDelete "
                      "FROM sys.foreign_keys fk JOIN sys.objects o ON o.object_id = fk.parent_object_id "
                      "JOIN sys.schemas s ON s.schema_id = o.schema_id JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id "
                      "JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id "
                      "JOIN sys.objects ro ON ro.object_id = fkc.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = ro.schema_id "
                      "JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id "
                      "WHERE s.name = %s AND o.name = %s ORDER BY fk.name, fkc.constraint_column_id")
_TRIGGER_QUERY = ("SELECT t.name AS name, CASE WHEN t.is_instead_of_trigger = 1 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing, "
                  "STUFF((SELECT ', ' + te.type_desc FROM sys.trigger_events te WHERE te.object_id = t.object_id FOR XML PATH('')), 1, 2, '') AS event "
                  "FROM sys.triggers t JOIN sys.objects o ON o.object_id = t.parent_id JOIN sys.schemas s ON s.schema_id = o.schema_id "
                  "WHERE s.name = %s AND o.name = %s ORDER BY t.name")


def like_pattern(text: str | None) -> str:
    """``%text%`` with ``!``, ``%``, ``_`` and ``[`` escaped by ``!`` (used with ESCAPE '!')."""
    return "%" + re.sub(r"([!%_\[])", r"!\1", text or "") + "%"


def _execute(connection: Any, sql: str, params: tuple[Any, ...]) -> tuple[list[str], list[tuple[Any, ...]]]:
    cursor = connection.cursor()
    try:
        # pymssql interpolates parameters itself; without any it must not see the query as a format string.
        cursor.execute(sql, params or None)
        names = [column[0] for column in cursor.description or ()]
        return names, cursor.fetchall()
    finally:
        cursor.close()


def _rows(connection: Any, sql: str, params: tuple[Any, ...]) -> list[tuple[Any, ...]]:
    return _execute(connection, sql, params)[1]


def _fetch(connection: Any, sql: str, params: tuple[Any, ...]) -> list[dict[str, Any]]:
    names, rows = _execute(connection, sql, params)
    return [dict(zip(names, row)) for row in rows]


def _grouped(rows: list[dict[str, Any]], keep: tuple[str, ...], many: tuple[str, ...]) -> list[dict[str, Any]]:
    items: dict[str, dict[str, Any]] = {}
    for row in rows:
        item = items.setdefault(row["name"], {"name": row["name"], **{key: row[key] for key in keep}, **{key + "s": [] for key in many}})
        for key in many:
            if row[key] is not None:
                item[key + "s"].append(row[key])
    return list(items.values())


def column_type(row: dict[str, Any]) -> str:
    """A column's declared type as SQL Server writes it: ``nvarchar(50)``, ``varchar(max)``, ``decimal(18,2)``, ``datetime2(3)``."""
    name, base = str(row["typeName"]), str(row["baseType"]).lower()
    if name.lower() != base:  # alias type: its name says it all
        return name
    length = int(row["maxLength"])
    if base in ("varchar", "char", "varbinary", "binary", "nvarchar", "nchar"):
        size = "max" if length == -1 else str(length // 2 if base.startswith("n") else length)
        return f"{name}({size})"
    if base in ("decimal", "numeric"):
        return f"{name}({row['precision']},{row['scale']})"
    if base in ("datetime2", "time", "datetimeoffset"):
        return f"{name}({row['scale']})"
    return name


class SqlServerConnector(ConnectorPlugin):
    connection_parameters = (Parameter("appname", "Application name"),)
    id = "sqlserver"
    name = "SQL Server"
    default_port = 1433
    watermark = "mssql"
    driver = "pymssql"
    aliases = ("mssql",)
    sql_dialect = "tsql"

    def __init__(self) -> None:
        self._designer = SqlServerDesigner(_rows, pymssql.Error) if pymssql else None

    def availability(self) -> str | None:
        return None if pymssql else f"Install pymssql to use SQL Server connections ({DRIVER_ERROR})."

    def connect(self, host: str, port: int, username: str, password: str, database: str, **driver_options: Any) -> Any:
        return pymssql.connect(server=host, port=str(port), user=username, password=password, database=database or "",
                               login_timeout=8, autocommit=True, appname=driver_options.get("appname", "Endless Editor"))

    def describe_columns(self, description: Any) -> list[dict[str, Any]]:
        described = []
        for column in description:
            type_name, kind = _TYPE_NAMES.get(int(column[1]) if column[1] is not None else 0, ("OTHER", "other"))
            described.append({"name": column[0], "type": type_name, "kind": kind})
        return described

    def error_details(self, error: BaseException) -> dict[str, Any] | None:
        if pymssql is None or not isinstance(error, pymssql.Error):
            return None
        code, message = None, str(error)
        if len(error.args) >= 2 and isinstance(error.args[0], int):
            code, raw = error.args[0], error.args[1]
            message = raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw)
        # FreeTDS appends DB-Lib boilerplate after the server's own message.
        message = message.split("DB-Lib error message")[0].strip() or "Database execution failed."
        return {"message": message, "code": code, "sqlState": None}

    def visualization_capabilities(self) -> dict[str, Any]:
        # No push protocol: polling, with buckets computed by DATEDIFF_BIG (SQL Server 2016+).
        return {"timeSeries": True, "supportedLiveModes": ["polling"], "serverSideAggregation": True, "timeBucketing": True,
                "incrementalQueries": True, "latestValueQueries": False, "queryCancellation": True}

    def cancel(self, connection: Any, host: str, port: int, username: str, password: str) -> bool:
        """Sends a TDS attention (dbcancel) on the session's own connection; the running batch stops and the connection stays usable.

        FreeTDS sends the attention packet while the executing thread waits for results without holding the GIL.
        """
        raw = getattr(connection, "_conn", None)
        if raw is None or not hasattr(raw, "cancel"):
            raise UnsupportedCapabilityError("This SQL Server connection cannot cancel a running statement.")
        raw.cancel()
        return True

    def time_series_query(self, spec: TimeSeriesQuerySpec) -> str:
        source = strip_statement(spec.sql)
        if not is_read_only_statement(source):
            raise ValueError("Only read-only SELECT queries can be visualised as time series.")
        if re.search(r"\border\s+by\b", source, re.I) and not re.search(r"\b(top|offset)\b", source, re.I):
            raise ValueError("SQL Server does not allow ORDER BY in a wrapped query; remove it, the chart orders by time.")
        quote = lambda name: "[" + name.replace("]", "]]") + "]"  # noqa: E731
        literal = lambda text: "N'" + text.replace("'", "''") + "'"  # noqa: E731
        time = "[q]." + quote(spec.time_column)
        where = []
        if spec.since:
            where.append(f"{time} {'>' if spec.since_exclusive else '>='} {literal(spec.since)}")
        if spec.until:
            where.append(f"{time} <= {literal(spec.until)}")
        where_sql = (" WHERE " + " AND ".join(where)) if where else ""
        top = f"TOP ({int(spec.limit)}) " if spec.limit else ""
        if not spec.interval_seconds:
            return f"SELECT {top}[q].* FROM ({source}) AS [q]{where_sql} ORDER BY {time}"
        seconds = int(spec.interval_seconds)
        bucket = f"DATEADD(SECOND, (DATEDIFF_BIG(SECOND, '2000-01-01', {time}) / {seconds}) * {seconds}, CAST('2000-01-01' AS datetime2))"
        select, group = [f"{bucket} AS {quote(spec.time_column)}"], [bucket]
        if spec.group_column:
            select.append("[q]." + quote(spec.group_column) + " AS " + quote(spec.group_column))
            group.append("[q]." + quote(spec.group_column))
        function = spec.aggregation.upper()
        for column in spec.value_columns:
            # AVG of an integer column is an integer in T-SQL; average as float so buckets keep their fractions.
            value = f"CAST([q].{quote(column)} AS float)" if function == "AVG" else f"[q].{quote(column)}"
            select.append(f"{function}({value}) AS {quote(column)}")
        return (f"SELECT {top}{', '.join(select)} FROM ({source}) AS [q]{where_sql} GROUP BY {', '.join(group)} "
                f"ORDER BY {quote(spec.time_column)}")

    def schema_browser(self) -> bool:
        return True

    def table_designer(self) -> SqlServerDesigner | None:
        return self._designer

    def modeling_versions(self) -> tuple[dict[str, str], ...]:
        return tuple({"id": version, "label": label} for version, label in (
            ("2022", "SQL Server 2022 (16.x)"), ("2019", "SQL Server 2019 (15.x)"), ("2017", "SQL Server 2017 (14.x)"),
            ("2016", "SQL Server 2016 (13.x)")))

    def metadata(self, connection: Any, request: MetadataRequest) -> MetadataPage:
        pattern = like_pattern(request.filter)
        if request.kind in _LIST_QUERIES:
            owner: tuple[Any, ...] = () if request.kind == "schemas" else (request.schema,)
            if request.kind == "columns":
                owner += (request.table,)
            rows = _fetch(connection, _LIST_QUERIES[request.kind], (*owner, pattern, request.offset, request.limit + 1))
            if request.kind == "tables":
                for row in rows:
                    row["estimatedRows"] = None if row["estimatedRows"] is None else int(row["estimatedRows"])
            elif request.kind == "columns":
                rows = [{"name": row["name"], "type": column_type(row), "nullable": "YES" if row["isNullable"] else "NO",
                         "columnKey": row["columnKey"], "defaultValue": row["defaultValue"],
                         "extra": "IDENTITY" if row["isIdentity"] else ("COMPUTED" if row["isComputed"] else ""), "comment": row["comment"]}
                        for row in rows]
            return MetadataPage(items=rows[:request.limit], has_more=len(rows) > request.limit)
        owner = (request.schema, request.table)
        if request.kind == "indexes":
            items = _grouped(_fetch(connection, _INDEX_QUERY, owner), ("indexType", "isUnique", "isPrimary", "isConstraint"), ("columnName",))
            for item in items:
                item["unique"] = bool(item.pop("isUnique"))
                item["primary"] = bool(item.pop("isPrimary"))
                # A UNIQUE constraint is dropped with ALTER TABLE … DROP CONSTRAINT, a unique index with DROP INDEX.
                item["constraint"] = bool(item.pop("isConstraint"))
                item["columns"] = item.pop("columnNames")
        elif request.kind == "foreignKeys":
            items = _grouped(_fetch(connection, _FOREIGN_KEY_QUERY, owner), ("referencedSchema", "referencedTable", "onUpdate", "onDelete"),
                             ("columnName", "referencedColumn"))
            for item in items:
                item["columns"] = item.pop("columnNames")
                item["onUpdate"] = str(item["onUpdate"]).replace("_", " ")
                item["onDelete"] = str(item["onDelete"]).replace("_", " ")
        elif request.kind == "triggers":
            items = [{**row, "event": row["event"] or ""} for row in _fetch(connection, _TRIGGER_QUERY, owner)]
        else:
            return super().metadata(connection, request)
        filtered = [item for item in items if (request.filter or "").lower() in item["name"].lower()]
        rest = filtered[request.offset:]
        return MetadataPage(items=rest[:request.limit], has_more=len(rest) > request.limit)

    # -- migration ----------------------------------------------------------------------------------------------------

    def migration_support(self) -> bool:
        return True

    def migration_system_schemas(self) -> frozenset[str]:
        return _SYSTEM_SCHEMAS

    def migration_probe(self, connection: Any, role: str) -> dict[str, Any]:
        (server_name, machine, instance, database, login, user, sysadmin, collation, updateability, version,
         edition) = _rows(connection, "SELECT @@SERVERNAME, CAST(SERVERPROPERTY('MachineName') AS nvarchar(128)), "
                                      "CAST(SERVERPROPERTY('InstanceName') AS nvarchar(128)), DB_NAME(), SUSER_SNAME(), USER_NAME(), "
                                      "IS_SRVROLEMEMBER('sysadmin'), CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS nvarchar(128)), "
                                      "CAST(DATABASEPROPERTYEX(DB_NAME(), 'Updateability') AS nvarchar(32)), "
                                      "CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)), CAST(SERVERPROPERTY('Edition') AS nvarchar(128))", ())[0]
        wanted = _MIGRATION_PERMISSIONS["target" if role == "target" else "source"]
        columns = ", ".join("HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', %s)" for _ in wanted)
        granted = _rows(connection, f"SELECT {columns}", tuple(item[2] for item in wanted))[0]
        checks = [privilege_check(check_id, label, None if value is None else bool(value), required)
                  for (check_id, label, _, required), value in zip(wanted, granted)]
        notes = []
        if role == "target" and str(updateability or "").upper() == "READ_ONLY":
            checks.append(privilege_check("writable", "Database accepts writes", False, True, "The database is READ_ONLY."))
        if sysadmin:
            notes.append("The login is a member of sysadmin.")
        return {"identity": {"instance": str(server_name or machine), "machine": str(machine or ""), "instanceName": str(instance or ""),
                             "user": str(login), "databaseUser": str(user), "database": database},
                "settings": {"version": str(version), "edition": str(edition or ""), "collation": str(collation or ""),
                             "updateability": str(updateability or "")},
                "checks": checks, "notes": notes}

    def migration_object_definition(self, connection: Any, schema: str, kind: str, name: str) -> str | None:
        if kind not in ("view", "procedure", "function"):
            raise ValueError(f"Unknown object kind {kind!r}.")
        # NULL when the login lacks VIEW DEFINITION or the module is encrypted.
        rows = _rows(connection, "SELECT OBJECT_DEFINITION(OBJECT_ID(QUOTENAME(%s) + N'.' + QUOTENAME(%s)))", (schema, name))
        return rows[0][0] if rows else None

    def migration_check_constraints(self, connection: Any, schema: str, table: str) -> list[dict[str, Any]]:
        rows = _rows(connection, "SELECT cc.name, cc.definition, cc.is_disabled FROM sys.check_constraints cc "
                                 "JOIN sys.objects o ON o.object_id = cc.parent_object_id JOIN sys.schemas s ON s.schema_id = o.schema_id "
                                 "WHERE s.name = %s AND o.name = %s ORDER BY cc.name", (schema, table))
        return [{"name": name, "expression": definition, "enabled": not disabled} for name, definition, disabled in rows]

    def migration_sequences(self, connection: Any, schema: str) -> list[dict[str, Any]]:
        rows = _rows(connection, "SELECT q.name, TYPE_NAME(q.user_type_id), CAST(q.start_value AS nvarchar(64)), CAST(q.increment AS nvarchar(64)), "
                                 "CAST(q.minimum_value AS nvarchar(64)), CAST(q.maximum_value AS nvarchar(64)), q.is_cycling "
                                 "FROM sys.sequences q JOIN sys.schemas s ON s.schema_id = q.schema_id WHERE s.name = %s ORDER BY q.name", (schema,))
        return [{"name": name, "dataType": data_type, "start": start, "increment": increment, "minimum": minimum, "maximum": maximum,
                 "cycle": bool(cycle)} for name, data_type, start, increment, minimum, maximum, cycle in rows]

    def metadata_failure(self, error: BaseException) -> str:
        code = error.args[0] if pymssql is not None and isinstance(error, pymssql.Error) and error.args else None
        if code in ACCESS_DENIED:
            return "unauthorized"
        if code in CONNECTION_LOST or (pymssql is not None and isinstance(error, pymssql.InterfaceError)):
            return "disconnected"
        return "failed"


plugin = SqlServerConnector()
