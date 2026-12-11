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

import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pymysql
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.migrations import create_migrations_router
from app.database.connection_store import ConnectionProfile
from app.database.session import SqlSession
from app.migration import discovery
from app.migration.jobs import FINAL_STATUSES, JobConflict, JobControl, JobRunner
from app.migration.projects import ProjectError, ProjectStore
from app.plugins.base import ConnectorPlugin, MetadataPage, MetadataRequest
from app.plugins.loader import PluginRegistry, load_plugins
from app.plugins.table_designer import ColumnDraft, Computed, DesignerContext, TableDraft

PLUGINS = load_plugins()
MYSQL = PLUGINS.for_type("mysql")
SQLSERVER = PLUGINS.for_type("sqlserver")


def wait_final(runner: JobRunner, job_id: str, timeout: float = 5.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        job = runner.get(job_id)
        if job and job["status"] in FINAL_STATUSES:
            return job
        time.sleep(0.01)
    raise AssertionError(f"job {job_id} did not finish")


# -- fakes ---------------------------------------------------------------------------------------------------------


class FakeDesigner:
    def __init__(self, broken: set[str]) -> None:
        self.broken = broken

    def discover(self, connection: Any) -> DesignerContext:
        return DesignerContext(product="FakeSQL", version=(8, 0, 36), version_text="8.0.36", details={"database": "shop"})

    def capabilities(self, context: DesignerContext) -> Any:
        return SimpleNamespace(dialect="mysql", case_insensitive_names=True, max_identifier_length=64)

    def read_table(self, connection: Any, context: DesignerContext, schema: str, table: str) -> TableDraft:
        if table in self.broken:
            raise pymysql.err.OperationalError(1142, f"SELECT command denied for table '{table}'")
        columns = (ColumnDraft(id="c1", name="id", type_id="int", primary_key=True),
                   ColumnDraft(id="c3", name="doubled", type_id=None, computed=Computed("[id] * 2", persisted=True)))
        if table != "customers":
            columns += (ColumnDraft(id="c2", name="shape", type_id=None),)
        return TableDraft(schema=schema, name=table, columns=columns)


class FakePlugin(ConnectorPlugin):
    """A migration-capable engine whose catalog is a dictionary; driver errors are PyMySQL's."""

    id = "fake"
    name = "FakeSQL"
    sql_dialect = "mysql"

    def __init__(self, catalog: dict[str, dict[str, list[str]]], broken: set[str] | None = None, on_table=None) -> None:
        self.catalog = catalog
        self.designer = FakeDesigner(broken or set())
        self.on_table = on_table
        self.reads: list[str] = []

    def connect(self, *args): return Mock()
    def describe_columns(self, description): return []
    def error_details(self, error): return MYSQL.error_details(error)
    def metadata_failure(self, error): return MYSQL.metadata_failure(error)
    def schema_browser(self): return True
    def table_designer(self): return self.designer
    def migration_support(self): return True
    def migration_system_schemas(self): return frozenset({"mysql"})

    def metadata(self, connection: Any, request: MetadataRequest) -> MetadataPage:
        self.reads.append(request.kind)
        if request.kind == "schemas":
            names = sorted(self.catalog)
            items = [{"name": name, "charset": "utf8mb4"} for name in names]
        else:
            items = [{"name": name} for name in self.catalog.get(request.schema or "", {}).get(request.kind, [])]
        if request.kind == "tables" and self.on_table:
            self.on_table()
        page = items[request.offset:request.offset + request.limit]
        return MetadataPage(items=page, has_more=request.offset + request.limit < len(items))

    def migration_probe(self, connection: Any, role: str) -> dict[str, Any]:
        return {"identity": {"instance": "uuid-1", "database": None}, "settings": {}, "checks": [], "notes": []}

    def migration_object_definition(self, connection, schema, kind, name):
        return None if name.startswith("secret") else f"CREATE {kind.upper()} {name} ..."

    def migration_check_constraints(self, connection, schema, table):
        return [{"name": "ck_positive", "expression": "(id > 0)", "enabled": True}]


def session_for(plugin: ConnectorPlugin, session_id: str = "s1") -> SqlSession:
    profile = ConnectionProfile(id="c", name="Local", type=plugin.id, host="localhost", port=3306, username="root")
    return SqlSession(session_id=session_id, connection=Mock(), profile=profile, plugin=plugin)


CATALOG = {"shop": {"tables": ["orders", "customers", "audit"], "views": ["v_orders", "secret_view"], "procedures": ["refresh"],
                    "functions": []},
           "mysql": {"tables": ["user"]}}


# -- projects ------------------------------------------------------------------------------------------------------


class ProjectStoreTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.store = ProjectStore(Path(self.folder.name) / "projects")

    def tearDown(self):
        self.folder.cleanup()

    def test_create_save_reopen_and_revision_conflicts(self):
        document = self.store.create("Orders to SQL Server")
        project_id = document["project"]["id"]
        document["mode"] = "schema-only"
        saved = self.store.save(project_id, document, 0)
        self.assertEqual(saved["project"]["revision"], 1)
        self.assertEqual(self.store.open(project_id)["mode"], "schema-only")
        with self.assertRaises(ProjectError) as stale:
            self.store.save(project_id, document | {"mode": "data-only"}, 0)
        self.assertEqual(stale.exception.reason, "conflict")

    def test_credentials_are_never_written(self):
        document = self.store.create("p")
        document["source"] = {"connectionId": "abc", "password": "hunter2"}
        with self.assertRaises(ProjectError) as refused:
            self.store.save(document["project"]["id"], document, 0)
        self.assertIn("source.password", str(refused.exception))
        text = (self.store.directory / f"{document['project']['id']}.json").read_text(encoding="utf-8")
        self.assertNotIn("hunter2", text)

    def test_list_rename_duplicate_delete(self):
        first = self.store.create("Alpha")
        project_id = first["project"]["id"]
        first["executions"] = [{"id": "e1", "startedAt": "2026-01-01T00:00:00Z", "status": "completed"}]
        first["jobs"] = {"fetchSchemas": "job-1"}
        self.store.save(project_id, first, 0)
        self.store.rename(project_id, "Beta")
        copy = self.store.duplicate(project_id)
        self.assertEqual(copy["project"]["name"], "Beta copy")
        self.assertNotEqual(copy["project"]["id"], project_id)
        self.assertEqual(copy["executions"], [])
        self.assertNotIn("jobs", copy)
        self.assertEqual({card["name"] for card in self.store.list()}, {"Beta", "Beta copy"})
        self.assertEqual([record["projectName"] for record in self.store.history()], ["Beta"])
        self.store.delete(project_id)
        self.assertEqual([card["name"] for card in self.store.list()], ["Beta copy"])
        with self.assertRaises(ProjectError) as missing:
            self.store.open(project_id)
        self.assertEqual(missing.exception.reason, "missing")

    def test_unreadable_files_are_listed_with_the_reason(self):
        document = self.store.create("p")
        path = self.store.directory / f"{document['project']['id']}.json"
        path.write_text("{broken", encoding="utf-8")
        [card] = self.store.list()
        self.assertEqual(card["error"]["reason"], "corrupt")

    def test_ids_cannot_escape_the_folder(self):
        with self.assertRaises(ProjectError):
            self.store.open("../../etc/passwd")

    def test_unknown_versions_are_refused(self):
        document = self.store.create("p")
        with self.assertRaises(ProjectError):
            self.store.save(document["project"]["id"], {**document, "version": 99}, 0)


# -- jobs ----------------------------------------------------------------------------------------------------------


class JobRunnerTests(unittest.TestCase):
    def setUp(self):
        self.runner = JobRunner(max_workers=2)

    def tearDown(self):
        self.runner.shutdown()

    def test_same_key_returns_the_same_job(self):
        release = threading.Event()
        calls = []

        def work(control: JobControl):
            calls.append(1)
            release.wait(2)
            return {"ok": True}

        first, created = self.runner.start("list-schemas", "p:1", ["s1"], work)
        again, created_again = self.runner.start("list-schemas", "p:1", ["s1"], work)
        self.assertTrue(created)
        self.assertFalse(created_again)
        self.assertEqual(first.id, again.id)
        with self.assertRaises(JobConflict):
            self.runner.start("introspect", "p:2", ["s1"], work)
        release.set()
        self.assertEqual(wait_final(self.runner, first.id)["result"], {"ok": True})
        self.assertEqual(len(calls), 1)

    def test_cancel_is_cooperative_and_reported(self):
        started = threading.Event()

        def work(control: JobControl):
            started.set()
            while True:
                control.check_cancelled()
                time.sleep(0.005)

        job, _ = self.runner.start("introspect", "k", ["s"], work)
        started.wait(2)
        self.assertEqual(self.runner.cancel(job.id)["status"], "cancelling")
        final = wait_final(self.runner, job.id)
        self.assertEqual(final["status"], "cancelled")
        self.assertIsNone(final["result"])
        # A cancelled key may be started again.
        self.runner.start("introspect", "k", ["s"], lambda control: {})

    def test_failures_and_warnings_set_the_final_status(self):
        def failing(control: JobControl):
            raise RuntimeError("server went away")

        def warning(control: JobControl):
            control.log("warning", "one view is unreadable")
            return {}

        failed, _ = self.runner.start("a", "1", ["x"], failing)
        warned, _ = self.runner.start("b", "2", ["y"], warning)
        self.assertEqual(wait_final(self.runner, failed.id)["error"], "server went away")
        self.assertEqual(wait_final(self.runner, warned.id)["status"], "completed-with-warnings")

    def test_results_are_only_served_once_final(self):
        release = threading.Event()
        job, _ = self.runner.start("a", "1", ["x"], lambda control: (release.wait(2), {"data": 1})[1])
        self.assertNotIn("result", self.runner.get(job.id))
        release.set()
        self.assertEqual(wait_final(self.runner, job.id)["result"], {"data": 1})


# -- discovery -----------------------------------------------------------------------------------------------------


class DiscoveryTests(unittest.TestCase):
    def run_work(self, work) -> tuple[dict[str, Any], list[dict[str, str]]]:
        runner = JobRunner(max_workers=1)
        try:
            job, _ = runner.start("test", "k", ["s"], work)
            final = wait_final(runner, job.id)
        finally:
            runner.shutdown()
        if final["status"] == "failed":
            raise AssertionError(final["error"])
        return final["result"], final["log"]

    def test_schema_lists_mark_server_schemas(self):
        plugin = FakePlugin(CATALOG)
        result, _ = self.run_work(discovery.list_schemas(session_for(plugin), session_for(plugin, "s2")))
        self.assertEqual([(item["name"], item["system"]) for item in result["source"]["schemas"]], [("mysql", True), ("shop", False)])
        self.assertIn("target", result)
        self.assertIsNone(result["source"]["catalog"])

    def test_introspection_reports_failed_objects_and_keeps_going(self):
        plugin = FakePlugin(CATALOG, broken={"audit"})
        result, log = self.run_work(discovery.introspect(session_for(plugin), ["shop"]))
        [schema] = result["schemas"]
        tables = {table["name"]: table for table in schema["tables"]}
        self.assertEqual(tables["audit"]["status"], "failed")
        self.assertIn("denied", tables["audit"]["error"])
        self.assertEqual(tables["orders"]["status"], "warning")  # one column type could not be mapped
        self.assertEqual(tables["orders"]["notes"], ["Columns with types the plugin could not map: shape."])
        self.assertEqual(tables["customers"]["status"], "ok")  # a computed column has no type of its own to map
        self.assertEqual(tables["orders"]["definition"]["columns"][0]["name"], "id")
        self.assertEqual(tables["orders"]["checks"][0]["name"], "ck_positive")
        views = {view["name"]: view for view in schema["views"]}
        self.assertEqual(views["secret_view"]["status"], "warning")
        self.assertIsNone(views["secret_view"]["definition"])
        self.assertEqual(schema["routines"][0]["kind"], "procedure")
        self.assertTrue(any(entry["level"] == "error" and "audit" in entry["message"] for entry in log))

    def test_lost_connections_stop_the_introspection(self):
        plugin = FakePlugin(CATALOG)

        def lost(*_):
            raise pymysql.err.OperationalError(2013, "Lost connection to MySQL server during query")
        plugin.designer.read_table = lost
        runner = JobRunner(max_workers=1)
        try:
            job, _ = runner.start("introspect", "k", ["s"], discovery.introspect(session_for(plugin), ["shop"]))
            final = wait_final(runner, job.id)
        finally:
            runner.shutdown()
        self.assertEqual(final["status"], "failed")
        self.assertIn("Lost connection", final["error"])

    def test_cancelled_introspection_stops_between_objects(self):
        runner = JobRunner(max_workers=1)
        job_holder: dict[str, str] = {}
        known = threading.Event()
        plugin = FakePlugin(CATALOG, on_table=lambda: (known.wait(2), runner.cancel(job_holder["id"])))
        try:
            job, _ = runner.start("introspect", "k", ["s"], discovery.introspect(session_for(plugin), ["shop"]))
            job_holder["id"] = job.id
            known.set()
            final = wait_final(runner, job.id)
        finally:
            runner.shutdown()
        self.assertEqual(final["status"], "cancelled")

    def test_probe_combines_server_and_plugin_facts(self):
        result = discovery.probe(session_for(FakePlugin(CATALOG)), "target")
        self.assertEqual(result["product"], "FakeSQL")
        self.assertFalse(result["capabilities"]["transactionalDdl"])
        self.assertEqual(result["identity"]["instance"], "uuid-1")

    def test_engines_without_migration_support_are_refused(self):
        plugin = FakePlugin(CATALOG)
        plugin.migration_support = lambda: False
        with self.assertRaises(discovery.ProbeFailed) as refused:
            discovery.probe(session_for(plugin), "source")
        self.assertEqual(refused.exception.reason, "unsupported")


# -- plugin catalog queries ------------------------------------------------------------------------------------------


class Cursor:
    def __init__(self, answers):
        self.answers, self.executed, self.description, self._rows = list(answers), [], [], []

    def __enter__(self): return self
    def __exit__(self, *exc): return False

    def execute(self, sql, params=None):
        self.executed.append((sql, params))
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        names, self._rows = answer
        self.description = [(name, 253) for name in names]

    def fetchall(self): return self._rows
    def fetchone(self): return self._rows[0] if self._rows else None
    def close(self): pass


class PluginQueryTests(unittest.TestCase):
    def connection(self, *answers):
        cursor = Cursor(answers)
        connection = Mock(open=True)
        connection.cursor.return_value = cursor
        return connection, cursor

    def test_mysql_object_definitions_quote_hostile_names_without_formatting(self):
        connection, cursor = self.connection((["View", "Create View"], [("v", "CREATE VIEW `we``ird%s` AS SELECT 1")]))
        definition = MYSQL.migration_object_definition(connection, "sch`ema", "view", "we`ird%s")
        self.assertEqual(definition, "CREATE VIEW `we``ird%s` AS SELECT 1")
        self.assertEqual(cursor.executed, [("SHOW CREATE VIEW `sch``ema`.`we``ird%s`", None)])

    def test_mysql_probe_reads_grants_of_the_current_user(self):
        connection, cursor = self.connection(
            ([], [("db1", 3306, "app@%", None, "8.0.36", "MySQL Community", 0, "utf8mb4", "utf8mb4_0900_ai_ci", 67108864, "")]),
            ([], [("6c1f-uuid",)]),
            ([], [("SELECT",), ("INSERT",)]),
            ([], [("shop", "CREATE")]))
        probe = MYSQL.migration_probe(connection, "target")
        self.assertEqual(cursor.executed[2][1], ("'app'@'%'",))
        checks = {check["id"]: check for check in probe["checks"]}
        self.assertEqual(checks["insert"]["status"], "granted")
        self.assertEqual(checks["create"]["status"], "unknown")  # granted on one schema only
        self.assertEqual(checks["trigger"]["status"], "missing")
        self.assertEqual(probe["identity"]["instance"], "6c1f-uuid")

    def test_mysql_check_constraints_fall_back_on_older_servers(self):
        connection, _ = self.connection(pymysql.err.OperationalError(1109, "Unknown table 'CHECK_CONSTRAINTS'"))
        self.assertEqual(MYSQL.migration_check_constraints(connection, "shop", "orders"), [])
        connection, cursor = self.connection(pymysql.err.OperationalError(1054, "Unknown column 'tc.ENFORCED'"),
                                             ([], [("ck", "(`a` > 0)", "YES")]))
        self.assertEqual(MYSQL.migration_check_constraints(connection, "shop", "orders"),
                         [{"name": "ck", "expression": "(`a` > 0)", "enabled": True}])
        self.assertEqual(cursor.executed[1][1], ("shop", "orders"))

    @unittest.skipIf(SQLSERVER is None or SQLSERVER.availability() is not None, "pymssql is not installed")
    def test_sqlserver_definitions_use_parameters_and_quotename(self):
        connection, cursor = self.connection(([""], [("CREATE VIEW ...",)]))
        self.assertEqual(SQLSERVER.migration_object_definition(connection, "dbo", "view", "o'brien]"), "CREATE VIEW ...")
        sql, params = cursor.executed[0]
        self.assertIn("QUOTENAME(%s)", sql)
        self.assertEqual(params, ("dbo", "o'brien]"))


# -- API -----------------------------------------------------------------------------------------------------------


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.plugin = FakePlugin(CATALOG)
        self.session = session_for(self.plugin, "sess-1")
        sessions = Mock()
        sessions.get.side_effect = lambda session_id: self.session if session_id == "sess-1" else None
        self.runner = JobRunner(max_workers=1)
        app = FastAPI()
        app.include_router(create_migrations_router(ProjectStore(Path(self.folder.name)), sessions, self.runner, PluginRegistry([self.plugin])))
        self.client = TestClient(app)

    def tearDown(self):
        self.runner.shutdown()
        self.folder.cleanup()

    def test_project_lifecycle(self):
        created = self.client.post("/api/migrations/projects", json={"name": "  Shop  "})
        self.assertEqual(created.status_code, 201)
        document = created.json()
        project_id = document["project"]["id"]
        self.assertEqual(document["project"]["name"], "Shop")
        saved = self.client.put(f"/api/migrations/projects/{project_id}", json={"document": {**document, "mode": "sql-export"}, "baseRevision": 0})
        self.assertEqual(saved.json()["project"]["revision"], 1)
        stale = self.client.put(f"/api/migrations/projects/{project_id}", json={"document": document, "baseRevision": 0})
        self.assertEqual(stale.status_code, 409)
        home = self.client.get("/api/migrations").json()
        self.assertEqual(home["engines"], [{"id": "fake", "name": "FakeSQL", "available": True}])
        self.assertEqual(home["projects"][0]["mode"], "sql-export")
        self.assertEqual(self.client.delete(f"/api/migrations/projects/{project_id}").status_code, 204)
        self.assertEqual(self.client.get(f"/api/migrations/projects/{project_id}").status_code, 404)

    def test_jobs_start_once_report_and_serve_results(self):
        body = {"kind": "introspect", "key": "p:introspect:1", "sourceSessionId": "sess-1", "schemas": ["shop", "shop"]}
        started = self.client.post("/api/migrations/jobs", json=body).json()
        job_id = started["job"]["id"]
        wait_final(self.runner, job_id)
        again = self.client.post("/api/migrations/jobs", json=body).json()
        self.assertFalse(again["created"])
        self.assertEqual(again["job"]["id"], job_id)
        status = self.client.get(f"/api/migrations/jobs/{job_id}").json()
        self.assertNotIn("result", status)
        result = self.client.get(f"/api/migrations/jobs/{job_id}?result=true").json()["result"]
        self.assertEqual([schema["name"] for schema in result["schemas"]], ["shop"])
        self.assertEqual(self.client.get("/api/migrations/jobs/unknown").status_code, 404)

    def test_jobs_and_probes_need_a_live_session(self):
        body = {"kind": "list-schemas", "key": "k", "sourceSessionId": "gone"}
        self.assertEqual(self.client.post("/api/migrations/jobs", json=body).status_code, 404)
        probe = self.client.post("/api/migrations/probe", json={"sessionId": "sess-1", "role": "source"}).json()
        self.assertEqual(probe["type"], "probe")
        self.assertEqual(probe["probe"]["engine"], "fake")


if __name__ == "__main__":
    unittest.main()


# -- live (opt-in, read-only) ----------------------------------------------------------------------------------------


def _run_live(test: unittest.TestCase, session: SqlSession) -> None:
    """Probe, list and introspect a real server through the job runner. Only catalog queries are run."""
    probe = discovery.probe(session, "source")
    test.assertTrue(probe["version"])
    test.assertTrue(probe["identity"]["instance"])
    runner = JobRunner(max_workers=1)
    try:
        job, _ = runner.start("list-schemas", "live-list", [session.session_id], discovery.list_schemas(session, None))
        listed = wait_final(runner, job.id, timeout=60)
        test.assertIn(listed["status"], ("completed", "completed-with-warnings"), listed["error"])
        names = [item["name"] for item in listed["result"]["source"]["schemas"] if not item["system"]]
        if not names:
            test.skipTest("The login sees no user schema to introspect.")
        job, _ = runner.start("introspect", "live-introspect", [session.session_id], discovery.introspect(session, names[:1]))
        read = wait_final(runner, job.id, timeout=300)
        test.assertIn(read["status"], ("completed", "completed-with-warnings"), read["error"])
        test.assertEqual([schema["name"] for schema in read["result"]["schemas"]], names[:1])
    finally:
        runner.shutdown()
        session.close()


@unittest.skipUnless(os.getenv("SQL_LIVE_TEST") == "1", "Set SQL_LIVE_TEST=1 to test the configured MySQL database")
class LiveMySqlMigrationTests(unittest.TestCase):
    def test_probe_schema_list_and_introspection(self):
        from app.database.config import DatabaseConnectionConfig
        config = DatabaseConnectionConfig.from_environment()
        profile = config.seed_profile()
        _run_live(self, SqlSession.connect("live", profile, PLUGINS.for_type(profile.type), config.password, 1000))


@unittest.skipUnless(os.getenv("MSSQL_LIVE_TEST") == "1", "Set MSSQL_LIVE_TEST=1 and MSSQL_* settings to test SQL Server")
class LiveSqlServerMigrationTests(unittest.TestCase):
    def test_probe_schema_list_and_introspection(self):
        profile = ConnectionProfile(id="mssql-live", name="SQL Server", type="sqlserver", host=os.getenv("MSSQL_HOST", "127.0.0.1"),
                                    port=int(os.getenv("MSSQL_PORT", "1433")), username=os.getenv("MSSQL_USERNAME", "sa"),
                                    database=os.getenv("MSSQL_DATABASE", ""))
        _run_live(self, SqlSession.connect("live", profile, SQLSERVER, os.getenv("MSSQL_PASSWORD", ""), 1000))
