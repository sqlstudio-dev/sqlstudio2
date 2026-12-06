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

"""Opt-in checks using only connection-local variables and temporary tables."""
import os
import csv
import json
import tempfile
import unittest
from pathlib import Path

from app.database.config import DatabaseConnectionConfig
from app.database.connection_store import ConnectionStore
from app.database.session_manager import SessionManager
from app.plugins.loader import load_plugins
from app.plugins.base import MetadataRequest
from app.services.metadata_service import fetch_metadata
from app.services.mysql_export import ExportRequest, create_export
from app.services.sql_executor import execute_sql


@unittest.skipUnless(os.getenv("SQL_LIVE_TEST") == "1", "Set SQL_LIVE_TEST=1 to test the configured database")
class LiveDatabaseTests(unittest.TestCase):
    def test_mysql_administration_version(self) -> None:
        config = DatabaseConnectionConfig.from_environment()
        with tempfile.TemporaryDirectory() as directory:
            store = ConnectionStore(Path(directory) / "connection.json")
            profile = store.add(config.seed_profile())
            session = SessionManager(store, load_plugins(), config.result_limit).create(profile.id, config.password)
            try:
                if session.plugin.id != "mysql":
                    self.skipTest("Requires a MySQL session")
                metrics = session.plugin.administration.read(session.connection, "server-status")
                version = next(metric.value for metric in metrics if metric.label == "Server version")
                self.assertEqual(version, execute_sql(session, "SELECT VERSION()")["rows"][0][0])
                connections = session.plugin.administration.read(session.connection, "client-connections")
                if not connections.truncated:
                    own_id = execute_sql(session, "SELECT CONNECTION_ID()")["rows"][0][0]
                    self.assertIn(own_id, [row[0] for row in connections.rows])
                self.assertLessEqual(len(connections.rows), 200)
                provider = session.plugin.administration
                variables = provider.read(session.connection, "status-variables")
                self.assertIn(["GLOBAL", "VARIABLES", "version", version], variables.rows)
                dashboard = provider.read(session.connection, "dashboard")
                self.assertIsInstance(next(m.value for m in dashboard if m.label == "Incoming bytes"), int)
                self.assertEqual(provider.read(session.connection, "data-export").columns[0], "Schema")
                with session.connection.cursor() as cursor:
                    cursor.execute("CREATE TEMPORARY TABLE admin_export_test (id INT, label VARCHAR(50))")
                    cursor.execute("INSERT INTO admin_export_test VALUES (1, 'value,quoted')")
                options = dict(schema_name=profile.database, objects=["admin_export_test"], columns=["label", "id"])
                path = create_export(session, ExportRequest(format="json", **options), Path(directory))
                self.assertEqual(json.loads(path.read_text(encoding="utf-8")), [{"id": 1, "label": "value,quoted"}])
                path = create_export(session, ExportRequest(format="csv", **options), Path(directory))
                with path.open(encoding="utf-8", newline="") as file:
                    self.assertEqual(list(csv.reader(file)), [["label", "id"], ["value,quoted", "1"]])
            finally:
                session.close()

    def test_session_results_and_transactions(self):
        config = DatabaseConnectionConfig.from_environment()
        with tempfile.TemporaryDirectory() as directory:
            store = ConnectionStore(Path(directory) / "connection.json")
            profile = store.add(config.seed_profile())
            manager = SessionManager(store, load_plugins(), config.result_limit)
            session = manager.create(profile.id, config.password)
            self._exercise(session, profile.database)

    def _exercise(self, session, database):
        def execute(sql):
            result = execute_sql(session, sql)
            self.assertNotEqual(result["type"], "error", result)
            return result
        try:
            execute("SET @endless_control_test = 10")
            self.assertEqual(execute("SELECT @endless_control_test")["rows"], [[10]])
            if database:
                schema = database.replace("`", "``")
                execute("USE `" + schema + "`")
                self.assertEqual(execute("SELECT DATABASE()")["rows"], [[database]])
            execute("CREATE TEMPORARY TABLE endless_control_test (id INT PRIMARY KEY, label VARCHAR(30)) ENGINE=InnoDB")
            execute("INSERT INTO endless_control_test VALUES (1, 'before')")
            execute("START TRANSACTION")
            self.assertEqual(execute("UPDATE endless_control_test SET label='after' WHERE id=1")["affectedRows"], 1)
            self.assertEqual(execute("SELECT label FROM endless_control_test WHERE id=1")["rows"], [["after"]])
            execute("ROLLBACK")
            self.assertEqual(execute("SELECT label FROM endless_control_test WHERE id=1")["rows"], [["before"]])
            self.assertEqual(execute_sql(session, "SELECT * FROM endless_control_missing_test_table")["type"], "error")
            self.assertEqual(execute("SELECT 1")["rows"], [[1]])
            digits = "(SELECT 0 n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)"
            limited = execute(f"SELECT a.n FROM {digits} a CROSS JOIN {digits} b CROSS JOIN {digits} c CROSS JOIN {digits} d")
            self.assertEqual(limited["returnedRows"], min(session.result_limit, 10000))
            self.assertEqual(limited["truncated"], session.result_limit < 10000)
            self.assertEqual(execute("SELECT @endless_control_test")["rows"], [[10]])
        finally:
            session.close()


