"""Administration providers of MariaDB, PostgreSQL, Oracle, ClickHouse, QuestDB, InfluxDB 3 and TimescaleDB.

The providers run against scripted fake connections: each catalog query is matched by a fragment of its SQL.
"""

import unittest
from datetime import timedelta
from threading import Lock
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock

import psycopg
import pymysql
from adbc_driver_manager import AdbcStatusCode
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.sql import create_sql_router
from app.plugins.administration import AdministrationTable
from app.plugins.base import MetadataRequest
from plugins.clickhouse_connector import ClickHouseConnector
from plugins.influxdb_connector import InfluxDBConnector
from plugins.mariadb_connector import MariaDBConnector
from plugins.oracle_connector import OracleConnector
from plugins.postgresql_connector import PostgreSqlConnector
from plugins.questdb_connector import QuestDbConnector
from plugins.timescaledb_connector import TimescaleDBConnector


class FakeCursor:
    def __init__(self, connection: "FakeConnection") -> None:
        self.connection = connection
        self.rows: list[tuple[Any, ...]] = []
        self.description: list[tuple[str, ...]] | None = None
        connection.open_cursors += 1

    def execute(self, sql: str, params: Any = None) -> None:
        self.connection.executed.append(sql)
        for fragment, result in self.connection.script.items():
            if fragment in sql:
                if isinstance(result, BaseException):
                    raise result
                if isinstance(result, dict):  # Named columns.
                    self.description = [(name,) for name in result["columns"]]
                    self.rows = [tuple(row) for row in result["rows"]]
                else:
                    self.rows = list(result)
                return
        raise AssertionError(f"Unexpected query: {sql}")

    def fetchall(self) -> list[tuple[Any, ...]]:
        return self.rows

    def fetchmany(self, size: int) -> list[tuple[Any, ...]]:
        return self.rows[:size]

    def fetchone(self) -> tuple[Any, ...] | None:
        return self.rows[0] if self.rows else None

    def close(self) -> None:
        self.connection.open_cursors -= 1

    # PyMySQL style context management.
    def __enter__(self) -> "FakeCursor":
        return self

    def __exit__(self, *_: object) -> None:
        self.close()


class FakeConnection:
    def __init__(self, script: dict[str, Any], **attributes: Any) -> None:
        self.script = script
        self.executed: list[str] = []
        self.open_cursors = 0
        self.__dict__.update(attributes)

    def cursor(self, *_: object) -> FakeCursor:
        return FakeCursor(self)


def by_id(metrics: list) -> dict:
    return {metric.id or metric.label: metric for metric in metrics}


def oracle_error(code: int) -> Exception:
    import oracledb
    return oracledb.DatabaseError(SimpleNamespace(code=code, message=f"ORA-{code:05d}"))


class CatalogTests(unittest.TestCase):
    """Every provider declares unique page ids, a live dashboard, and views that resolve."""

    def test_page_catalogs(self) -> None:
        for plugin in (MariaDBConnector(), PostgreSqlConnector(), OracleConnector(), ClickHouseConnector(), QuestDbConnector(),
                       InfluxDBConnector(), TimescaleDBConnector()):
            with self.subTest(plugin.id):
                pages = plugin.administration.pages
                self.assertEqual(len({page.id for page in pages}), len(pages))
                self.assertIn("live", {page.kind for page in pages})
                self.assertNotIn("planned", {page.kind for page in pages})


