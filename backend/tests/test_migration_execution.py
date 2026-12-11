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

import re
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import Mock
from uuid import uuid4

import pymysql
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.migrations import create_migrations_router
from app.database.connection_store import ConnectionProfile
from app.database.session import SqlSession
from app.migration import execution, sqltext
from app.migration.conversion import object_key, plan_fingerprint
from app.migration.execution import Execution, ExecutionRefused, ExecutionStore, summarize
from app.migration.jobs import FINAL_STATUSES, JobRunner
from app.migration.projects import ProjectStore
from app.plugins.base import ConnectorPlugin, MetadataPage, MetadataRequest
from app.plugins.loader import PluginRegistry, load_plugins

MYSQL = load_plugins().for_type("mysql")
_CREATE = re.compile(r"CREATE (TABLE|VIEW) `([^`]+)`\.`([^`]+)`")
_DROP = re.compile(r"DROP (TABLE|VIEW) `([^`]+)`\.`([^`]+)`")


class Target:
    """An in-memory MySQL-like server: CREATE/DROP change its catalog; statements containing FAIL or SLOW misbehave."""

    def __init__(self, instance: str = "uuid-target") -> None:
        self.instance = instance
        self.objects: dict[tuple[str, str], str] = {}
        self.schemas: set[str] = set()
        self.executed: list[str] = []
        self.release = threading.Event()
        self.release.set()

    def cursor(self) -> "Cursor":
        return Cursor(self)


class Cursor:
    description = None

    def __init__(self, target: Target) -> None:
        self.target = target

    def execute(self, sql: str, params: Any = None) -> None:
        self.target.executed.append(sql)
        if "SLOW" in sql:
            self.target.release.wait(5)
        if "FAIL" in sql:
            raise pymysql.err.ProgrammingError(1064, "You have an error in your SQL syntax")
        if match := re.match(r"CREATE SCHEMA IF NOT EXISTS `([^`]+)`", sql):
            self.target.schemas.add(match.group(1))
        elif match := _CREATE.match(sql):
            self.target.objects[(match.group(2), match.group(3))] = match.group(1).lower()
        elif match := _DROP.match(sql):
            self.target.objects.pop((match.group(2), match.group(3)), None)

    def nextset(self) -> bool:
        return False

    def close(self) -> None:
        pass


class FakeDesigner:
    def quote_identifier(self, name: str) -> str:
        return MYSQL.table_designer().quote_identifier(name)


class FakeTargetPlugin(ConnectorPlugin):
    id = "mysql"
    name = "MySQL"
    sql_dialect = "mysql"

    def __init__(self, target: Target) -> None:
        self.target = target
        self.cancelled = 0

    def connect(self, *args): return self.target
    def describe_columns(self, description): return []
    def error_details(self, error): return MYSQL.error_details(error)
    def migration_support(self): return True
    def schema_browser(self): return True
    def table_designer(self): return FakeDesigner()

    def cancel(self, connection, host, port, username, password):
        self.cancelled += 1
        self.target.release.set()
        return True

    def migration_probe(self, connection, role):
        return {"identity": {"instance": self.target.instance, "database": None}, "settings": {}, "notes": [],
                "checks": [{"id": "create", "label": "Create tables", "status": "granted", "required": True, "detail": ""}]}

    def metadata(self, connection, request: MetadataRequest) -> MetadataPage:
        if request.kind == "schemas":
            names = self.target.schemas | {schema for schema, _ in self.target.objects}
            return MetadataPage([{"name": name} for name in sorted(names)], False)
        if request.kind == "foreignKeys":
            return MetadataPage([], False)
        kind = {"tables": "table", "views": "view"}.get(request.kind)
        return MetadataPage([{"name": name} for (schema, name), item in self.target.objects.items() if schema == request.schema and item == kind], False)


def session_for(plugin: FakeTargetPlugin) -> SqlSession:
    profile = ConnectionProfile(id="t", name="Target", type="mysql", host="localhost", port=3306, username="root")
    return SqlSession(session_id="target-session", connection=plugin.target, profile=profile, plugin=plugin)


def item(name: str, statements: list[str], kind: str = "table", **extra: Any) -> dict[str, Any]:
    return {"key": object_key("shop", kind, name), "label": f"shop.{name}", "statements": statements, "manual": False, "kind": kind,
            "routineKind": None, "schema": "shop", "name": name, "dependsOn": [], **extra}