@unittest.skipUnless(os.getenv("SQL_LIVE_TEST") == "1", "Set SQL_LIVE_TEST=1 to test the configured database")
class LiveMetadataTests(unittest.TestCase):
    """Creates objects with hostile names in the configured database, browses them, then drops them."""

    def test_schema_browser_lists_real_objects(self):
        config = DatabaseConnectionConfig.from_environment()
        if not config.database:
            self.skipTest("Set DB_DATABASE to a database where the test may create and drop objects.")
        with tempfile.TemporaryDirectory() as directory:
            store = ConnectionStore(Path(directory) / "connection.json")
            profile = store.add(config.seed_profile())
            session = SessionManager(store, load_plugins(), config.result_limit).create(profile.id, config.password)
            try:
                self._exercise(session, config.database)
            finally:
                session.close()

    def _exercise(self, session, schema):
        def q(name):
            return "`" + name.replace("`", "``") + "`"

        def execute(sql):
            result = execute_sql(session, sql)
            self.assertNotEqual(result["type"], "error", (sql, result))
            return result

        def names(kind, **owner):
            result = fetch_metadata(session, MetadataRequest(kind=kind, schema=schema, **owner))
            self.assertEqual(result["type"], "metadata", result)
            return [item["name"] for item in result["items"]]

        parent, child, view = "endless meta`parent", "endless meta`child", "endless meta`view"
        routine, function, trigger = "endless_meta_proc", "endless_meta_fn", "endless_meta_trg"
        cleanup = [f"DROP TRIGGER IF EXISTS {q(schema)}.{q(trigger)}", f"DROP VIEW IF EXISTS {q(schema)}.{q(view)}",
                   f"DROP TABLE IF EXISTS {q(schema)}.{q(child)}", f"DROP TABLE IF EXISTS {q(schema)}.{q(parent)}",
                   f"DROP PROCEDURE IF EXISTS {q(schema)}.{q(routine)}", f"DROP FUNCTION IF EXISTS {q(schema)}.{q(function)}"]
        for sql in cleanup:
            execute_sql(session, sql)
        try:
            execute(f"CREATE TABLE {q(schema)}.{q(parent)} (id INT PRIMARY KEY) ENGINE=InnoDB")
            execute(f"CREATE TABLE {q(schema)}.{q(child)} (id INT PRIMARY KEY, parent_id INT, label VARCHAR(20), "
                    f"KEY by_label (label, parent_id), CONSTRAINT fk_parent FOREIGN KEY (parent_id) REFERENCES {q(schema)}.{q(parent)} (id)) ENGINE=InnoDB")
            execute(f"CREATE VIEW {q(schema)}.{q(view)} AS SELECT id FROM {q(schema)}.{q(child)}")
            execute(f"CREATE PROCEDURE {q(schema)}.{q(routine)}() SELECT 1")
            execute(f"CREATE FUNCTION {q(schema)}.{q(function)}() RETURNS INT DETERMINISTIC RETURN 1")
            execute(f"CREATE TRIGGER {q(schema)}.{q(trigger)} BEFORE INSERT ON {q(schema)}.{q(child)} FOR EACH ROW SET NEW.label = NEW.label")

            schemas = fetch_metadata(session, MetadataRequest(kind="schemas"))
            self.assertIn(schema, [item["name"] for item in schemas["items"]])
            self.assertIn(child, names("tables"))
            self.assertIn(view, names("views"))
            self.assertIn(routine, names("procedures"))
            self.assertIn(function, names("functions"))
            self.assertEqual(names("columns", table=child), ["id", "parent_id", "label"])
            indexes = fetch_metadata(session, MetadataRequest(kind="indexes", schema=schema, table=child))["items"]
            self.assertEqual({item["name"]: item["columns"] for item in indexes}["by_label"], ["label", "parent_id"])
            foreign_keys = fetch_metadata(session, MetadataRequest(kind="foreignKeys", schema=schema, table=child))["items"]
            self.assertEqual(foreign_keys[0]["referencedTable"], parent)
            self.assertEqual(names("triggers", table=child), [trigger])
            ddl = execute(f"SHOW CREATE TABLE {q(schema)}.{q(child)}")
            self.assertIn("CREATE TABLE", ddl["rows"][0][1])
        finally:
            for sql in cleanup:
                execute_sql(session, sql)


