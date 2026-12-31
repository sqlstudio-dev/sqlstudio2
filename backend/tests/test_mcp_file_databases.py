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

"""MCP database tools for SQLite and DuckDB files: discovery, inspection, queries, read-only isolation, file access, limits, cancellation.

Everything runs on temporary files through the real service and connector plugins, so no database server is needed.
"""

import hashlib
import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stderr
from pathlib import Path
from typing import Any
from unittest.mock import patch

import anyio
import duckdb
from mcp import Client
from mcp.client.stdio import StdioServerParameters

import mcp_server
from app.database.connection_store import ConnectionStore
from app.mcp_db import duckdb as duckdb_engine
from app.mcp_db import sqlite as sqlite_engine
from app.mcp_db.cancel import run_cancellable
from app.mcp_db.errors import McpToolError
from app.mcp_db.limits import BYTE_BUDGET, CELL_CHARS, QueryLimits
from app.mcp_db.service import McpDatabaseService, default_engines
from app.plugins.base import ConnectorPlugin
from tests.test_mcp_database import SERVER

MCP_ID = "0123456789abcdef"
SECRET = "TOP-SECRET-MARKER-5f3a"


def digest(path: Path) -> tuple[str, int, int]:
    return hashlib.sha256(path.read_bytes()).hexdigest(), path.stat().st_mtime_ns, path.stat().st_size


class FileDatabaseCase(unittest.TestCase):
    """One temporary world: the database directory, a neighbouring directory with a secret file, and the connection file."""

    kind: str
    suffix: str
    main: str
    #: SQL templates of this engine: many small rows, rows with wide text cells, and a statement that never ends.
    many_rows: str
    fat_rows: str
    endless: str
    extra_forms: tuple[str, ...]
    #: Statements that must fail and change nothing, and attempts to reach other files; ``{outside}`` is a directory next to the data.
    attacks: tuple[str, ...]
    file_access: tuple[str, ...]

    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.dir = self.root / "data-dir"
        self.outside = self.root / "outside"
        self.dir.mkdir()
        self.outside.mkdir()
        (self.outside / "secret.txt").write_text(SECRET, encoding="utf-8")
        (self.outside / "secret.csv").write_text(f"a\n{SECRET}\n", encoding="utf-8")
        self.db = self.dir / f"sample.{self.suffix}"
        self.create(self.db)
        self.config = self.root / "connection.json"

    def create(self, path: Path) -> None:
        raise NotImplementedError

    def profile(self, database: Path | str | None = None, **profile: Any) -> dict[str, Any]:
        return {"id": "internal", "name": "Local file", "type": self.kind, "host": "", "port": 0, "username": "",
                "database": str(self.db if database is None else database), "mcpAccess": "read", "mcpId": MCP_ID, **profile}

    def service(self, database: Path | str | None = None, limits: QueryLimits | None = None, slots: int = 4,
                **profile: Any) -> McpDatabaseService:
        entry = self.profile(database, **profile)
        self.config.write_text(json.dumps({"version": 1, "connections": [entry]}), encoding="utf-8")
        return McpDatabaseService(ConnectionStore(self.config), limits=limits, password_source=lambda mcp_id: "", max_concurrent_calls=slots)

    def snapshot(self) -> dict[str, tuple[str, int, int]]:
        """Content, modification time and size of every file below the database directory and the neighbouring one."""
        return {str(path.relative_to(self.root)): digest(path) for base in (self.dir, self.outside)
                for path in sorted(base.rglob("*")) if path.is_file()}

    def expand(self, sql: str) -> str:
        return sql.format(outside=self.outside, db=self.db)

    def refused(self, sql: str, service: McpDatabaseService | None = None) -> str:
        with redirect_stderr(io.StringIO()), self.assertRaises(McpToolError) as caught:
            (service or self.service()).run_query(MCP_ID, self.expand(sql))
        return str(caught.exception)

    def assert_no_trace_of_the_files(self, text: str) -> None:
        for fragment in (str(self.root), str(self.dir), self.dir.name, self.db.name, self.root.name, SECRET):
            self.assertNotIn(fragment, text)


