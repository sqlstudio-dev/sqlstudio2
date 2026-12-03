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
import tempfile
import unittest
from pathlib import Path

from app.database.config import DatabaseConnectionConfig
from app.database.connection_store import ConnectionStore
from app.database.session_manager import SessionManager
from app.plugins.loader import load_plugins
from app.plugins.base import MetadataRequest
from app.services.metadata_service import fetch_metadata
from app.services.sql_executor import execute_sql


@unittest.skipUnless(os.getenv("SQL_LIVE_TEST") == "1", "Set SQL_LIVE_TEST=1 to test the configured database")
class LiveDatabaseTests(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