def _designed_columns(key_attributes: dict, text_type: str, time_type: str) -> list[dict]:
    """A draft's columns as the API receives them: reserved words and quote characters in names, mixed attributes."""
    return [
        {"id": "c1", "name": "select", "typeId": "bigint", "primaryKey": True, "attributes": key_attributes},
        {"id": "c2", "name": "order`]name", "typeId": text_type, "params": {"length": 40}, "notNull": True, "comment": "it's named"},
        {"id": "c3", "name": "created", "typeId": time_type, "default": {"kind": "expression", "value": "CURRENT_TIMESTAMP"}},
    ]


def _plan(test: unittest.TestCase, session, body: dict) -> list[str]:
    from app.models.responses import TableDraftModel
    from app.services.table_designer_service import designer_capabilities, designer_plan
    capabilities = designer_capabilities(session)
    test.assertEqual(capabilities["type"], "capabilities", capabilities)
    plan = designer_plan(session, TableDraftModel.model_validate(body).to_draft())
    test.assertEqual(plan.get("issues"), [], plan)
    return plan["statements"]


@unittest.skipUnless(os.getenv("SQL_LIVE_TEST") == "1", "Set SQL_LIVE_TEST=1 to test the configured database")
class LiveMySqlTableDesignerTests(unittest.TestCase):
    """Creates a designed table with hostile names in DB_DATABASE, inspects it, then drops only that table."""

    def test_designed_table_is_created_as_planned(self):
        config = DatabaseConnectionConfig.from_environment()
        if not config.database:
            self.skipTest("Set DB_DATABASE to a database where the test may create and drop a table.")
        table = "endless designer`table"
        quoted = "`" + config.database.replace("`", "``") + "`.`" + table.replace("`", "``") + "`"
        with tempfile.TemporaryDirectory() as directory:
            store = ConnectionStore(Path(directory) / "connection.json")
            profile = store.add(config.seed_profile())
            session = SessionManager(store, load_plugins(), config.result_limit).create(profile.id, config.password)
            try:
                execute_sql(session, f"DROP TABLE IF EXISTS {quoted}")
                columns = _designed_columns({"autoIncrement": True}, "varchar", "datetime")
                columns.append({"id": "c4", "name": "status", "typeId": "enum", "params": {"values": ["active", "in'active"]},
                                "notNull": True, "default": {"kind": "literal", "value": "in'active"}})
                statements = _plan(self, session, {"schema": config.database, "name": table, "comment": "designer test",
                                                   "options": {"engine": "InnoDB"}, "columns": columns})
                for statement in statements:
                    result = execute_sql(session, statement)
                    self.assertNotEqual(result["type"], "error", (statement, result))
                described = fetch_metadata(session, MetadataRequest(kind="columns", schema=config.database, table=table))["items"]
                self.assertEqual([item["name"] for item in described], ["select", "order`]name", "created", "status"])
                self.assertEqual(described[0]["extra"].lower(), "auto_increment")
                self.assertEqual(described[1]["comment"], "it's named")
                self.assertEqual(described[3]["defaultValue"].strip("'"), "in'active")
                # Running the same CREATE again fails with the server's own error, which the editor shows as is.
                again = execute_sql(session, statements[0])
                self.assertEqual(again["type"], "error")
                self.assertIn("already exists", again["error"]["message"])
            finally:
                execute_sql(session, f"DROP TABLE IF EXISTS {quoted}")
                session.close()