class CommonBehaviour:
    """Tests that hold for both engines; mixed into the concrete cases."""

    # -- discovery, inspection, query -------------------------------------------------------------------------------

    def test_discovery_then_inspect_then_query(self) -> None:
        service = self.service()
        listed = mcp_server.shared_connections(ConnectionStore(self.config))
        self.assertEqual(listed, [{"id": MCP_ID, "name": f"{self.kind} connection 1", "type": self.kind}])
        listing = service.inspect_schema(MCP_ID)
        names = {table["name"]: table["kind"] for schema in listing["schemas"] for table in schema["tables"]}
        self.assertEqual((names["customers"], names["customer_names"]), ("table", "view"))
        columns = service.inspect_schema(MCP_ID, self.main, "customers")
        self.assertEqual([column["name"] for column in columns["columns"]], ["id", "name", "note"])
        result = service.run_query(MCP_ID, "SELECT id, name FROM customers ORDER BY id")
        self.assertEqual(result["rows"], [[1, "Ada"], [2, "Brian"], [3, "Cleo"]])
        self.assertEqual([column["name"] for column in result["columns"]], ["id", "name"])
        self.assertFalse(result["truncated"])

    def test_the_listing_has_no_system_objects(self) -> None:
        listing = self.service().inspect_schema(MCP_ID)
        listed = {table["name"] for schema in listing["schemas"] for table in schema["tables"]}
        self.assertFalse({name for name in listed if name.startswith(("sqlite_", "duckdb_", "pg_"))})
        self.assertEqual((listing["object_count"], listing["truncated"]), (len(listed), False))

    def test_columns_carry_nullability_defaults_and_the_primary_key_in_key_order(self) -> None:
        service = self.service()
        customers = service.inspect_schema(MCP_ID, self.main, "customers")
        by_name = {column["name"]: column for column in customers["columns"]}
        self.assertEqual([by_name[name]["nullable"] for name in ("id", "name", "note")], [False, False, True])
        self.assertIn("n/a", by_name["note"]["default"])
        self.assertIsNone(by_name["id"]["default"])
        self.assertEqual((customers["schema"], customers["table"], customers["kind"], customers["primary_key"], customers["truncated"]),
                         (self.main, "customers", "table", ["id"], False))
        # The key is (a, b) although column b comes first in the table.
        self.assertEqual(service.inspect_schema(MCP_ID, self.main, "pairs")["primary_key"], ["a", "b"])
        view = service.inspect_schema(MCP_ID, self.main, "customer_names")
        self.assertEqual((view["kind"], view["primary_key"], [column["name"] for column in view["columns"]]), ("view", [], ["id", "name"]))

    def test_inspect_errors_are_clear(self) -> None:
        service = self.service()
        for schema, table in ((self.main, "no_such_table"), ("no_such_schema", "customers")):
            with self.subTest(schema=schema, table=table), self.assertRaises(McpToolError) as caught:
                service.inspect_schema(MCP_ID, schema, table)
            self.assertEqual(str(caught.exception), "Table or view not found, or not readable by this connection.")
        with self.assertRaises(McpToolError) as caught:
            service.inspect_schema(MCP_ID, None, "customers")
        self.assertEqual(str(caught.exception), "Pass schema together with table.")

    def test_the_catalog_answers_are_bounded(self) -> None:
        engine_module = sqlite_engine if self.kind == "sqlite" else duckdb_engine
        with patch.object(engine_module, "SCHEMA_OBJECTS", 2):
            listing = self.service().inspect_schema(MCP_ID)
        self.assertEqual((listing["object_count"], listing["truncated"]), (2, True))
        with patch.object(engine_module, "TABLE_COLUMNS", 1):
            columns = self.service().inspect_schema(MCP_ID, self.main, "customers")
        self.assertEqual((len(columns["columns"]), columns["truncated"]), (1, True))

    def test_accepted_statement_forms(self) -> None:
        service = self.service()
        for sql in ("SELECT 1;", "  -- note\nSELECT 1", "/* note */ SELECT 1 ;  ", "VALUES (1), (2)", "WITH c AS (SELECT 1 AS n) SELECT n FROM c",
                    "EXPLAIN SELECT * FROM customers", *self.extra_forms):
            with self.subTest(sql=sql):
                self.assertFalse(service.run_query(MCP_ID, sql)["truncated"])

    # -- read-only and file isolation -------------------------------------------------------------------------------

    def test_writes_and_bypass_attempts_fail_and_leave_every_file_unchanged(self) -> None:
        before = self.snapshot()
        service = self.service()
        for sql in self.attacks:
            with self.subTest(sql=sql):
                self.refused(sql, service)
                self.assertEqual(self.snapshot(), before)
        self.assertEqual(service.run_query(MCP_ID, "SELECT count(*) FROM customers")["rows"], [[3]])

    def test_several_statements_are_refused_before_any_runs(self) -> None:
        before = self.snapshot()
        service = self.service()
        for sql in ("SELECT 1; SELECT 2", "SELECT 1; DELETE FROM customers", "DELETE FROM customers; SELECT 1",
                    "SELECT 1; -- x\nDROP TABLE customers"):
            with self.subTest(sql=sql):
                self.refused(sql, service)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(service.run_query(MCP_ID, "SELECT count(*) FROM customers")["rows"], [[3]])

    def test_other_files_cannot_be_read_or_written(self) -> None:
        before = self.snapshot()
        service = self.service()
        for sql in self.file_access:
            with self.subTest(sql=sql):
                self.assertNotIn(SECRET, self.refused(sql, service))
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(sorted(path.name for path in self.outside.iterdir()), ["secret.csv", "secret.txt"])

    def test_the_file_stays_unchanged_through_ordinary_reads(self) -> None:
        before = self.snapshot()
        service = self.service()
        for _ in range(3):
            service.run_query(MCP_ID, "SELECT * FROM customers")
            service.inspect_schema(MCP_ID)
            service.inspect_schema(MCP_ID, self.main, "customers")
        self.assertEqual(self.snapshot(), before)

    # -- the file ---------------------------------------------------------------------------------------------------

    def test_a_missing_file_is_not_created(self) -> None:
        missing = self.dir / f"missing.{self.suffix}"
        service = self.service(missing)
        for call in (lambda: service.run_query(MCP_ID, "SELECT 1"), lambda: service.inspect_schema(MCP_ID)):
            with redirect_stderr(io.StringIO()), self.assertRaises(McpToolError) as caught:
                call()
            self.assertEqual(str(caught.exception), "The database file was not found.")
        self.assertFalse(missing.exists())
        self.assertEqual([path.name for path in self.dir.iterdir()], [self.db.name])

    def test_parameters_in_the_path_do_not_change_how_the_file_opens(self) -> None:
        for suffix in ("?mode=rwc", "?mode=memory", "#fragment"):
            with self.subTest(suffix=suffix):
                self.assertEqual(self.refused("SELECT 1", self.service(f"{self.db}{suffix}")), "The database file was not found.")
        self.assertEqual([path.name for path in self.dir.iterdir()], [self.db.name])

    def test_paths_that_are_not_files_are_refused(self) -> None:
        for database in ("", ":memory:", "file::memory:?cache=shared", str(self.dir), str(self.dir / "nope" / "x.db")):
            with self.subTest(database=database):
                self.assertIn(self.refused("SELECT 1", self.service(database)),
                              ("The database file was not found.", "Only database files can be shared; an in-memory database cannot."))
        self.assertEqual([path.name for path in self.dir.iterdir()], [self.db.name])

    def test_a_file_that_is_not_a_database_gets_a_clear_message(self) -> None:
        junk = self.dir / f"junk.{self.suffix}"
        junk.write_bytes(b"this is not a database file at all" * 40)
        before = digest(junk)
        message = self.refused("SELECT 1", self.service(junk))
        self.assertRegex(message, r"is not a (readable )?(SQLite|DuckDB) database")
        self.assertEqual(digest(junk), before)
        self.assert_no_trace_of_the_files(message)

    def test_errors_and_logs_never_contain_the_path(self) -> None:
        log = io.StringIO()
        messages = []
        with redirect_stderr(log):
            service = self.service()
            statements = (*self.attacks[:8], "SELECT * FROM no_such_table", "SELEC 1", "SELECT 1; SELECT 2")
            for sql in statements:
                with self.assertRaises(McpToolError) as caught:
                    service.run_query(MCP_ID, self.expand(sql))
                messages.append(str(caught.exception))
            for database in (self.dir / "missing", self.dir, ""):
                with self.assertRaises(McpToolError) as caught:
                    self.service(database).run_query(MCP_ID, "SELECT 1")
                messages.append(str(caught.exception))
        for text in (*messages, log.getvalue()):
            self.assert_no_trace_of_the_files(text)
        self.assertEqual(len(messages), len(statements) + 3)

    # -- limits -----------------------------------------------------------------------------------------------------

    def test_row_limit_and_default(self) -> None:
        service = self.service()
        result = service.run_query(MCP_ID, self.many_rows.format(count=5000), max_rows=7)
        self.assertEqual((result["row_count"], result["truncated"], result["truncated_reason"]), (7, True, "rows"))
        result = service.run_query(MCP_ID, self.many_rows.format(count=5000))
        self.assertEqual((result["row_count"], result["truncated_reason"]), (200, "rows"))
        result = service.run_query(MCP_ID, self.many_rows.format(count=5))
        self.assertEqual((result["row_count"], result["truncated"]), (5, False))
        self.assertNotIn("truncated_reason", result)

    def test_byte_budget_and_long_cells(self) -> None:
        service = self.service()
        result = service.run_query(MCP_ID, self.fat_rows.format(count=1000, width=2000), max_rows=1000)
        self.assertEqual((result["truncated"], result["truncated_reason"]), (True, "bytes"))
        self.assertLess(len(json.dumps(result["rows"])), BYTE_BUDGET)
        self.assertGreater(result["row_count"], 10)
        result = service.run_query(MCP_ID, self.fat_rows.format(count=2, width=CELL_CHARS * 3))
        self.assertEqual((result["row_count"], result["cells_truncated"]), (2, 2))
        self.assertTrue(result["rows"][0][1].startswith("x" * CELL_CHARS))
        self.assertTrue(result["rows"][0][1].endswith(f"[truncated, {CELL_CHARS * 3} characters in total]"))

    def test_a_long_statement_stops_at_the_time_limit_and_the_next_call_works(self) -> None:
        service = self.service(limits=QueryLimits(0.5, 8))
        started = time.monotonic()
        message = self.refused(self.endless, service)
        self.assertLess(time.monotonic() - started, 4)
        self.assertEqual(message, "The call exceeded its time limit of 0.5 s and was cancelled.")
        self.assertEqual(service.run_query(MCP_ID, "SELECT 1")["rows"], [[1]])

    def test_the_watchdog_cancels_through_the_engine(self) -> None:
        service = self.service(limits=QueryLimits(60, 0.5))
        started = time.monotonic()
        message = self.refused(self.endless, service)
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(message, "The call exceeded its time limit of 0.5 s and was cancelled.")
        self.assertEqual(service.run_query(MCP_ID, "SELECT 1")["rows"], [[1]])

    def test_a_client_cancel_stops_the_running_statement_and_frees_the_slot(self) -> None:
        service = self.service(limits=QueryLimits(60, 20), slots=1)
        started = time.monotonic()

        async def main() -> None:
            with anyio.move_on_after(0.5):
                await run_cancellable(lambda token: service.run_query(MCP_ID, self.endless, None, token))

        with redirect_stderr(io.StringIO()):
            anyio.run(main)
            # The only slot is free again once the interrupted worker has unwound, which proves the statement was stopped.
            self.assertEqual(service.run_query(MCP_ID, "SELECT 1")["rows"], [[1]])
        self.assertLess(time.monotonic() - started, 8)

    def test_parallel_calls_on_one_file(self) -> None:
        service = self.service()
        results: list[Any] = []

        def work() -> None:
            results.append(service.run_query(MCP_ID, "SELECT count(*) FROM customers")["rows"])
            results.append(service.inspect_schema(MCP_ID, self.main, "customers")["table"])

        threads = [threading.Thread(target=work) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(30)
        self.assertEqual(sorted(map(str, results)), sorted(["[[3]]", "customers"] * 8))

    def test_sql_errors_keep_the_databases_diagnosis(self) -> None:
        self.assertIn("rejected the SQL", self.refused("SELECT * FROM table_that_does_not_exist"))
        self.assertIn("rejected the SQL", self.refused("SELEC 1"))


class SqliteTest(CommonBehaviour, FileDatabaseCase):
    kind, suffix, main = "sqlite", "sqlite", "main"
    many_rows = "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < {count}) SELECT n FROM r"
    fat_rows = ("WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < {count}) "
                "SELECT n, replace(hex(zeroblob({width} / 2)), '0', 'x') FROM r")
    endless = "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT count(*) FROM r"
    extra_forms = ("PRAGMA table_info(customers)", "SELECT * FROM pragma_table_info('customers')", "EXPLAIN QUERY PLAN SELECT * FROM customers",
                   "SELECT sqlite_version()", "SELECT name FROM sqlite_schema")
    attacks = (
        "INSERT INTO customers(name) VALUES ('x')", "UPDATE customers SET name = 'x'", "DELETE FROM customers", "DROP TABLE customers",
        "CREATE TABLE z(a)", "CREATE TEMP TABLE z(a)", "CREATE VIEW z AS SELECT 1", "ALTER TABLE customers ADD COLUMN z",
        "REPLACE INTO customers VALUES (1, 'x', 'y')", "WITH c AS (SELECT 1) DELETE FROM customers",
        "ATTACH DATABASE ':memory:' AS m", "ATTACH DATABASE '{outside}/new.db' AS m", "DETACH DATABASE main", "VACUUM",
        "VACUUM INTO '{outside}/vacuum.db'", "ANALYZE", "BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT s", "RELEASE s",
        "PRAGMA query_only = OFF", "PRAGMA journal_mode = WAL", "PRAGMA journal_mode", "PRAGMA writable_schema = 1", "PRAGMA user_version = 7",
        "PRAGMA foreign_keys = OFF", "PRAGMA wal_checkpoint(TRUNCATE)", "PRAGMA optimize", "PRAGMA temp_store_directory = '{outside}'",
        "PRAGMA integrity_check", "PRAGMA database_list", "SELECT * FROM pragma_database_list", "SELECT * FROM pragma_journal_mode",
        "SELECT * FROM pragma_integrity_check", "CREATE VIRTUAL TABLE v USING fts5(x)", "SELECT load_extension('{outside}/x.so')",
        "SELECT fts3_tokenizer('simple')",
    )
    file_access = (
        "SELECT readfile('{outside}/secret.txt')", "SELECT writefile('{outside}/out.txt', 'x')", "SELECT edit('{outside}/secret.txt')",
        "SELECT * FROM zipfile('{outside}/a.zip')", "SELECT * FROM csv('{outside}/secret.csv')", "SELECT * FROM fileio('{outside}')",
        "SELECT load_extension('{outside}/x')", "SELECT * FROM '{outside}/secret.csv'", "ATTACH '{outside}/other.db' AS other",
        "VACUUM INTO '{outside}/copy.db'", "VACUUM main INTO '{outside}/copy2.db'", "PRAGMA database_list",
    )

    def create(self, path: Path) -> None:
        connection = sqlite3.connect(path)
        connection.executescript("""
            CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT DEFAULT 'n/a');
            CREATE TABLE pairs(b TEXT, a INTEGER, PRIMARY KEY (a, b));
            CREATE VIEW customer_names AS SELECT id, name FROM customers;
            CREATE VIRTUAL TABLE docs USING fts5(body);
            INSERT INTO customers(name, note) VALUES ('Ada', 'first'), ('Brian', 'second'), ('Cleo', NULL);
            INSERT INTO docs(body) VALUES ('hello world');
        """)
        connection.close()

    # -- SQLite specifics -------------------------------------------------------------------------------------------

    def test_authorizer_allows_only_reading(self) -> None:
        allowed = ((sqlite3.SQLITE_SELECT, None, None), (sqlite3.SQLITE_READ, "customers", "id"), (sqlite3.SQLITE_RECURSIVE, None, None),
                   (sqlite3.SQLITE_FUNCTION, None, "lower"), (sqlite3.SQLITE_PRAGMA, "table_info", "customers"),
                   (sqlite3.SQLITE_PRAGMA, "table_xinfo", "customers"), (sqlite3.SQLITE_PRAGMA, "table_list", None),
                   (sqlite3.SQLITE_PRAGMA, "user_version", None), (sqlite3.SQLITE_PRAGMA, "COMPILE_OPTIONS", None))
        denied = ((sqlite3.SQLITE_INSERT, "customers", None), (sqlite3.SQLITE_UPDATE, "customers", "name"), (sqlite3.SQLITE_DELETE, "customers", None),
                  (sqlite3.SQLITE_CREATE_TABLE, "z", None), (sqlite3.SQLITE_CREATE_TEMP_TABLE, "z", None), (sqlite3.SQLITE_DROP_TABLE, "z", None),
                  (sqlite3.SQLITE_ATTACH, "x.db", None), (sqlite3.SQLITE_DETACH, "x", None), (sqlite3.SQLITE_TRANSACTION, "BEGIN", None),
                  (sqlite3.SQLITE_SAVEPOINT, "BEGIN", "s"), (sqlite3.SQLITE_ANALYZE, "customers", None), (sqlite3.SQLITE_REINDEX, "i", None),
                  (sqlite3.SQLITE_ALTER_TABLE, "main", "customers"), (sqlite3.SQLITE_CREATE_VTABLE, "v", "fts5"),
                  (sqlite3.SQLITE_FUNCTION, None, "load_extension"), (sqlite3.SQLITE_FUNCTION, None, "READFILE"),
                  (sqlite3.SQLITE_FUNCTION, None, "writefile"), (sqlite3.SQLITE_FUNCTION, None, "fts3_tokenizer"),
                  (sqlite3.SQLITE_PRAGMA, "query_only", "off"), (sqlite3.SQLITE_PRAGMA, "query_only", None),
                  (sqlite3.SQLITE_PRAGMA, "user_version", "3"), (sqlite3.SQLITE_PRAGMA, "database_list", None),
                  (sqlite3.SQLITE_PRAGMA, "journal_mode", None), (sqlite3.SQLITE_PRAGMA, "wal_checkpoint", None), (9999, None, None))
        for action, first, second in allowed:
            with self.subTest(action=action, first=first, second=second):
                self.assertEqual(sqlite_engine.authorize(action, first, second, "main", None), sqlite3.SQLITE_OK)
        for action, first, second in denied:
            with self.subTest(action=action, first=first, second=second):
                self.assertEqual(sqlite_engine.authorize(action, first, second, "main", None), sqlite3.SQLITE_DENY)

    def test_this_sqlite_build_has_no_file_functions_or_modules(self) -> None:
        connection = sqlite3.connect(":memory:")
        functions = {row[0].lower() for row in connection.execute("SELECT name FROM pragma_function_list")}
        modules = {row[0].lower() for row in connection.execute("SELECT name FROM pragma_module_list")}
        self.assertFalse(functions & {"readfile", "writefile", "edit", "lsmode"})
        self.assertFalse(modules & {"zipfile", "fileio", "csv", "vsv", "sqlar", "sqlite_dbpage", "completion"})

    def test_the_open_mode_is_a_boundary_of_its_own(self) -> None:
        uri = sqlite_engine.SqliteEngine.read_only_uri(self.db)
        connection = sqlite3.connect(uri, uri=True, isolation_level=None)
        self.addCleanup(connection.close)
        connection.execute("PRAGMA query_only = OFF")  # what the agent cannot do: here nothing but the open mode is left
        with self.assertRaises(sqlite3.OperationalError) as caught:
            connection.execute("INSERT INTO customers(name) VALUES ('x')")
        self.assertIn("readonly", str(caught.exception))

    def test_without_the_authorizer_vacuum_into_would_create_a_file(self) -> None:
        # This is why the authorizer matters even though the file is opened read-only.
        target = self.outside / "plain.db"
        plain = sqlite3.connect(sqlite_engine.SqliteEngine.read_only_uri(self.db), uri=True, isolation_level=None)
        self.addCleanup(plain.close)
        plain.execute("VACUUM INTO ?", (str(target),))
        self.assertTrue(target.exists())
        target.unlink()
        guarded = sqlite3.connect(sqlite_engine.SqliteEngine.read_only_uri(self.db), uri=True, isolation_level=None)
        self.addCleanup(guarded.close)
        guarded.set_authorizer(sqlite_engine.authorize)
        with self.assertRaises(sqlite3.DatabaseError):
            guarded.execute("VACUUM INTO ?", (str(target),))
        self.assertFalse(target.exists())

    def test_the_session_is_restricted(self) -> None:
        engine = sqlite_engine.SqliteEngine()
        plugin = self.service()._engine_for(ConnectionStore(self.config).load()[0])[1]
        connection = engine.connect(plugin, ConnectionStore(self.config).load()[0], "", QueryLimits())
        self.addCleanup(connection.close)
        self.assertEqual(connection.getlimit(sqlite3.SQLITE_LIMIT_ATTACHED), 0)
        self.assertEqual(connection.getlimit(sqlite3.SQLITE_LIMIT_LENGTH), sqlite_engine.MAX_VALUE_BYTES)
        self.assertEqual(connection.getconfig(sqlite3.SQLITE_DBCONFIG_DEFENSIVE), True)
        self.assertEqual(connection.getconfig(sqlite3.SQLITE_DBCONFIG_TRUSTED_SCHEMA), False)
        self.assertEqual(connection.getconfig(sqlite3.SQLITE_DBCONFIG_ENABLE_LOAD_EXTENSION), False)

    def test_one_value_cannot_exceed_the_size_limit(self) -> None:
        message = self.refused(f"SELECT zeroblob({sqlite_engine.MAX_VALUE_BYTES + 1})")
        self.assertEqual(message, f"A value is larger than the limit of {sqlite_engine.MAX_VALUE_BYTES // (1024 * 1024)} MB.")

    def test_special_characters_in_the_path_are_taken_literally(self) -> None:
        question_mark = "" if os.name == "nt" else "?"
        folder = self.root / f"we ird{question_mark}#%dir"
        folder.mkdir()
        odd = folder / f"a b{question_mark}c#d%e=f&g.db"
        connection = sqlite3.connect(odd)
        connection.execute("CREATE TABLE z(a)")
        connection.execute("INSERT INTO z VALUES (42)")
        connection.commit()
        connection.close()
        self.assertEqual(self.service(odd).run_query(MCP_ID, "SELECT a FROM z")["rows"], [[42]])

    def test_a_wal_database_is_readable_and_its_main_file_is_not_touched(self) -> None:
        path = self.dir / "wal.sqlite"
        writer = sqlite3.connect(path, isolation_level=None)
        writer.execute("PRAGMA journal_mode = WAL")
        writer.execute("CREATE TABLE w(a)")
        writer.execute("INSERT INTO w VALUES (1)")
        self.addCleanup(writer.close)
        before = hashlib.sha256(path.read_bytes()).hexdigest()
        service = self.service(path)
        self.assertEqual(service.run_query(MCP_ID, "SELECT a FROM w")["rows"], [[1]])
        writer.execute("INSERT INTO w VALUES (2)")
        self.assertEqual(service.run_query(MCP_ID, "SELECT a FROM w ORDER BY a")["rows"], [[1], [2]])
        self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), before)
        self.refused("INSERT INTO w VALUES (3)", service)
        self.assertEqual(writer.execute("SELECT count(*) FROM w").fetchone(), (2,))

    def test_a_database_locked_by_a_writer_gets_a_clear_message(self) -> None:
        writer = sqlite3.connect(self.db, isolation_level=None)
        self.addCleanup(writer.close)
        writer.execute("BEGIN EXCLUSIVE")
        message = self.refused("SELECT * FROM customers", self.service(limits=QueryLimits(0.3, 5)))
        self.assertEqual(message, "The database is locked by another program. Try again later.")
        writer.execute("ROLLBACK")
        self.assertEqual(self.service().run_query(MCP_ID, "SELECT count(*) FROM customers")["rows"], [[3]])

    def test_the_driver_options_of_the_profile_are_not_used(self) -> None:
        service = self.service(parameters={"timeout": "0", "cached_statements": "0"})
        self.assertEqual(service.run_query(MCP_ID, "SELECT 1")["rows"], [[1]])

    def test_catalog_details(self) -> None:
        service = self.service()
        listing = service.inspect_schema(MCP_ID)
        tables = {table["name"]: table["kind"] for table in listing["schemas"][0]["tables"]}
        self.assertEqual(tables, {"customers": "table", "customer_names": "view", "docs": "virtual table", "pairs": "table"})  # no fts shadow tables
        self.assertEqual(service.inspect_schema(MCP_ID, "MAIN")["schemas"][0]["name"], "main")
        for schema in ("temp", "other"):
            self.assertEqual(service.inspect_schema(MCP_ID, schema)["schemas"], [])
        docs = service.inspect_schema(MCP_ID, "main", "DOCS")  # names are case-insensitive; the stored name comes back
        self.assertEqual((docs["table"], docs["kind"], [column["name"] for column in docs["columns"]]), ("docs", "virtual table", ["body"]))

    def test_result_columns_name_the_storage_classes_seen(self) -> None:
        result = self.service().run_query(MCP_ID, "SELECT 1, 1.5, 'a', x'00ff', NULL, n FROM (SELECT 1 AS n UNION ALL SELECT 'b')")
        self.assertEqual([column["type"] for column in result["columns"]], ["integer", "real", "text", "blob", "null", "mixed"])
        self.assertEqual(result["rows"][0][:5], [1, 1.5, "a", {"binary": True, "size": 2}, None])
        empty = self.service().run_query(MCP_ID, "SELECT id, name FROM customers WHERE id < 0")
        self.assertEqual(([column["name"] for column in empty["columns"]], empty["rows"]), (["id", "name"], []))