class MariaDbTests(unittest.TestCase):
    def test_status_dashboard_and_reused_pages(self) -> None:
        status = [("Threads_connected", "4"), ("Bytes_received", "100"), ("Bytes_sent", "200"), ("Questions", "50"),
                  ("Com_select", "30"), ("Innodb_buffer_pool_pages_total", "1000"), ("Innodb_buffer_pool_pages_free", "250"),
                  ("wsrep_local_recv_queue", "2")]
        connection = FakeConnection({"SHOW GLOBAL STATUS": status, "SHOW GRANTS": [("GRANT USAGE ON *.* TO `app`@`%`",)],
                                     "CURRENT_USER": [("app@%",)]})
        administration = MariaDBConnector().administration
        metrics = by_id(administration.read(connection, "dashboard"))
        self.assertEqual((metrics["threads_connected"].value, metrics["threads_connected"].kind), (4, "gauge"))
        self.assertEqual(metrics["com_select"].kind, "counter")
        self.assertEqual(metrics["innodb_buffer_usage"].value, 75.0)
        self.assertEqual(metrics["wsrep_local_recv_queue"].scope, "This node")
        self.assertIn("Not reported", metrics["com_delete"].restriction)
        grants = administration.read(connection, "users-privileges")
        self.assertEqual(grants.rows[0], ["app@%", "GRANT USAGE ON *.* TO `app`@`%`"])
        self.assertEqual(connection.open_cursors, 0)

    def test_denied_status_is_explained_per_metric(self) -> None:
        connection = FakeConnection({"SHOW GLOBAL": pymysql.err.OperationalError(1227, "Access denied")})
        metrics = by_id(MariaDBConnector().administration.read(connection, "server-status"))
        self.assertEqual(metrics["Server version"].restriction, "Access denied for this account")
        self.assertNotIn("Galera cluster status", metrics)
        connection.script = {"SHOW GLOBAL": pymysql.err.OperationalError(2013, "Lost connection")}
        with self.assertRaises(pymysql.err.OperationalError):
            MariaDBConnector().administration.read(connection, "dashboard")


class PostgreSqlTests(unittest.TestCase):
    def test_server_status_marks_protected_settings(self) -> None:
        connection = FakeConnection({
            "current_setting('server_version')": [("16.4", "shop", "reporter", None, 5432, "2026-12-01 08:00:00+00", 3600, 100,
                                                   8192, 7, "UTF8", "UTC", False)],
            "FROM pg_settings WHERE name = ANY": [("config_file", "/etc/postgresql/postgresql.conf")],
        })
        metrics = by_id(PostgreSqlConnector().administration.read(connection, "server-status"))
        self.assertEqual(metrics["Server address"].value, "Local socket")
        self.assertEqual((metrics["Database size"].value, metrics["Database size"].scope), (8192, "Connected database"))
        self.assertEqual(metrics["Configuration file"].value, "/etc/postgresql/postgresql.conf")
        self.assertIn("pg_read_all_settings", metrics["Data directory"].restriction)
        self.assertEqual(metrics["Role"].value, "Primary")
        self.assertEqual(connection.open_cursors, 0)

    def test_dashboard_and_tables(self) -> None:
        connection = FakeConnection({
            "FROM pg_stat_database": [(1000, 5, 1, 9000, 1000, 0)],
            "count(*) FILTER": [(2, 9, 1)],
            "FROM pg_roles": [("reporter", "Current login", False, False, False, True, False, False)],
        })
        administration = PostgreSqlConnector().administration
        metrics = by_id(administration.read(connection, "dashboard"))
        self.assertEqual((metrics["xact_commit"].kind, metrics["xact_commit"].scope), ("counter", "All databases in the cluster"))
        self.assertEqual((metrics["cache_hit"].kind, metrics["cache_hit"].parts), ("ratio", ("blks_hit", "blks_read")))
        self.assertEqual(metrics["active"].value, 2)
        roles = administration.read(connection, "roles")
        self.assertEqual(roles.rows[0][:3], ["reporter", "Current login", "No"])

    def test_unreadable_statistics_are_explained_and_not_polled_again(self) -> None:
        denied = psycopg.errors.InsufficientPrivilege("permission denied for view pg_stat_database")
        connection = FakeConnection({"FROM pg_stat_database": denied, "count(*) FILTER": [(1, 1, 0)]})
        administration = PostgreSqlConnector().administration
        for _ in range(3):
            metrics = by_id(administration.read(connection, "dashboard"))
        self.assertTrue(metrics["xact_commit"].restriction)
        self.assertTrue(metrics["cache_hit"].restriction)
        self.assertEqual(metrics["active"].value, 1)
        self.assertEqual(sum("pg_stat_database" in sql for sql in connection.executed), 1)

    def test_failure_classification(self) -> None:
        plugin = PostgreSqlConnector()
        self.assertEqual(plugin.metadata_failure(psycopg.errors.InsufficientPrivilege("denied")), "unauthorized")
        self.assertEqual(plugin.metadata_failure(psycopg.OperationalError("closed")), "disconnected")