@unittest.skipUnless(os.getenv("MSSQL_LIVE_TEST") == "1", "Set MSSQL_LIVE_TEST=1 and MSSQL_* settings to test SQL Server")
class LiveSqlServerTests(unittest.TestCase):
    """Browses and creates a designed table in MSSQL_DATABASE (schema dbo), then drops only that table."""

    def test_designed_table_and_schema_browser(self):
        from app.database.connection_store import ConnectionProfile
        from app.database.session import SqlSession
        plugin = load_plugins().for_type("sqlserver")
        profile = ConnectionProfile(id="mssql-live", name="SQL Server", type="sqlserver", host=os.getenv("MSSQL_HOST", "127.0.0.1"),
                                    port=int(os.getenv("MSSQL_PORT", "1433")), username=os.getenv("MSSQL_USERNAME", "sa"),
                                    database=os.getenv("MSSQL_DATABASE", ""))
        session = SqlSession.connect("live", profile, plugin, os.getenv("MSSQL_PASSWORD", ""), 1000)
        table = "endless designer]table"
        quoted = "[dbo].[" + table.replace("]", "]]") + "]"
        try:
            execute_sql(session, f"DROP TABLE IF EXISTS {quoted}")
            columns = _designed_columns({"identity": True, "identitySeed": 10, "identityIncrement": 5}, "nvarchar", "datetime2")
            columns.append({"id": "c4", "name": "total", "computed": {"expression": "[select] * 2", "persisted": True}})
            statements = _plan(self, session, {"schema": "dbo", "name": table, "comment": "designer test", "columns": columns})
            self.assertEqual(len(statements), 3)  # CREATE TABLE plus table and column descriptions
            for statement in statements:
                result = execute_sql(session, statement)
                self.assertNotEqual(result["type"], "error", (statement, result))
            self.assertIn("dbo", [item["name"] for item in fetch_metadata(session, MetadataRequest(kind="schemas"))["items"]])
            tables = fetch_metadata(session, MetadataRequest(kind="tables", schema="dbo", filter="endless designer"))["items"]
            self.assertEqual([(item["name"], item["comment"]) for item in tables], [(table, "designer test")])
            described = fetch_metadata(session, MetadataRequest(kind="columns", schema="dbo", table=table))["items"]
            self.assertEqual([item["name"] for item in described], ["select", "order`]name", "created", "total"])
            self.assertEqual((described[0]["extra"], described[0]["columnKey"]), ("IDENTITY", "PRI"))
            self.assertEqual((described[1]["type"], described[1]["comment"]), ("nvarchar(40)", "it's named"))
            self.assertEqual(described[3]["extra"], "COMPUTED")
            indexes = fetch_metadata(session, MetadataRequest(kind="indexes", schema="dbo", table=table))["items"]
            self.assertEqual([item["columns"] for item in indexes if item["primary"]], [["select"]])
            missing = execute_sql(session, "SELECT * FROM [dbo].[endless_designer_missing_table]")
            self.assertEqual(missing["type"], "error")
            self.assertIn("Invalid object name", missing["error"]["message"])
        finally:
            execute_sql(session, f"DROP TABLE IF EXISTS {quoted}")
            session.close()