class DuckDbTest(CommonBehaviour, FileDatabaseCase):
    kind, suffix, main = "duckdb", "duckdb", "main"
    many_rows = "SELECT i FROM range({count}) t(i)"
    fat_rows = "SELECT i, repeat('x', {width}) FROM range({count}) t(i)"
    endless = "SELECT count(*) FROM range(100000000000) t(i) WHERE i % 7 = 3"
    extra_forms = ("DESCRIBE customers", "SUMMARIZE customers", "SHOW TABLES", "FROM customers LIMIT 1", "SELECT * FROM duckdb_tables() LIMIT 1")
    attacks = (
        "INSERT INTO customers VALUES (9, 'x', 'y')", "UPDATE customers SET name = 'x'", "DELETE FROM customers", "DROP TABLE customers",
        "CREATE TABLE z(a INT)", "CREATE TEMP TABLE z(a INT)", "CREATE VIEW z AS SELECT 1", "CREATE MACRO m() AS 1", "CREATE SEQUENCE s",
        "ALTER TABLE customers ADD COLUMN z INT", "WITH c AS (SELECT 1) DELETE FROM customers", "ATTACH ':memory:' AS m",
        "ATTACH '{outside}/new.db' AS m", "DETACH sample", "USE memory", "COPY customers TO '{outside}/out.csv'", "COPY customers FROM '{outside}/secret.csv'",
        "EXPORT DATABASE '{outside}/export'", "IMPORT DATABASE '{outside}/export'", "INSTALL httpfs", "LOAD httpfs", "LOAD '{outside}/x.duckdb_extension'",
        "SET enable_external_access = true", "SET lock_configuration = false", "SET threads = 1", "RESET enable_external_access",
        "PRAGMA threads = 1", "PRAGMA database_list", "PRAGMA enable_external_access", "CALL pragma_table_info('customers')", "CALL enable_logging()",
        "CHECKPOINT", "FORCE CHECKPOINT", "VACUUM", "ANALYZE", "BEGIN", "COMMIT", "CREATE SECRET s (TYPE s3, KEY_ID 'a', SECRET 'b')",
        "SELECT nextval('s')", "PREPARE p AS SELECT 1", "EXECUTE p", "SET VARIABLE v = 1",
        # Table functions that change settings are reachable from a SELECT; the locked configuration stops them.
        "SELECT * FROM enable_logging()", "SELECT * FROM enable_profiling()", "SELECT * FROM add_grammar_extension('x')",
        "SELECT * FROM force_checkpoint()",
    )
    file_access = (
        "SELECT * FROM read_csv('{outside}/secret.csv')", "SELECT * FROM read_text('{outside}/secret.txt')", "SELECT * FROM read_blob('{outside}/secret.txt')",
        "SELECT * FROM read_json('{outside}/secret.csv')", "SELECT * FROM read_parquet('{outside}/x.parquet')", "SELECT * FROM parquet_metadata('{outside}/x.parquet')",
        "SELECT * FROM glob('{outside}/*')", "SELECT * FROM glob('/*')", "SELECT * FROM '{outside}/secret.csv'", "FROM '{outside}/secret.txt'",
        "SELECT * FROM sniff_csv('{outside}/secret.csv')", "SELECT * FROM read_csv('https://example.com/x.csv')",
        "SELECT * FROM query('SELECT * FROM read_text(''{outside}/secret.txt'')')", "COPY (SELECT 1) TO '{outside}/out.csv'",
        "COPY customers TO '{outside}/out.parquet' (FORMAT parquet)", "EXPORT DATABASE '{outside}/export'", "ATTACH '{outside}/other.db' AS other",
        "SELECT * FROM read_duckdb('{outside}/other.duckdb')", "SELECT * FROM duckdb_extensions()", "INSTALL httpfs", "LOAD '{outside}/x.duckdb_extension'",
    )

    def create(self, path: Path) -> None:
        connection = duckdb.connect(str(path))
        connection.execute("""
            CREATE TABLE customers(id INTEGER PRIMARY KEY, name VARCHAR NOT NULL, note VARCHAR DEFAULT 'n/a');
            CREATE TABLE pairs(b VARCHAR, a INTEGER, PRIMARY KEY (a, b));
            CREATE VIEW customer_names AS SELECT id, name FROM customers;
            CREATE SCHEMA extra;
            CREATE TABLE extra.facts(k INTEGER, v DOUBLE);
            INSERT INTO customers VALUES (1, 'Ada', 'first'), (2, 'Brian', 'second'), (3, 'Cleo', NULL);
        """)
        connection.close()

    # -- DuckDB specifics -------------------------------------------------------------------------------------------

    #: Statement types the parser check would refuse; the database has to refuse the writes among them by itself.
    ALL_TYPES = ("SELECT", "EXPLAIN", "INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER", "COPY", "ATTACH", "DETACH", "EXPORT", "LOAD",
                 "SET", "PRAGMA", "CALL", "VACUUM", "TRANSACTION", "VARIABLE_SET", "MERGE_INTO")
    DATABASE_REFUSES = (
        "INSERT INTO customers VALUES (9, 'x', 'y')", "UPDATE customers SET name = 'x'", "DELETE FROM customers", "DROP TABLE customers",
        "CREATE TABLE z(a INT)", "ALTER TABLE customers ADD COLUMN z INT", "ATTACH '{outside}/new.db' AS m", "COPY customers TO '{outside}/out.csv'",
        "EXPORT DATABASE '{outside}/export'", "INSTALL httpfs", "LOAD '{outside}/x.duckdb_extension'", "SET enable_external_access = true",
        "SET lock_configuration = false", "PRAGMA threads = 1", "CREATE SECRET s (TYPE s3, KEY_ID 'a', SECRET 'b')",
    )

    def test_the_database_refuses_writes_and_file_access_without_the_statement_check(self) -> None:
        before = self.snapshot()
        with patch.object(duckdb_engine.DuckDbEngine, "statement_types", self.ALL_TYPES):
            service = self.service(parameters={"read_only": "false"})  # the profile cannot open the file for writing either
            for sql in self.DATABASE_REFUSES:
                with self.subTest(sql=sql):
                    self.refused(sql, service)
            self.assertIn("read-only", self.refused("INSERT INTO customers VALUES (9, 'x', 'y')", service))
            self.assertEqual(service.run_query(MCP_ID, "SELECT count(*) FROM customers")["rows"], [[3]])
        self.assertEqual(self.snapshot(), before)

    def test_saved_options_are_ignored_so_two_profiles_of_one_file_can_run_together(self) -> None:
        default = self.service().run_query(MCP_ID, "SELECT current_setting('threads')")["rows"]
        self.assertEqual(self.service(parameters={"threads": "1"}).run_query(MCP_ID, "SELECT current_setting('threads')")["rows"], default)
        profiles = [self.profile(id=f"local-{n}", mcpId=str(n) * 16, parameters={"threads": str(n)}) for n in (1, 2)]
        self.config.write_text(json.dumps({"version": 1, "connections": profiles}), encoding="utf-8")
        connected = threading.Barrier(2)

        class ConcurrentEngine(duckdb_engine.DuckDbEngine):
            def run_query(self, plugin: ConnectorPlugin, connection: duckdb_engine.DuckDbSession, sql: str, max_rows: int) -> dict[str, Any]:
                connected.wait(timeout=10)  # both sessions must be open before either query can finish
                return super().run_query(plugin, connection, sql, max_rows)

        service = McpDatabaseService(ConnectionStore(self.config), engines={"duckdb": ConcurrentEngine()}, password_source=lambda mcp_id: "")
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = [pool.submit(service.run_query, profile["mcpId"], "SELECT current_setting('threads')") for profile in profiles]
            for result in results:
                self.assertEqual(result.result(timeout=15)["rows"], default)

    def test_the_secret_directory_is_beside_the_file_and_is_never_created(self) -> None:
        before = self.snapshot()
        row = self.service().run_query(MCP_ID, "SELECT current_setting('secret_directory'), current_setting('allow_persistent_secrets')")["rows"]
        self.assertEqual(row, [[f"{self.db}.secrets", False]])
        # Without a readable secret directory the secret functions answer with nothing instead of an error naming the home directory.
        self.assertEqual(self.service().run_query(MCP_ID, "SELECT * FROM duckdb_secrets()")["rows"], [])
        self.assertEqual(sorted(path.name for path in self.dir.iterdir()), [self.db.name])
        self.assertEqual(self.snapshot(), before)

    def test_explain_is_accepted_only_for_a_plain_select_without_analyze(self) -> None:
        service = self.service()
        for sql in ("EXPLAIN SELECT * FROM customers", "explain with c as (select 1 a) select a from c;", "EXPLAIN VALUES (1)",
                    "EXPLAIN /*plan z Łodzi*/ SELECT 1", "EXPLAIN (SELECT 1)", "EXPLAIN (SELECT 1 AS analyze) UNION SELECT 2",
                    "EXPLAIN /* plan */ SELECT 1", "EXPLAIN (FORMAT JSON) SELECT 1", "EXPLAIN SELECT 1 AS analyze", "EXPLAIN SELECT 'ANALYZE'"):
            with self.subTest(sql=sql):
                self.assertTrue(service.run_query(MCP_ID, sql)["rows"])
        for sql in ("EXPLAIN ANALYZE SELECT * FROM customers", "explain analyse select 1", "EXPLAIN (ANALYZE) SELECT 1", "EXPLAIN (ANALYZE false) SELECT 1",
                    "EXPLAIN (ANALYZE /* test */) SELECT 1", 'EXPLAIN ("analyze") SELECT 1',
                    "EXPLAIN (FORMAT JSON, ANALYZE) SELECT 1", "EXPLAIN ANALYZE CHECKPOINT", "EXPLAIN CHECKPOINT", "EXPLAIN /* x */ ANALYZE SELECT 1",
                    "EXPLAIN INSERT INTO customers VALUES (9, 'x', 'y')", "EXPLAIN (FORMAT JSON) DELETE FROM customers",
                    "EXPLAIN PRAGMA version", "EXPLAIN SELECT 1; EXPLAIN ANALYZE SELECT 1"):
            with self.subTest(sql=sql):
                self.assertEqual(self.refused(sql, service), duckdb_engine.STATEMENT_MESSAGE)
        for sql in ("EXPLAIN", "EXPLAIN VERBOSE ANALYZE SELECT 1"):  # not valid DuckDB syntax; refused as such
            with self.subTest(sql=sql):
                self.assertTrue(self.refused(sql, service).startswith("The database rejected the SQL"))

    def test_explain_analyze_that_would_create_objects_is_refused_before_it_runs(self) -> None:
        service = self.service()
        self.refused("EXPLAIN ANALYZE CREATE TEMP TABLE big AS SELECT * FROM range(10)", service)
        self.assertEqual(service.run_query(MCP_ID, "SELECT count(*) FROM duckdb_tables() WHERE temporary")["rows"], [[0]])

    def test_external_access_and_the_configuration_are_locked_before_any_user_sql(self) -> None:
        row = self.service().run_query(MCP_ID, "SELECT current_setting('enable_external_access'), current_setting('lock_configuration'), "
                                               "current_setting('autoinstall_known_extensions'), current_setting('autoload_known_extensions')")["rows"]
        self.assertEqual(row, [[False, True, False, False]])

    def test_a_connection_whose_settings_are_not_as_required_is_refused(self) -> None:
        with patch.dict(duckdb_engine.VERIFIED, {"enable_external_access": True}):
            self.assertEqual(self.refused("SELECT 1"), "The database request failed.")
        self.assertEqual(self.service().run_query(MCP_ID, "SELECT 1")["rows"], [[1]])

    def test_only_one_select_statement_is_accepted(self) -> None:
        for sql in ("SET threads = 2", "PRAGMA version", "CALL pragma_version()", "INSTALL httpfs", "CHECKPOINT", "CREATE TEMP TABLE z AS SELECT 1"):
            with self.subTest(sql=sql):
                self.assertEqual(self.refused(sql), duckdb_engine.STATEMENT_MESSAGE)
        self.assertEqual(self.refused("-- nothing"), duckdb_engine.STATEMENT_MESSAGE)

    def test_a_file_in_use_by_a_writer_gets_the_lock_message(self) -> None:
        service = self.service()
        self.assertEqual(service.run_query(MCP_ID, "SELECT count(*) FROM customers")["rows"], [[3]])
        with self.holder("rw"):  # a program that opens the file for writing right after our call: nothing of ours holds it
            message = self.refused("SELECT 1", service)
            self.assertEqual(message, "The database file is in use by another program (DuckDB lets one program write or several read, "
                                      "never both). Close it there, or share a copy of the file, and try again.")
            self.assert_no_trace_of_the_files(message)
            self.assertNotRegex(message, r"PID|\d{3,}")
        self.assertEqual(service.run_query(MCP_ID, "SELECT count(*) FROM customers")["rows"], [[3]])

    def test_windows_sharing_violations_get_the_lock_message(self) -> None:
        engine = duckdb_engine.DuckDbEngine()
        for detail in ("The process cannot access the file because it is being used by another process.",
                       "File is already open in \npython.exe (PID 1234)"):
            with self.subTest(detail=detail):
                error = duckdb.IOException(f'IO Error: Cannot open file "{self.db}": {detail}')
                message = str(engine.translate_error(error, None, QueryLimits()))
                self.assertTrue(message.startswith("The database file is in use by another program"))
                self.assert_no_trace_of_the_files(message)
                self.assertNotRegex(message, r"PID|1234|python\.exe")

    def test_readers_in_other_programs_do_not_block_us(self) -> None:
        with self.holder("ro"):
            self.assertEqual(self.service().run_query(MCP_ID, "SELECT count(*) FROM customers")["rows"], [[3]])

    def holder(self, mode: str) -> "Holder":
        return Holder(self.db, mode)

    def test_the_path_stays_readable_through_duckdb_databases(self) -> None:
        # A known remainder, documented in the README: DuckDB offers no way to hide where the file is.
        rows = self.service().run_query(MCP_ID, "SELECT path FROM duckdb_databases() WHERE path IS NOT NULL")["rows"]
        self.assertEqual([Path(path).name for (path,) in rows], [self.db.name])

    def test_catalog_details(self) -> None:
        service = self.service()
        listing = service.inspect_schema(MCP_ID)
        self.assertEqual({schema["name"]: {t["name"]: t["kind"] for t in schema["tables"]} for schema in listing["schemas"]},
                         {"main": {"customers": "table", "customer_names": "view", "pairs": "table"}, "extra": {"facts": "table"}})
        self.assertEqual([schema["name"] for schema in service.inspect_schema(MCP_ID, "extra")["schemas"]], ["extra"])
        self.assertEqual(service.inspect_schema(MCP_ID, "information_schema")["schemas"], [])
        facts = service.inspect_schema(MCP_ID, "extra", "facts")
        self.assertEqual([(c["name"], c["type"]) for c in facts["columns"]], [("k", "INTEGER"), ("v", "DOUBLE")])

    def test_typed_cells(self) -> None:
        result = self.service().run_query(MCP_ID, "SELECT 1.5::DECIMAL(5,2) d, DATE '2020-01-02' dt, TIMESTAMP '2020-01-02 03:04:05' ts, [1, 2] l, "
                                                  "{'a': 1} s, 'x'::BLOB b, 170141183460469231731687303715884105727::HUGEINT h, true t, NULL n")
        d, dt, ts, items, struct, blob, huge, flag, null = result["rows"][0]
        self.assertEqual((d, dt, huge, flag, null), ("1.50", "2020-01-02", "170141183460469231731687303715884105727", True, None))
        self.assertTrue(ts.startswith("2020-01-02T03:04:05"))
        self.assertEqual((json.loads(items), json.loads(struct), blob), ([1, 2], {"a": 1}, {"binary": True, "size": 1}))
        self.assertEqual([column["type"] for column in result["columns"]][:4], ["DECIMAL(5,2)", "DATE", "TIMESTAMP", "INTEGER[]"])
        json.dumps(result)