class TimescaleTests(unittest.TestCase):
    def test_extension_pages_and_dashboard(self) -> None:
        connection = FakeConnection({
            "FROM timescaledb_information.hypertables": [("public", "metrics", 1, 12, True, 1 << 20)],
            "is_compressed) FROM timescaledb_information.chunks": [(12, 8)],
            "count(*) FILTER (WHERE s.last_run_status": [(1, 7200)],
            "FROM pg_stat_database": [(1, 0, 0, 1, 0, 0)], "count(*) FILTER (WHERE state": [(0, 1, 0)],
        })
        administration = TimescaleDBConnector().administration
        table = administration.read(connection, "hypertables")
        self.assertEqual(table.rows[0], ["public", "metrics", 1, 12, "Yes", 1 << 20])
        metrics = by_id(administration.read(connection, "dashboard"))
        self.assertEqual((metrics["compressed"].value, metrics["failed"].value, metrics["stale"].value), (8, 1, 7200))
        self.assertIn("xact_commit", metrics)

    def test_missing_extension_keeps_postgresql_pages(self) -> None:
        missing = psycopg.errors.UndefinedTable('relation "timescaledb_information.jobs" does not exist')
        connection = FakeConnection({"timescaledb_information": missing, "FROM pg_stat_database": [(1, 0, 0, 1, 0, 0)],
                                     "count(*) FILTER (WHERE state": [(0, 1, 0)]})
        administration = TimescaleDBConnector().administration
        table = administration.read(connection, "policy-jobs")
        self.assertEqual(table.rows, [])
        self.assertIn("extension is not installed", table.scope)
        metrics = by_id(administration.read(connection, "dashboard"))
        self.assertIn("extension", metrics["chunks"].restriction)
        self.assertEqual(metrics["xact_commit"].value, 1)


class OracleTests(unittest.TestCase):
    def test_instance_status_without_catalog_privileges(self) -> None:
        connection = FakeConnection({"sys_context": [("ORCLCDB", "db01", "ORCLCDB", "ORCLPDB1", "APP", "orclpdb1")],
                                     "v$instance": oracle_error(942), "v$database": oracle_error(942)}, version="19.24.0.0.0")
        metrics = by_id(OracleConnector().administration.read(connection, "instance-status"))
        self.assertEqual((metrics["Server version"].value, metrics["Container"].value), ("19.24.0.0.0", "ORCLPDB1"))
        self.assertIn("V$INSTANCE", metrics["Uptime"].restriction)
        self.assertIn("V$DATABASE", metrics["Open mode"].restriction)

    def test_dashboard_counters_and_wait_classes(self) -> None:
        connection = FakeConnection({"FROM v$sysstat": [("execute count", 500), ("redo size", 1 << 20)],
                                     "FROM v$session": [(12, 3)], "v$system_wait_class": [("User I/O", 4500), ("Commit", 20)]})
        metrics = by_id(OracleConnector().administration.read(connection, "dashboard"))
        self.assertEqual((metrics["executions"].value, metrics["executions"].kind), (500, "counter"))
        self.assertEqual(metrics["active"].value, 3)
        self.assertEqual((metrics["wait:User I/O"].value, metrics["wait:User I/O"].unit), (4500, "ms"))
        self.assertNotIn("wait:Network", metrics)
        self.assertIn("Not reported", metrics["commits"].restriction)

    def test_restricted_sessions_page_and_failure_classification(self) -> None:
        connection = FakeConnection({"FROM v$session": oracle_error(1031)})
        table = OracleConnector().administration.read(connection, "sessions")
        self.assertEqual(table.rows, [])
        self.assertIn("V$SESSION", table.scope)
        plugin = OracleConnector()
        self.assertEqual(plugin.metadata_failure(oracle_error(1031)), "unauthorized")
        self.assertEqual(plugin.metadata_failure(oracle_error(3113)), "disconnected")
        with self.assertRaises(Exception):
            OracleConnector().administration.read(FakeConnection({"FROM v$session": oracle_error(600)}), "sessions")