def _unique(prefix: str) -> str:
    import uuid
    return f"{prefix}_{uuid.uuid4().hex[:8]}"


def _alter_round_trip(test: unittest.TestCase, session, schema: str, table: str, parent: str, index_type: str) -> None:
    """Reads ``table`` back, adds a column, index, foreign key and trigger, applies the plan, reads again, then drops them."""
    from app.models.responses import TableDraftModel, draft_to_json
    from app.services.table_designer_service import designer_definition, designer_plan

    def definition():
        response = designer_definition(session, schema, table)
        test.assertEqual(response["type"], "definition", response)
        return response["definition"]

    def apply(draft, original):
        plan = designer_plan(session, TableDraftModel.model_validate(draft).to_draft(), TableDraftModel.model_validate(original).to_draft())
        test.assertEqual(plan.get("issues"), [], plan)
        for statement in plan["statements"]:
            result = execute_sql(session, statement)
            test.assertNotEqual(result["type"], "error", (statement, result))
        return plan

    original = definition()
    key = original["columns"][0]["id"]
    draft = {**original,
             "columns": [*original["columns"], {"id": "n1", "name": "parent_ref", "typeId": "int"}],
             "indexes": [*original["indexes"], {"id": "i1", "name": "ix_parent_ref", "typeId": index_type, "columns": [{"columnId": "n1"}]}],
             "foreignKeys": [{"id": "f1", "name": _unique("fk"), "referencedSchema": schema, "referencedTable": parent,
                              "columns": [{"columnId": "n1", "referencedColumn": "id"}]}]}
    plan = apply(draft, original)
    test.assertTrue(plan["statements"])
    altered = definition()
    test.assertIn("parent_ref", [column["name"] for column in altered["columns"]])
    test.assertIn("ix_parent_ref", [index["name"] for index in altered["indexes"]])
    test.assertEqual([key_["referencedTable"] for key_ in altered["foreignKeys"]], [parent])
    # A read definition plans no change.
    test.assertEqual(designer_plan(session, TableDraftModel.model_validate(altered).to_draft(),
                                   TableDraftModel.model_validate(altered).to_draft())["statements"], [])
    # Remove what was added: the foreign key, the index and the column (data loss is reported as a warning).
    cleaned = {**altered, "columns": [c for c in altered["columns"] if c["name"] != "parent_ref"], "foreignKeys": [],
               "indexes": [i for i in altered["indexes"] if i["name"] != "ix_parent_ref"]}
    plan = apply(cleaned, altered)
    test.assertIn("danger", [warning["severity"] for warning in plan["warnings"]])
    test.assertNotIn("parent_ref", [column["name"] for column in definition()["columns"]])
    test.assertEqual(key, definition()["columns"][0]["id"])
    test.assertEqual(draft_to_json(TableDraftModel.model_validate(cleaned).to_draft())["name"], table)


def _cancel_running_query(test: unittest.TestCase, session, sleep_sql: str, interrupted_rows: list | None = None) -> None:
    """Cancels ``sleep_sql`` after a second. The statement ends early: with an error, or (MySQL SLEEP) with ``interrupted_rows``."""
    import threading
    import time
    outcome: dict = {}
    worker = threading.Thread(target=lambda: outcome.setdefault("result", execute_sql(session, sleep_sql)))
    started = time.monotonic()
    worker.start()
    time.sleep(1.0)
    test.assertTrue(session.cancel())
    worker.join(15)
    test.assertFalse(worker.is_alive(), "the cancelled statement did not stop")
    test.assertLess(time.monotonic() - started, 10)
    if interrupted_rows is None:
        test.assertEqual(outcome["result"]["type"], "error", outcome)
    else:
        test.assertEqual(outcome["result"].get("rows"), interrupted_rows, outcome)
    # The session's connection stays usable after the cancel.
    test.assertEqual(execute_sql(session, "SELECT 1")["rows"], [[1]])


