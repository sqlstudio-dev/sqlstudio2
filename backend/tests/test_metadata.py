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

import threading
import unittest
from unittest.mock import Mock

import pymysql
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.sql import create_sql_router
from app.database.connection_store import ConnectionProfile
from app.database.session import SqlSession
from app.plugins.base import MetadataRequest, like_pattern
from app.plugins.loader import load_plugins
from app.services.metadata_service import fetch_metadata

PLUGINS = load_plugins()
MYSQL = PLUGINS.for_type("mysql")
POSTGRES = PLUGINS.for_type("postgresql")
PROFILE = ConnectionProfile(id="demo", name="Demo", type="mysql", host="localhost", port=3306, username="root")


class RecordingCursor:
    """A buffered DB-API cursor that answers with prepared rows and records what was executed."""

    def __init__(self, columns, rows, error=None):
        self.description = [(name, 253) for name in columns]
        self.rows, self.error, self.executed = rows, error, []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        self.executed.append((sql, params))
        if self.error:
            raise self.error

    def fetchall(self):
        return self.rows


def connection_with(cursor):
    connection = Mock(open=True)
    connection.cursor.return_value = cursor
    return connection


class MetadataQueryTests(unittest.TestCase):
    def test_oracle_pages_composite_foreign_keys_as_whole_objects(self) -> None:
        plugin = PLUGINS.for_type("oracle")
        self.assertTrue(plugin.to_json()["schemaBrowser"])
        connection = Mock()
        cursor = connection.cursor.return_value
        cursor.fetchall.return_value = [
            ("FK_A", "A", "Parent", "Orders", "X", "CASCADE"),
            ("FK_A", "B", "Parent", "Orders", "Y", "CASCADE"),
            ("FK_B", "C", "Parent", "Items", "Z", "NO ACTION"),
        ]
        page = plugin.metadata(connection, MetadataRequest("foreignKeys", "Studio", "Lines", "fk_", limit=1))
        self.assertEqual(page.items, [{"name": "FK_A", "columns": ["A", "B"], "referencedSchema": "Parent",
                                       "referencedTable": "Orders", "referencedColumns": ["X", "Y"],
                                       "onUpdate": "NO ACTION", "onDelete": "CASCADE"}])
        self.assertTrue(page.has_more)
        self.assertEqual(cursor.execute.call_args.args[1], {"owner": "Studio", "table_name": "Lines",
                         "pattern": "%fk!_%", "skip_rows": 0, "take_rows": 2})
        cursor.close.assert_called_once()

    def run_request(self, columns, rows, **request):
        cursor = RecordingCursor(columns, rows)
        page = MYSQL.metadata(connection_with(cursor), MetadataRequest(**request))
        return page, cursor.executed[0]

    def test_like_patterns_take_wildcards_literally(self):
        self.assertEqual(like_pattern(None), "%%")
        self.assertEqual(like_pattern("a_b%c!"), "%a!_b!%c!!%")

    def test_schemas_are_paged_and_filtered_with_parameters(self):
        rows = [("sakila", "utf8mb4", "utf8mb4_0900_ai_ci"), ("sys", "utf8mb4", "x"), ("world", "utf8mb4", "x")]
        page, (sql, params) = self.run_request(["name", "charset", "collation"], rows, kind="schemas", filter="s_", limit=2, offset=4)
        self.assertIn("INFORMATION_SCHEMA.SCHEMATA", sql)
        self.assertEqual(params, ("%s!_%", 3, 4))
        self.assertEqual([item["name"] for item in page.items], ["sakila", "sys"])
        self.assertTrue(page.has_more)

    def test_names_are_parameters_never_part_of_the_sql(self):
        hostile = "x`; DROP DATABASE prod; --"
        for kind in ("tables", "views", "procedures", "functions", "columns", "indexes", "foreignKeys", "triggers"):
            with self.subTest(kind=kind):
                cursor = RecordingCursor(["name"], [])
                MYSQL.metadata(connection_with(cursor), MetadataRequest(kind=kind, schema=hostile, table=hostile))
                sql, params = cursor.executed[0]
                self.assertNotIn(hostile, sql)
                self.assertEqual(params[0], hostile)

    def test_tables_views_and_routines_are_listed_from_their_own_types(self):
        page, (sql, params) = self.run_request(["name", "engine", "estimatedRows", "comment"], [("film", "InnoDB", 1000, "")], kind="tables", schema="sakila")
        self.assertIn("TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED')", sql)
        self.assertEqual(params, ("sakila", "%%", 501, 0))
        self.assertEqual(page.items, [{"name": "film", "engine": "InnoDB", "estimatedRows": 1000, "comment": ""}])
        self.assertIn("TABLE_TYPE = 'VIEW'", self.run_request(["name", "comment"], [], kind="views", schema="s")[1][0])
        self.assertIn("ROUTINE_TYPE = 'PROCEDURE'", self.run_request(["name", "comment"], [], kind="procedures", schema="s")[1][0])
        self.assertIn("ROUTINE_TYPE = 'FUNCTION'", self.run_request(["name", "returns", "comment"], [], kind="functions", schema="s")[1][0])

    def test_columns_keep_their_table_order(self):
        rows = [("film_id", "smallint unsigned", "NO", "PRI", None, "auto_increment", ""), ("title", b"varchar(128)", "NO", "MUL", None, "", "")]
        page, (sql, params) = self.run_request(["name", "type", "nullable", "columnKey", "defaultValue", "extra", "comment"], rows,
                                               kind="columns", schema="sakila", table="film")
        self.assertIn("ORDER BY ORDINAL_POSITION", sql)
        self.assertEqual(params, ("sakila", "film", "%%", 501, 0))
        self.assertEqual(page.items[1]["type"], "varchar(128)")
        self.assertEqual(page.items[0]["columnKey"], "PRI")

    def test_indexes_group_their_columns_in_order(self):
        rows = [("PRIMARY", 0, "BTREE", "film_id"), ("idx_title", 1, "BTREE", "title"), ("idx_title", 1, "BTREE", "year"), ("fx", 1, "BTREE", None)]
        page, _ = self.run_request(["name", "nonUnique", "indexType", "columnName"], rows, kind="indexes", schema="s", table="t")
        self.assertEqual(page.items, [
            {"name": "PRIMARY", "indexType": "BTREE", "unique": True, "primary": True, "constraint": False, "columns": ["film_id"]},
            {"name": "idx_title", "indexType": "BTREE", "unique": False, "primary": False, "constraint": False, "columns": ["title", "year"]},
            {"name": "fx", "indexType": "BTREE", "unique": False, "primary": False, "constraint": False, "columns": []},
        ])

    def test_foreign_keys_group_columns_and_references(self):
        rows = [("fk_a", "a1", "s", "parent", "p1", "CASCADE", "RESTRICT"), ("fk_a", "a2", "s", "parent", "p2", "CASCADE", "RESTRICT")]
        page, _ = self.run_request(["name", "columnName", "referencedSchema", "referencedTable", "referencedColumn", "onUpdate", "onDelete"],
                                   rows, kind="foreignKeys", schema="s", table="child")
        self.assertEqual(page.items, [{"name": "fk_a", "referencedSchema": "s", "referencedTable": "parent", "onUpdate": "CASCADE",
                                       "onDelete": "RESTRICT", "columns": ["a1", "a2"], "referencedColumns": ["p1", "p2"]}])

    def test_triggers_are_filtered_and_paged_after_reading(self):
        rows = [("ins_a", "BEFORE", "INSERT"), ("upd_a", "AFTER", "UPDATE"), ("upd_b", "AFTER", "UPDATE")]
        page, _ = self.run_request(["name", "timing", "event"], rows, kind="triggers", schema="s", table="t", filter="UPD", offset=1, limit=5)
        self.assertEqual([item["name"] for item in page.items], ["upd_b"])
        self.assertFalse(page.has_more)