class ClickHouseTests(unittest.TestCase):
    def client(self, script: dict[str, Any]) -> MagicMock:
        client = MagicMock()

        def execute(sql: str, params: Any = None, settings: Any = None) -> list:
            self.assertEqual(settings, {"max_execution_time": 10})
            for fragment, result in script.items():
                if fragment in sql:
                    if isinstance(result, BaseException):
                        raise result
                    return result
            raise AssertionError(sql)

        client.execute.side_effect = execute
        return client

    def test_dashboard_series(self) -> None:
        from clickhouse_driver.errors import ServerException
        client = self.client({"FROM system.events": [("InsertedRows", 5000)], "FROM (SELECT count() AS cnt": [(120, 40)],
                              "FROM system.merges": [(2,)], "FROM system.replication_queue": ServerException("denied", code=497),
                              "quantilesExact": [([12.0, 250.0], 40)]})
        metrics = by_id(ClickHouseConnector().administration.read(client, "dashboard"))
        self.assertEqual((metrics["InsertedRows"].value, metrics["InsertedRows"].kind), (5000, "counter"))
        self.assertEqual(metrics["FailedQuery"].value, 0)
        self.assertEqual(metrics["largest"].value, 40)
        self.assertIn("system.replication_queue", metrics["depth"].restriction)
        self.assertEqual((metrics["p50"].value, metrics["p95"].value), (12, 250))

    def test_tables_and_views(self) -> None:
        client = self.client({"FROM system.parts": [("db", "events", 301, 10, 2048, "2026-12-07 10:00:00")],
                              "FROM system.replication_queue": []})
        administration = ClickHouseConnector().administration
        self.assertEqual(dict(next(p for p in administration.pages if p.id == "parts-merges").views)["merges"], "Running merges")
        self.assertEqual(administration.read(client, "parts-merges").rows[0][:3], ["db", "events", 301])
        queue = administration.read(client, "replication-queues")
        self.assertEqual(queue.rows, [])
        self.assertIn("No rows means", queue.scope)

    def test_failure_classification(self) -> None:
        from clickhouse_driver.errors import NetworkError, ServerException
        plugin = ClickHouseConnector()
        self.assertEqual(plugin.metadata_failure(ServerException("denied", code=497)), "unauthorized")
        self.assertEqual(plugin.metadata_failure(NetworkError("closed")), "disconnected")


class QuestDbTests(unittest.TestCase):
    WAL = {"columns": ["name", "suspended", "writerTxn", "sequencerTxn", "errorTag"],
           "rows": [["trades", False, 10, 15, None], ["quotes", True, 3, 9, "DISK FULL"], ["ticks", False, 7, 7, None]]}

    def test_wal_pages_and_dashboard(self) -> None:
        connection = FakeConnection({"wal_tables()": self.WAL})
        administration = QuestDbConnector().administration
        table = administration.read(connection, "ingestion-wal")
        self.assertEqual(table.rows[0], ["quotes", "Yes", 3, 9, 6, "DISK FULL"])
        suspended = administration.read(connection, "suspended-tables")
        self.assertEqual([row[0] for row in suspended.rows], ["quotes"])
        metrics = by_id(administration.read(connection, "dashboard"))
        self.assertEqual((metrics["pending"].value, metrics["largest"].value, metrics["suspended"].value), (11, 6, 1))

    def test_partitions_use_catalog_names_safely(self) -> None:
        tables = {"columns": ["table_name", "partitionBy"], "rows": [["o'clock", "DAY"], ["flat", "NONE"]]}
        connection = FakeConnection({"FROM tables()": tables, "table_partitions('o''clock')": [(3, 300, 4096, "a", "b")]})
        table = QuestDbConnector().administration.read(connection, "partitions")
        self.assertEqual(table.rows, [["o'clock", "DAY", 3, 300, 4096, "a", "b"]])

    def test_older_server_without_wal_function(self) -> None:
        connection = FakeConnection({"wal_tables()": psycopg.errors.InternalError_("unknown function name: wal_tables()")})
        metrics = by_id(QuestDbConnector().administration.read(connection, "dashboard"))
        self.assertIn("wal_tables()", metrics["pending"].restriction)
        connection.script = {"wal_tables()": psycopg.OperationalError("server closed the connection")}
        with self.assertRaises(psycopg.OperationalError):
            QuestDbConnector().administration.read(FakeConnection(connection.script), "ingestion-wal")