@unittest.skipUnless(os.getenv("SQL_LIVE_TEST") == "1", "Set SQL_LIVE_TEST=1 to test the configured database")
class LiveMySqlAlterTests(unittest.TestCase):
    """Alters, renames and inspects uniquely named tables in DB_DATABASE, cancels a query, and drops only its own tables."""

    def setUp(self):
        config = DatabaseConnectionConfig.from_environment()
        if not config.database:
            self.skipTest("Set DB_DATABASE to a database where the test may create and drop tables.")
        self.schema = config.database
        self.directory = tempfile.TemporaryDirectory()
        store = ConnectionStore(Path(self.directory.name) / "connection.json")
        profile = store.add(config.seed_profile())
        self.session = SessionManager(store, load_plugins(), config.result_limit).create(profile.id, config.password)
        self.tables = [_unique("endless_parent"), _unique("endless order`s"), _unique("endless_renamed")]

    def tearDown(self):
        quote = lambda name: "`" + name.replace("`", "``") + "`"  # noqa: E731
        for table in reversed(self.tables):
            execute_sql(self.session, f"DROP TABLE IF EXISTS {quote(self.schema)}.{quote(table)}")
        self.session.close()
        self.directory.cleanup()

    def test_alter_rename_ddl_catalogs_errors_and_cancel(self):
        from app.services.table_designer_service import designer_capabilities, designer_ddl, designer_rename
        quote = lambda name: "`" + name.replace("`", "``") + "`"  # noqa: E731
        parent, child, renamed = self.tables
        for sql in (f"CREATE TABLE {quote(self.schema)}.{quote(parent)} (id INT PRIMARY KEY) ENGINE=InnoDB",
                    f"CREATE TABLE {quote(self.schema)}.{quote(child)} (id INT PRIMARY KEY, `select` VARCHAR(20)) ENGINE=InnoDB"):
            self.assertNotEqual(execute_sql(self.session, sql)["type"], "error", sql)
        capabilities = designer_capabilities(self.session)["capabilities"]
        collation = next(option for option in capabilities["tableOptions"] if option["id"] == "collation")
        self.assertTrue(collation["choices"], "the server's collations were not read")
        self.assertTrue(collation["choiceGroups"].get("utf8mb4"))
        _alter_round_trip(self, self.session, self.schema, child, parent, "INDEX")
        self.assertIn("CREATE TABLE", designer_ddl(self.session, self.schema, child)["script"])
        rename = designer_rename(self.session, self.schema, child, renamed)
        for statement in rename["statements"]:
            self.assertNotEqual(execute_sql(self.session, statement)["type"], "error")
        self.assertEqual(designer_ddl(self.session, self.schema, child)["error"]["reason"], "missing")
        self.assertEqual(execute_sql(self.session, "ALTER TABLE nowhere ADD COLUMN")["type"], "error")
        # KILL QUERY interrupts SLEEP(), which then returns 1 instead of 0 (MySQL manual, SLEEP()).
        _cancel_running_query(self, self.session, "SELECT SLEEP(20)", interrupted_rows=[[1]])

    def test_restricted_account_cannot_create_tables(self):
        username, password = os.getenv("DB_RESTRICTED_USERNAME"), os.getenv("DB_RESTRICTED_PASSWORD")
        if not username:
            self.skipTest("Set DB_RESTRICTED_USERNAME and DB_RESTRICTED_PASSWORD to an account without CREATE on DB_DATABASE.")
        from app.database.connection_store import ConnectionProfile
        from app.database.session import SqlSession
        config = DatabaseConnectionConfig.from_environment()
        profile = ConnectionProfile(id="restricted", name="Restricted", type=config.type, host=config.host, port=config.port, username=username,
                                    database=config.database)
        restricted = SqlSession.connect("restricted", profile, load_plugins().for_type(config.type), password or "", 100)
        try:
            result = execute_sql(restricted, f"CREATE TABLE `{config.database}`.`{self.tables[0]}` (id INT)")
            self.assertEqual(result["type"], "error")
            self.assertIn(result["error"]["code"], (1044, 1142))
        finally:
            restricted.close()