class MetadataServiceTests(unittest.TestCase):
    def session(self, cursor, plugin=MYSQL):
        return SqlSession("s1", connection_with(cursor), PROFILE, plugin)

    def test_returns_items_and_has_more(self):
        result = fetch_metadata(self.session(RecordingCursor(["name"], [("a",), ("b",)])), MetadataRequest(kind="schemas", limit=1))
        self.assertEqual(result, {"type": "metadata", "items": [{"name": "a"}], "hasMore": True})

    def test_classifies_privilege_and_connection_errors(self):
        cases = [(pymysql.err.OperationalError(1142, "SELECT command denied"), "unauthorized"),
                 (pymysql.err.OperationalError(2013, "Lost connection"), "disconnected"),
                 (pymysql.err.ProgrammingError(1146, "Unknown table"), "failed")]
        for error, reason in cases:
            with self.subTest(reason=reason):
                result = fetch_metadata(self.session(RecordingCursor(["name"], [], error)), MetadataRequest(kind="schemas"))
                self.assertEqual(result["error"]["reason"], reason)
                self.assertEqual(result["error"]["message"], error.args[1])

    def test_reports_a_busy_session_instead_of_waiting_for_its_query(self):
        session = self.session(RecordingCursor(["name"], []))
        held, release = threading.Event(), threading.Event()

        def run_query():
            with session.lock:
                held.set()
                release.wait(5)

        worker = threading.Thread(target=run_query)
        worker.start()
        held.wait(5)
        try:
            result = fetch_metadata(session, MetadataRequest(kind="schemas"), lock_timeout=0.01)
        finally:
            release.set()
            worker.join()
        self.assertEqual(result["error"]["reason"], "busy")
        session.connection.cursor.assert_not_called()

    def test_closed_sessions_and_unsupported_engines(self):
        session = self.session(RecordingCursor(["name"], []))
        session.closed = True
        self.assertEqual(fetch_metadata(session, MetadataRequest(kind="schemas"))["error"]["reason"], "disconnected")
        unsupported = fetch_metadata(self.session(RecordingCursor(["name"], []), POSTGRES), MetadataRequest(kind="schemas"))
        self.assertEqual(unsupported["error"]["reason"], "unsupported")

    def test_plugins_advertise_the_schema_browser(self):
        self.assertTrue(MYSQL.to_json()["schemaBrowser"])
        self.assertFalse(POSTGRES.to_json()["schemaBrowser"])