def plan() -> list[dict[str, Any]]:
    return [
        {"id": "schemas", "label": "Schemas", "items": [{"key": object_key("shop", "schema"), "label": "shop", "kind": "schema", "schema": "shop",
                                                        "name": "shop", "statements": ["CREATE SCHEMA IF NOT EXISTS `shop`;"]}]},
        {"id": "tables", "label": "Tables", "items": [
            item("customers", ["CREATE TABLE `shop`.`customers` (id INT)"]),
            item("orders", ["CREATE TABLE `shop`.`orders` (id INT)"], dependsOn=[object_key("shop", "table", "customers")])]},
        {"id": "foreign-keys", "label": "Foreign keys", "items": [
            item("orders", ["ALTER TABLE `shop`.`orders` ADD CONSTRAINT fk FOREIGN KEY (id) REFERENCES `shop`.`customers` (id)"],
                 dependsOn=[object_key("shop", "table", "customers")])]},
        {"id": "views", "label": "Views", "items": [item("v", ["CREATE VIEW `shop`.`v` AS SELECT 1"], kind="view")]},
    ]


class ExecutionTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.store = ExecutionStore(Path(self.folder.name))
        self.target = Target()
        self.plugin = FakeTargetPlugin(self.target)
        self.session = session_for(self.plugin)

    def tearDown(self):
        self.folder.cleanup()

    def run_plan(self, phases=None, expected=None, **options) -> dict[str, Any]:
        phases = phases or plan()
        work = Execution(execution_id=str(uuid4()), project_id="p", session=self.session, store=self.store,
                         entries=execution.prepare(phases, plan_fingerprint(phases)), fingerprint=plan_fingerprint(phases),
                         expected=expected or {"instance": "uuid-target", "database": None}, mode=options.pop("mode", "schema-only"), **options)
        runner = JobRunner(1)
        try:
            job, _ = runner.start("create-target", work.execution_id, ["s"], work)
            while runner.get(job.id)["status"] not in FINAL_STATUSES:
                time.sleep(0.01)
        finally:
            runner.shutdown()
        return summarize(self.store.read(work.execution_id))

    def statuses(self, result: dict[str, Any]) -> dict[str, str]:
        return {entry["id"]: entry["status"] for entry in result["items"]}

    def test_creates_in_order_verifies_and_journals(self):
        result = self.run_plan()
        self.assertEqual(result["status"], "completed")
        self.assertEqual(set(self.statuses(result).values()), {"succeeded"})
        self.assertEqual(self.target.executed[0], "CREATE SCHEMA IF NOT EXISTS `shop`;")
        self.assertEqual(result["verification"], {"passed": 5, "failed": 0, "unavailable": 0})  # schema, two tables, keys, view
        self.assertTrue(all(entry["durationMs"] is not None for item in result["items"] for entry in item["results"]))

    def test_existing_objects_follow_the_policy(self):
        self.run_plan()
        executed = len(self.target.executed)
        refused = self.run_plan()
        self.assertEqual(refused["status"], "failed")
        self.assertIn("already exist", refused["error"])
        self.assertEqual(len(self.target.executed), executed)  # nothing was written
        skipped = self.run_plan(existing_policy="skip")
        self.assertEqual(skipped["status"], "completed-with-warnings")
        self.assertEqual(self.statuses(skipped)[f"tables:{object_key('shop', 'table', 'orders')}"], "skipped")
        self.assertEqual(self.statuses(skipped)[f"foreign-keys:{object_key('shop', 'table', 'orders')}"], "skipped")
        unconfirmed = self.run_plan(existing_policy="drop", confirmed_drops=frozenset({object_key("shop", "table", "orders")}))
        self.assertIn("not confirmed", unconfirmed["error"])
        everything = frozenset({object_key("shop", "table", "orders"), object_key("shop", "table", "customers"), object_key("shop", "view", "v")})
        dropped = self.run_plan(existing_policy="drop", confirmed_drops=everything)
        self.assertEqual(dropped["status"], "completed")
        drops = [entry for entry in dropped["items"] if entry["phase"] == "drop"]
        self.assertEqual([entry["statements"][0] for entry in drops][0], "DROP VIEW `shop`.`v`")  # views before tables
        self.assertEqual(len(drops), 3)

    def test_errors_stop_or_skip_dependents(self):
        phases = plan()
        phases[1]["items"][0]["statements"] = ["CREATE TABLE `shop`.`customers` FAIL"]
        stopped = self.run_plan(phases)
        self.assertEqual(stopped["status"], "partially-applied")  # the schema was created before the failure
        self.assertEqual(self.statuses(stopped)[f"views:{object_key('shop', 'view', 'v')}"], "not-run")
        self.target.objects.clear()
        continued = self.run_plan(phases, error_policy="continue")
        statuses = self.statuses(continued)
        self.assertEqual(statuses[f"tables:{object_key('shop', 'table', 'orders')}"], "skipped")
        self.assertEqual(statuses[f"views:{object_key('shop', 'view', 'v')}"], "succeeded")
        failed = next(entry for entry in continued["items"] if entry["status"] == "failed")
        self.assertIn("SQL syntax", failed["results"][0]["error"])

    def test_keys_and_triggers_wait_for_the_data_transfer(self):
        result = self.run_plan(mode="schema-and-data")
        self.assertEqual(result["status"], "completed-with-warnings")
        self.assertEqual(self.statuses(result)[f"foreign-keys:{object_key('shop', 'table', 'orders')}"], "deferred")
        self.assertFalse(any("FOREIGN KEY" in sql for sql in self.target.executed))

    def test_another_server_or_another_plan_is_refused(self):
        drift = self.run_plan(expected={"instance": "uuid-somewhere-else", "database": None})
        self.assertEqual(drift["status"], "failed")
        self.assertEqual(self.target.executed, [])
        with self.assertRaises(ExecutionRefused):
            execution.prepare(plan(), "0" * 64)

    def test_manual_sql_runs_as_its_statements(self):
        phases = plan()
        phases[3]["items"][0].update(manual=True, statements=["DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$\nDELIMITER ;\n"
                                                              "CREATE VIEW `shop`.`v` AS SELECT 2;"])
        result = self.run_plan(phases)
        view = next(entry for entry in result["items"] if entry["phase"] == "views")
        self.assertEqual([entry["sql"] for entry in view["results"]], ["CREATE PROCEDURE p() BEGIN SELECT 1; END", "CREATE VIEW `shop`.`v` AS SELECT 2"])

    def test_restarts_leave_uncertain_statements_and_are_never_replayed(self):
        execution_id = str(uuid4())
        self.store.append(execution_id, {"type": "start", "executionId": execution_id, "projectId": "p", "fingerprint": "f", "target": {},
                                         "options": {}, "items": [{"id": "tables:x", "key": "x", "phase": "tables", "label": "x", "kind": "table",
                                                                   "statements": ["CREATE TABLE x"]}]})
        self.store.append(execution_id, {"type": "statement", "item": "tables:x", "index": 0, "sql": "CREATE TABLE x", "status": "started"})
        self.assertEqual(summarize(self.store.read(execution_id), "running")["status"], "running")
        self.assertEqual(self.store.recover(), [execution_id])
        self.assertEqual(self.store.recover(), [])
        result = summarize(self.store.read(execution_id))
        self.assertEqual(result["status"], "interrupted")
        self.assertEqual(result["uncertain"], ["tables:x"])
        self.assertEqual(result["items"][0]["results"][0]["status"], "uncertain")