class InfluxDbTests(unittest.TestCase):
    def test_schema_browser_filters_before_paginating(self) -> None:
        plugin = InfluxDBConnector()
        connection = MagicMock()
        batch = MagicMock()
        batch.to_pylist.return_value = [{"catalog_db_schemas": [
            {"db_schema_name": "iox", "db_schema_tables": [
                {"table_name": name, "table_type": kind} for name, kind in
                [("b_2", "BASE TABLE"), ("a_1", "BASE TABLE"), ("c_3", "VIEW"), ("plain", "BASE TABLE")]
            ]}]}]
        connection.adbc_get_objects.return_value.__enter__.return_value = [batch]
        self.assertTrue(plugin.schema_browser())
        page = plugin.metadata(connection, MetadataRequest("tables", "iox", filter="_", limit=1))
        self.assertEqual((page.items, page.has_more), ([{"name": "a_1"}], True))
        page = plugin.metadata(connection, MetadataRequest("tables", "iox", filter="_", offset=1, limit=1))
        self.assertEqual((page.items, page.has_more), ([{"name": "b_2"}], False))

    def test_recent_queries_and_dashboard_from_retained_history(self) -> None:
        rows = [["2026-12-07T10:00:0%d" % i, "sql", i != 3, False, timedelta(milliseconds=10 * (i + 1)), "SELECT %d" % i] for i in range(5)]
        connection = FakeConnection({"FROM system.queries": {"columns": ["issue_time", "query_type", "success", "running",
                                                                         "end2end_duration", "query_text"], "rows": rows}})
        plugin = InfluxDBConnector()
        table = plugin.administration.read(connection, "recent-queries")
        self.assertEqual(table.columns, ("Issued", "Type", "Succeeded", "Running", "Duration (ms)", "Query"))
        self.assertEqual(table.rows[1][4], "20.0")
        metrics = by_id(plugin.administration.read(connection, "dashboard"))
        self.assertEqual((metrics["retained"].value, metrics["failed"].value, metrics["p50"].value), (5, 1, 30.0))
        self.assertEqual(metrics["since"].value, "2026-12-07T10:00:00")

    def test_deployment_without_system_queries(self) -> None:
        plugin = InfluxDBConnector()
        connection = FakeConnection({"FROM system.queries": plugin.api.ProgrammingError("table 'system.queries' not found", status_code=AdbcStatusCode.NOT_FOUND)})
        table = plugin.administration.read(connection, "recent-queries")
        self.assertIsInstance(table, AdministrationTable)
        self.assertIn("system.queries", table.scope)


class ProviderApiTests(unittest.TestCase):
    """The shared session API serves any provider's catalog and live pages without engine-specific branches."""

    def test_live_page_over_http(self) -> None:
        manager = MagicMock()
        session = manager.get.return_value
        session.closed, session.lock, session.plugin = False, Lock(), PostgreSqlConnector()
        session.connection = FakeConnection({"FROM pg_stat_database": [(1, 0, 0, 5, 5, 0)], "count(*) FILTER (WHERE state": [(1, 2, 0)]})
        app = FastAPI()
        app.include_router(create_sql_router(manager))
        with TestClient(app) as client:
            catalog = client.get("/api/sessions/s/administration").json()
            self.assertEqual(catalog[-1], {"id": "dashboard", "label": "Dashboard", "group": "Performance", "kind": "live", "views": []})
            sample = client.get("/api/sessions/s/administration/pages/dashboard").json()
            ratio = next(m for m in sample["metrics"] if m["id"] == "cache_hit")
            self.assertEqual((ratio["kind"], ratio["parts"], ratio["unit"]), ("ratio", ["blks_hit", "blks_read"], "%"))
            session.connection.script = {"FROM pg_stat_activity": psycopg.OperationalError("closed")}
            self.assertEqual(client.get("/api/sessions/s/administration/pages/sessions").status_code, 503)
            session.connection.script = {"FROM pg_stat_activity": psycopg.errors.InsufficientPrivilege("denied")}
            denied = client.get("/api/sessions/s/administration/pages/sessions").json()["table"]
            self.assertIn("cannot read", denied["scope"])
            self.assertFalse(session.lock.locked())


if __name__ == "__main__":
    unittest.main()