class MetadataApiTests(unittest.TestCase):
    def setUp(self):
        self.cursor = RecordingCursor(["name", "engine", "estimatedRows", "comment"], [("film", "InnoDB", 3, "")])
        self.session = SqlSession("s1", connection_with(self.cursor), PROFILE, MYSQL)
        manager = Mock()
        manager.get.side_effect = lambda session_id: self.session if session_id == "s1" else None
        app = FastAPI()
        app.include_router(create_sql_router(manager))
        self.client = TestClient(app)

    def test_lists_a_level(self):
        response = self.client.post("/api/sessions/s1/metadata", json={"kind": "tables", "schema": "sakila", "filter": "fi"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["items"][0]["name"], "film")
        self.assertEqual(self.cursor.executed[0][1], ("sakila", "%fi%", 501, 0))

    def test_validates_owners_and_kinds(self):
        for body in ({"kind": "tables"}, {"kind": "columns", "schema": "s"}, {"kind": "rows", "schema": "s"}, {"kind": "schemas", "limit": 5000}):
            with self.subTest(body=body):
                self.assertEqual(self.client.post("/api/sessions/s1/metadata", json=body).status_code, 422)
        self.assertEqual(self.cursor.executed, [])

    def test_unknown_session(self):
        self.assertEqual(self.client.post("/api/sessions/nope/metadata", json={"kind": "schemas"}).status_code, 404)


if __name__ == "__main__":
    unittest.main()