class ScriptSplittingTests(unittest.TestCase):
    def test_mysql_scripts(self):
        self.assertEqual(sqltext.split_script("CREATE TABLE a (x int);\n-- c; d\nINSERT INTO a VALUES (';', 'it''s');", "mysql"),
                         ["CREATE TABLE a (x int)", "-- c; d\nINSERT INTO a VALUES (';', 'it''s')"])
        self.assertEqual(sqltext.split_script("CREATE DEFINER=`a`@`%` PROCEDURE p() BEGIN SELECT 1; SELECT 2; END;", "mysql"),
                         ["CREATE DEFINER=`a`@`%` PROCEDURE p() BEGIN SELECT 1; SELECT 2; END"])
        self.assertEqual(sqltext.split_script("DELIMITER //\nCREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET @x = 1; END//\n"
                                              "DELIMITER ;\nSELECT 1;", "mysql"),
                         ["CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET @x = 1; END", "SELECT 1"])

    def test_tsql_batches(self):
        self.assertEqual(sqltext.split_script("CREATE TABLE a (x int); INSERT a VALUES (1)\ngo\nCREATE VIEW v AS SELECT 'GO' AS g\nGO -- end",
                                              "tsql"), ["CREATE TABLE a (x int); INSERT a VALUES (1)", "CREATE VIEW v AS SELECT 'GO' AS g"])


class ExecutionApiTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.target = Target()
        self.plugin = FakeTargetPlugin(self.target)
        self.session = session_for(self.plugin)
        sessions = Mock()
        sessions.get.side_effect = lambda session_id: self.session if session_id == "target-session" else None
        self.runner = JobRunner(2)
        app = FastAPI()
        app.include_router(create_migrations_router(ProjectStore(Path(self.folder.name)), sessions, self.runner, PluginRegistry([self.plugin])))
        self.client = TestClient(app)

    def tearDown(self):
        self.target.release.set()
        self.runner.shutdown()
        self.folder.cleanup()

    def body(self, phases=None, **extra):
        phases = phases or plan()
        return {"key": extra.pop("key", "p/1"), "projectId": "p", "sessionId": "target-session", "mode": "schema-only",
                "expected": {"instance": "uuid-target"}, "phases": phases, "approvedFingerprint": plan_fingerprint(phases),
                "options": {"existing": "fail", "errors": "stop", "verify": True}, **extra}

    def wait(self, execution_id: str) -> dict[str, Any]:
        for _ in range(500):
            status = self.client.get(f"/api/migrations/executions/{execution_id}").json()
            if status["status"] not in ("running", "cancelling"):
                return status
            time.sleep(0.01)
        raise AssertionError("execution did not finish")

    def test_preflight_execute_and_repeat(self):
        preflight = self.client.post("/api/migrations/preflight", json={"sessionId": "target-session", "expected": {"instance": "uuid-target"},
                                                                        "phases": plan()}).json()
        self.assertEqual((preflight["problems"], preflight["existing"]), ([], []))
        started = self.client.post("/api/migrations/executions", json=self.body())
        self.assertEqual(started.status_code, 202, started.text)
        execution_id = started.json()["execution"]["id"]
        again = self.client.post("/api/migrations/executions", json=self.body()).json()
        self.assertFalse(again["created"])
        self.assertEqual(again["execution"]["id"], execution_id)
        self.assertEqual(self.wait(execution_id)["status"], "completed")
        self.assertEqual(self.target.executed.count("CREATE TABLE `shop`.`orders` (id INT)"), 1)

    def test_refusals(self):
        self.assertEqual(self.client.post("/api/migrations/executions", json=self.body(mode="sql-export")).status_code, 400)
        changed = self.body()
        changed["phases"][1]["items"][0]["statements"] = ["DROP TABLE everything"]
        self.assertEqual(self.client.post("/api/migrations/executions", json=changed).status_code, 409)
        self.assertEqual(self.client.post("/api/migrations/executions", json=self.body(sessionId="gone")).status_code, 404)

    def test_cancel_interrupts_the_running_statement(self):
        phases = plan()
        phases[1]["items"][0]["statements"] = ["CREATE TABLE `shop`.`customers` (id INT) SLOW"]
        self.target.release.clear()
        execution_id = self.client.post("/api/migrations/executions", json=self.body(phases)).json()["execution"]["id"]
        for _ in range(500):
            if any("SLOW" in sql for sql in self.target.executed):
                break
            time.sleep(0.01)
        self.assertEqual(self.client.post("/api/migrations/executions", json=self.body(phases, key="p/2")).status_code, 409)  # same target
        self.client.post(f"/api/migrations/executions/{execution_id}/cancel")
        final = self.wait(execution_id)
        self.assertEqual(self.plugin.cancelled, 1)
        self.assertEqual(final["status"], "partially-applied")  # the schema statement stays applied
        self.assertNotIn("CREATE VIEW `shop`.`v` AS SELECT 1", self.target.executed)


if __name__ == "__main__":
    unittest.main()