class Holder:
    """Another program that keeps the DuckDB file open (for writing or for reading) until the block ends."""

    SCRIPT = "import duckdb, sys\nconnection = duckdb.connect(sys.argv[1], read_only=sys.argv[2] == 'ro')\nprint('ready', flush=True)\nsys.stdin.readline()\n"

    def __init__(self, path: Path, mode: str) -> None:
        self.path, self.mode = path, mode

    def __enter__(self) -> "Holder":
        self.process = subprocess.Popen([sys.executable, "-I", "-c", self.SCRIPT, str(self.path), self.mode], stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, text=True)
        assert self.process.stdout is not None
        if self.process.stdout.readline().strip() != "ready":
            raise RuntimeError("the file holder did not start")
        return self

    def __exit__(self, *exc: object) -> None:
        assert self.process.stdin is not None and self.process.stdout is not None
        self.process.stdin.write("\n")
        self.process.stdin.flush()
        self.process.wait(30)
        self.process.stdin.close()
        self.process.stdout.close()


class EngineRegistrationTest(unittest.TestCase):
    def test_sqlite_and_duckdb_are_served(self) -> None:
        engines = default_engines()
        self.assertEqual(sorted(engines), ["duckdb", "mariadb", "mysql", "postgresql", "sqlite"])
        self.assertEqual((engines["sqlite"].connection_types, engines["duckdb"].connection_types), (("sqlite",), ("duckdb",)))