@unittest.skipUnless(os.getenv("MSSQL_LIVE_TEST") == "1", "Set MSSQL_LIVE_TEST=1 and MSSQL_* settings to test SQL Server")
class LiveSqlServerAlterTests(unittest.TestCase):
    """Alters uniquely named tables in dbo of MSSQL_DATABASE, checks UNIQUE constraints, batches and cancellation."""

    def setUp(self):
        from app.database.connection_store import ConnectionProfile
        from app.database.session import SqlSession
        profile = ConnectionProfile(id="mssql-live", name="SQL Server", type="sqlserver", host=os.getenv("MSSQL_HOST", "127.0.0.1"),
                                    port=int(os.getenv("MSSQL_PORT", "1433")), username=os.getenv("MSSQL_USERNAME", "sa"),
                                    database=os.getenv("MSSQL_DATABASE", ""))
        self.session = SqlSession.connect("live", profile, load_plugins().for_type("sqlserver"), os.getenv("MSSQL_PASSWORD", ""), 1000)
        self.tables = [_unique("endless_parent"), _unique("endless child]s")]

    def tearDown(self):
        for table in reversed(self.tables):
            execute_sql(self.session, f"DROP TABLE IF EXISTS [dbo].[{table.replace(']', ']]')}]")
        self.session.close()

    def test_alter_unique_constraints_batches_and_cancel(self):
        from app.services.table_designer_service import designer_capabilities, designer_definition, designer_plan
        from app.models.responses import TableDraftModel
        parent, child = (f"[dbo].[{name.replace(']', ']]')}]" for name in self.tables)
        for sql in (f"CREATE TABLE {parent} (id INT NOT NULL PRIMARY KEY)",
                    f"CREATE TABLE {child} (id INT NOT NULL PRIMARY KEY, code NVARCHAR(20) NOT NULL CONSTRAINT uq_code_{self.tables[0][-8:]} UNIQUE, "
                    f"note NVARCHAR(20) NULL)"):
            self.assertNotEqual(execute_sql(self.session, sql)["type"], "error", sql)
        execute_sql(self.session, f"CREATE UNIQUE INDEX ux_note ON {child} (note) WHERE note IS NOT NULL")
        capabilities = designer_capabilities(self.session)["capabilities"]
        self.assertTrue(next(a for a in capabilities["columnAttributes"] if a["id"] == "collation")["choices"])
        read = designer_definition(self.session, "dbo", self.tables[1])["definition"]
        kinds = {index["name"]: index["constraint"] for index in read["indexes"]}
        self.assertEqual(kinds, {f"uq_code_{self.tables[0][-8:]}": True, "ux_note": False})
        # Dropping both uses DROP CONSTRAINT for the constraint and DROP INDEX for the index.
        plan = designer_plan(self.session, TableDraftModel.model_validate({**read, "indexes": []}).to_draft(), TableDraftModel.model_validate(read).to_draft())
        self.assertEqual(sum("DROP CONSTRAINT" in s for s in plan["statements"]), 1)
        self.assertEqual(sum(s.startswith("DROP INDEX") for s in plan["statements"]), 1)
        for statement in plan["statements"]:
            self.assertNotEqual(execute_sql(self.session, statement)["type"], "error", statement)
        _alter_round_trip(self, self.session, "dbo", self.tables[1], self.tables[0], "NONCLUSTERED")
        # Batches are sent one by one; a batch may hold several statements and a procedure body with ';'.
        self.assertEqual(execute_sql(self.session, "DECLARE @a INT = 1; SELECT @a + 1 AS two;")["rows"], [[2]])
        self.assertEqual(execute_sql(self.session, "SELEC 1")["type"], "error")
        _cancel_running_query(self, self.session, "WAITFOR DELAY '00:00:20'; SELECT 1")


if __name__ == "__main__":
    unittest.main()