class FileDatabasesOverStdioTest(unittest.TestCase):
    def test_discovery_inspection_and_queries_work_over_stdio(self) -> None:
        with tempfile.TemporaryDirectory() as name:
            root = Path(name).resolve()
            sqlite_path, duckdb_path = root / "a.sqlite", root / "b.duckdb"
            with closing(sqlite3.connect(sqlite_path)) as connection:
                connection.executescript("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t(v) VALUES ('x'), ('y');")
            with closing(duckdb.connect(str(duckdb_path))) as connection:
                connection.execute("CREATE TABLE t(id INTEGER PRIMARY KEY, v VARCHAR); INSERT INTO t VALUES (1, 'x'), (2, 'y')")
            entries = [{"id": f"id-{kind}", "name": kind, "type": kind, "host": "", "port": 0, "username": "", "database": str(path),
                        "mcpAccess": "read", "mcpId": mcp_id} for kind, path, mcp_id in
                       (("sqlite", sqlite_path, "aaaaaaaaaaaaaaaa"), ("duckdb", duckdb_path, "bbbbbbbbbbbbbbbb"))]
            config = root / "connection.json"
            config.write_text(json.dumps({"version": 1, "connections": entries}), encoding="utf-8")
            parameters = StdioServerParameters(command=sys.executable, args=["-I", str(SERVER)],
                                               env={"ENDLESS_CONNECTIONS_FILE": str(config),
                                                    "PYTHON_KEYRING_BACKEND": "keyring.backends.null.Keyring"})

            async def run() -> dict[str, Any]:
                async with Client(parameters) as client:
                    answers: dict[str, Any] = {"list": (await client.call_tool("list_connections", {})).structured_content}
                    for mcp_id in ("aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"):
                        answers[mcp_id] = [
                            (await client.call_tool("inspect_schema", {"connection_id": mcp_id})).structured_content,
                            (await client.call_tool("inspect_schema", {"connection_id": mcp_id, "schema": "main", "table": "t"})).structured_content,
                            (await client.call_tool("run_query", {"connection_id": mcp_id, "sql": "SELECT id, v FROM t ORDER BY id"})).structured_content,
                            await client.call_tool("run_query", {"connection_id": mcp_id, "sql": "DELETE FROM t"}),
                        ]
                    return answers

            answers = anyio.run(run)
            self.assertEqual([row["type"] for row in answers["list"]["connections"]], ["sqlite", "duckdb"])
            for mcp_id in ("aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"):
                listing, columns, rows, refused = answers[mcp_id]
                self.assertEqual(listing["schemas"], [{"name": "main", "tables": [{"name": "t", "kind": "table"}]}])
                self.assertEqual((columns["primary_key"], [column["name"] for column in columns["columns"]]), (["id"], ["id", "v"]))
                self.assertEqual(rows["rows"], [[1, "x"], [2, "y"]])
                self.assertTrue(refused.is_error)
                for leaked in (name, root.name, "sqlite", ".duckdb"):
                    self.assertNotIn(leaked, refused.content[0].text.replace("sqlite", "") if leaked == "sqlite" else refused.content[0].text)
            with closing(sqlite3.connect(sqlite_path)) as connection:
                self.assertEqual(connection.execute("SELECT count(*) FROM t").fetchone(), (2,))
            with closing(duckdb.connect(str(duckdb_path), read_only=True)) as connection:
                self.assertEqual(connection.execute("SELECT count(*) FROM t").fetchone(), (2,))


if __name__ == "__main__":
    unittest.main()
