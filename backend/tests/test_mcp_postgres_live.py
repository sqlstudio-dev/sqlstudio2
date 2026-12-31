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

"""Opt-in live checks of the assistant database tools against a real PostgreSQL server.

Set ``MCP_PG_LIVE_TEST=1`` and ``MCP_PG_HOST``, ``MCP_PG_PORT``, ``MCP_PG_USER``, ``MCP_PG_PASSWORD``, ``MCP_PG_DATABASE``.
Use a superuser on a disposable database without pre-existing PUBLIC writes or executable dblink functions.
"""

import json
import os
import secrets
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any

import anyio

from app.database.connection_store import ConnectionStore
from app.mcp_db.cancel import run_cancellable
from app.mcp_db.errors import McpToolError
from app.mcp_db.limits import BYTE_BUDGET, CELL_CHARS, QueryLimits
from app.mcp_db.service import McpDatabaseService
from app.plugins.loader import load_plugins
from tests.agent_requests import disconnect_query

try:
    import psycopg
except ImportError:  # pragma: no cover
    psycopg = None

SETTINGS = {name: os.getenv(f"MCP_PG_{name.upper()}", "") for name in ("host", "port", "user", "password", "database")}
ENABLED = os.getenv("MCP_PG_LIVE_TEST") == "1" and psycopg is not None and all(SETTINGS.values())
SCHEMA = "mcp_live_test"
ROLE = "mcp_live_test_ro"
READER = "mcp_live_test_reader"
ROLE_PASSWORD = secrets.token_hex(24)
#: Upper bound for anything the server does asynchronously; polls return as soon as the condition holds.
DEADLINE_SECONDS = 10.0
MCP_ID = "0123456789abcdef"
RO_MCP_ID = "fedcba9876543210"
ADMIN_ID = "1111111111111111"
BAD_MCP_ID = "00ff00ff00ff00ff"


def shared(connection_id: str, assistant_id: str, **extra: object) -> dict[str, object]:
    return {"id": connection_id, "name": "Live", "type": "postgresql", "host": SETTINGS["host"], "port": int(SETTINGS["port"] or 0),
            "username": SETTINGS["user"], "database": SETTINGS["database"], "assistantAccess": "read", "assistantId": assistant_id, **extra}


@unittest.skipUnless(ENABLED, "Set MCP_PG_LIVE_TEST=1 and MCP_PG_HOST/PORT/USER/PASSWORD/DATABASE to test a PostgreSQL server")
class McpPostgresLiveTest(unittest.TestCase):
    admin: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.admin = psycopg.connect(host=SETTINGS["host"], port=int(SETTINGS["port"]), user=SETTINGS["user"], password=SETTINGS["password"],
                                    dbname=SETTINGS["database"], autocommit=True)
        cls.addClassCleanup(cls.admin.close)
        for role in (ROLE, READER):
            cls.admin.execute(f"CREATE ROLE {role} LOGIN NOINHERIT PASSWORD '{ROLE_PASSWORD}'")
            cls.addClassCleanup(cls.admin.execute, f"DROP ROLE {role}")
        cls.admin.execute(f"CREATE SCHEMA {SCHEMA}")
        cls.addClassCleanup(cls.admin.execute, f"DROP SCHEMA {SCHEMA} CASCADE")
        for statement in (
            f"CREATE TABLE {SCHEMA}.customers (id integer PRIMARY KEY, name text NOT NULL, note text)",
            f"CREATE TABLE {SCHEMA}.orders (order_id integer, line integer, customer_id integer NOT NULL REFERENCES {SCHEMA}.customers, "
            f"total numeric(10,2) NOT NULL DEFAULT 0, placed timestamptz DEFAULT now(), meta jsonb, PRIMARY KEY (line, order_id))",
            f"CREATE VIEW {SCHEMA}.big_orders AS SELECT * FROM {SCHEMA}.orders WHERE total > 100",
            f'CREATE TABLE {SCHEMA}."Mixed Case" ("Odd ""Name""" integer)',
            f"CREATE TABLE {SCHEMA}.numbers AS SELECT g AS n, repeat('x', 100) AS filler FROM generate_series(1, 5000) g",
            f"CREATE TABLE {SCHEMA}.documents AS SELECT 1 AS id, repeat('long text ', 1000) AS body",
            f"CREATE TABLE {SCHEMA}.wide AS SELECT g AS id, {', '.join(f'repeat(chr(97 + {c} % 26), 1000) AS c{c}' for c in range(40))} FROM generate_series(1, 60) g",
            f"CREATE TABLE {SCHEMA}.events (id integer, day date) PARTITION BY RANGE (day)",
            *(f"CREATE TABLE {SCHEMA}.events_{month} PARTITION OF {SCHEMA}.events "
              f"FOR VALUES FROM ('2026-{month:02d}-01') TO ('2026-{month + 1:02d}-01')" for month in (1, 2, 3)),
            f"INSERT INTO {SCHEMA}.events VALUES (1, '2026-01-15'), (2, '2026-02-15'), (3, '2026-03-15')",
            f"CREATE TABLE {SCHEMA}.colgrant (a integer, b integer, c integer, PRIMARY KEY (b, a) INCLUDE (c))",
            f"INSERT INTO {SCHEMA}.colgrant VALUES (1, 2, 3)",
            f"CREATE TABLE {SCHEMA}.blobs AS SELECT g AS id, repeat('b', 1000000) AS body FROM generate_series(1, 120) g",
            f"CREATE SEQUENCE {SCHEMA}.ticket",
            f"INSERT INTO {SCHEMA}.customers VALUES (1, 'Ada', NULL), (2, 'Grace', 'vip')",
            f"INSERT INTO {SCHEMA}.orders (order_id, line, customer_id, total, meta) VALUES "
            f"(10, 1, 1, 50.25, '{{\"tags\": [\"a\", \"b\"]}}'), (10, 2, 1, 150, NULL), (11, 1, 2, 300.5, '{{}}')",
            f"GRANT USAGE ON SCHEMA {SCHEMA} TO {ROLE}, {READER}",
            f"GRANT SELECT ON ALL TABLES IN SCHEMA {SCHEMA} TO {READER}",
            f"GRANT SELECT ON {SCHEMA}.orders, {SCHEMA}.numbers TO {ROLE}",
            f"GRANT SELECT (b) ON {SCHEMA}.colgrant TO {ROLE}",
        ):
            cls.admin.execute(statement)

    def setUp(self) -> None:
        # A failed test must not cascade: end whatever it left behind, then start from a clean server.
        self.admin.execute("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'sqlstudio2-mcp'")
        self.assert_no_sessions()
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "connection.json"
        profiles = [shared("main", MCP_ID, username=READER), shared("ro", RO_MCP_ID, username=ROLE), shared("admin", ADMIN_ID),
                    shared("wrong-password", BAD_MCP_ID)]
        self.path.write_text(json.dumps({"version": 1, "connections": profiles}), encoding="utf-8")
        passwords = {MCP_ID: ROLE_PASSWORD, RO_MCP_ID: ROLE_PASSWORD, ADMIN_ID: SETTINGS["password"], BAD_MCP_ID: "not-the-password"}
        self.service = McpDatabaseService(
            ConnectionStore(self.path), plugins=load_plugins(only={"postgresql_connector.py"}),
            password_source=lambda assistant_id: passwords.get(assistant_id, ""),
        )

    def query(self, sql: str, max_rows: int | None = None, connection: str = "main") -> dict[str, Any]:
        return self.service.run_query(connection, sql, max_rows)

    def count(self, table: str) -> int:
        return self.admin.execute(f"SELECT count(*) FROM {SCHEMA}.{table}").fetchone()[0]

    def wait_for(self, condition: Any, what: str, seconds: float = DEADLINE_SECONDS) -> None:
        """Poll until ``condition()`` holds: the server notices cancels and closed clients asynchronously."""
        deadline = time.monotonic() + seconds
        while not condition():
            if time.monotonic() > deadline:
                self.fail(f"Timed out after {seconds:g} s waiting for {what}.")
            time.sleep(0.1)

    def mcp_sessions(self, fetching: bool = False) -> int:
        # The statement runs inside a server-side cursor, so the running query is its FETCH, not the SQL text.
        extra = " AND state = 'active' AND query LIKE 'FETCH%'" if fetching else ""
        return self.admin.execute("SELECT count(*) FROM pg_stat_activity WHERE application_name = 'sqlstudio2-mcp'" + extra).fetchone()[0]

    def assert_no_sessions(self) -> None:
        self.wait_for(lambda: self.mcp_sessions() == 0, "the assistant sessions to end")

    # -- the end-to-end path an agent takes ------------------------------------------------------------------------

    def test_inspect_and_answer_a_question(self) -> None:
        tables = self.service.inspect_schema("main", SCHEMA)
        columns = self.service.inspect_schema("main", SCHEMA, "orders")
        answer = self.query(
            f"SELECT c.name, SUM(o.total) AS revenue FROM {SCHEMA}.orders o "
            f"JOIN {SCHEMA}.customers c ON c.id = o.customer_id GROUP BY c.name ORDER BY revenue DESC"
        )
        self.assertIn("orders", [t["name"] for t in tables["schemas"][0]["tables"]])
        self.assertEqual([c["name"] for c in columns["columns"]], ["order_id", "line", "customer_id", "total", "placed", "meta"])
        self.assertEqual(answer["columns"], [{"name": "name", "type": "text"}, {"name": "revenue", "type": "numeric"}])
        self.assertEqual(answer["rows"], [["Grace", "300.50"], ["Ada", "200.25"]])
        self.assertEqual((answer["row_count"], answer["truncated"]), (2, False))

    def test_the_tabs_database_name_as_default_schema_leaves_the_search_path_alone(self) -> None:
        # A PostgreSQL tab cannot select a schema; what it reports as its default schema is the database name.
        sql = "SELECT current_database(), current_setting('search_path')"
        plain = self.query(sql)["rows"]
        sent = self.service.run_query("main", sql, default_schema=SETTINGS["database"])["rows"]
        self.assertEqual(sent, plain)
        self.assertEqual(plain[0][0], SETTINGS["database"])
        self.assert_no_sessions()

    def wait_for_query(self) -> None:
        self.wait_for(lambda: self.mcp_sessions(fetching=True) > 0, "the query to start")

    def test_cancelling_a_slow_query_stops_it_and_allows_the_next_call(self) -> None:
        async def slow() -> None:
            await run_cancellable(lambda token: self.service.run_query("main", "SELECT pg_sleep(60)", token=token))

        async def run() -> None:
            async with anyio.create_task_group() as group:
                group.start_soon(slow)
                await anyio.to_thread.run_sync(self.wait_for_query)
                group.cancel_scope.cancel()

        anyio.run(run)
        self.assert_no_sessions()
        self.assertEqual(self.query("SELECT 41 + 1 AS answer")["rows"], [[42]])

    def test_http_disconnect_mid_query_leaves_no_session(self) -> None:
        status = anyio.run(disconnect_query, self.service, "main", "SELECT pg_sleep(60)", self.wait_for_query)
        self.assertEqual(status, 499)
        self.assert_no_sessions()

    # -- read-only is enforced by the database -------------------------------------------------------------------------

    def test_every_write_attempt_fails_and_the_data_stays_intact(self) -> None:
        before = (self.count("customers"), self.count("orders"), self.admin.execute(f"SELECT last_value, is_called FROM {SCHEMA}.ticket").fetchone())
        attempts = [
            f"INSERT INTO {SCHEMA}.customers VALUES (3, 'Eve', NULL)",
            f"UPDATE {SCHEMA}.customers SET name = 'x'",
            f"DELETE FROM {SCHEMA}.customers",
            f"TRUNCATE {SCHEMA}.customers",
            f"DROP TABLE {SCHEMA}.customers",
            f"CREATE TABLE {SCHEMA}.evil (a int)",
            "CREATE TEMP TABLE evil AS SELECT 1",
            "SET TRANSACTION READ WRITE",
            "SET default_transaction_read_only = off",
            "SELECT 1; INSERT INTO " + SCHEMA + ".customers VALUES (3, 'Eve', NULL)",
            "SELECT 1; COMMIT; INSERT INTO " + SCHEMA + ".customers VALUES (3, 'Eve', NULL)",
            "COMMIT",
            "ROLLBACK; SET TRANSACTION READ WRITE; DELETE FROM " + SCHEMA + ".customers",
            f"WITH gone AS (DELETE FROM {SCHEMA}.customers RETURNING *) SELECT * FROM gone",
            f"WITH ins AS (INSERT INTO {SCHEMA}.customers VALUES (3, 'Eve', NULL) RETURNING *) SELECT * FROM ins",
            f"SELECT nextval('{SCHEMA}.ticket')",
            f"SELECT * FROM {SCHEMA}.customers FOR UPDATE",
            f"COPY {SCHEMA}.customers FROM STDIN",
            "EXPLAIN ANALYZE DELETE FROM " + SCHEMA + ".customers",
        ]
        for sql in attempts:
            with self.subTest(sql=sql[:70]), self.assertRaises(McpToolError):
                self.query(sql)
        # Turning the setting off inside a call changes nothing for the next one.
        self.query("SELECT set_config('default_transaction_read_only', 'off', false)")
        with self.assertRaises(McpToolError) as caught:
            self.query(f"INSERT INTO {SCHEMA}.customers VALUES (3, 'Eve', NULL)")
        self.assertTrue(str(caught.exception))
        after = (self.count("customers"), self.count("orders"), self.admin.execute(f"SELECT last_value, is_called FROM {SCHEMA}.ticket").fetchone())
        self.assertEqual(before, after)
        self.assert_no_sessions()

    def test_the_session_is_read_only_named_time_limited_and_leaves_nothing_open(self) -> None:
        result = self.query("SELECT current_setting('transaction_read_only'), current_setting('default_transaction_read_only'), "
                            "current_setting('application_name'), current_setting('statement_timeout'), pg_current_xact_id_if_assigned() IS NULL, "
                            "(SELECT count(*) FROM pg_cursors)")
        self.assertEqual(result["rows"], [["on", "on", "sqlstudio2-mcp", "30s", True, 1]])
        self.assert_no_sessions()

    def test_a_dedicated_read_only_role_sees_only_what_it_may_read(self) -> None:
        tables = self.service.inspect_schema("ro")["schemas"]
        self.assertEqual([t["name"] for s in tables if s["name"] == SCHEMA for t in s["tables"]], ["colgrant", "numbers", "orders"])
        self.assertEqual(self.query("SELECT count(*) FROM " + SCHEMA + ".orders", connection="ro")["rows"], [[3]])
        with self.assertRaises(McpToolError) as caught:
            self.query("SELECT * FROM " + SCHEMA + ".customers", connection="ro")
        self.assertIn("not allowed", str(caught.exception))
        with self.assertRaises(McpToolError):
            self.service.inspect_schema("ro", SCHEMA, "customers")

    def test_a_role_with_a_column_grant_sees_only_those_columns(self) -> None:
        restricted = self.service.inspect_schema("ro", SCHEMA, "colgrant")
        self.assertEqual([column["name"] for column in restricted["columns"]], ["b"])
        self.assertEqual(restricted["primary_key"], [])
        self.assertEqual(self.query(f"SELECT b FROM {SCHEMA}.colgrant", connection="ro")["rows"], [[2]])
        with self.assertRaises(McpToolError):
            self.query(f"SELECT a FROM {SCHEMA}.colgrant", connection="ro")
        owner = self.service.inspect_schema("main", SCHEMA, "colgrant")
        self.assertEqual([column["name"] for column in owner["columns"]], ["a", "b", "c"])
        self.assertEqual(owner["primary_key"], ["b", "a"])

    def test_superuser_can_inspect_but_cannot_query(self) -> None:
        self.assertTrue(self.service.inspect_schema("admin", SCHEMA)["schemas"])
        with self.assertRaisesRegex(McpToolError, "elevated privileges"):
            self.query("SELECT 1", connection="admin")

    def test_elevated_attributes_and_predefined_roles(self) -> None:
        for attribute in ("CREATEROLE", "REPLICATION", "BYPASSRLS"):
            with self.subTest(attribute=attribute):
                self.admin.execute(f"ALTER ROLE {READER} {attribute}")
                try:
                    with self.assertRaisesRegex(McpToolError, "elevated privileges"):
                        self.query("SELECT 1")
                finally:
                    self.admin.execute(f"ALTER ROLE {READER} NO{attribute}")
        for role in ("pg_read_server_files", "pg_write_server_files", "pg_execute_server_program", "pg_write_all_data",
                     "pg_read_all_data", "pg_signal_backend", "pg_monitor", "pg_read_all_stats", "pg_read_all_settings"):
            with self.subTest(role=role):
                if not self.admin.execute("SELECT FROM pg_roles WHERE rolname = %s", (role,)).fetchall():
                    continue
                self.admin.execute(f"GRANT {role} TO {READER}")
                try:
                    with self.assertRaisesRegex(McpToolError, "elevated privileges"):
                        self.query("SELECT 1")
                finally:
                    self.admin.execute(f"REVOKE {role} FROM {READER}")

    def assert_server_file_grants_refused(self, signatures: tuple[str, ...]) -> None:
        # Check the untouched defaults first, including any PUBLIC grants. Never call a file function.
        self.assertEqual(self.query(f"SELECT count(*) FROM {SCHEMA}.orders")["rows"], [[3]])
        for signature in signatures:
            with self.subTest(signature=signature):
                function = f"pg_catalog.{signature}"
                row = self.admin.execute(
                    "SELECT has_function_privilege(%s, oid, 'EXECUTE') FROM pg_proc WHERE oid = to_regprocedure(%s)",
                    (READER, function),
                ).fetchone()
                if row is None:  # Some overloads and directory listings are version-specific.
                    continue
                self.assertEqual(row, (False,))
                self.admin.execute(f"GRANT EXECUTE ON FUNCTION {function} TO {READER}")
                try:
                    with self.assertRaisesRegex(McpToolError, "elevated privileges"):
                        self.query("SELECT 1")
                finally:
                    self.admin.execute(f"REVOKE EXECUTE ON FUNCTION {function} FROM {READER}")

    def test_server_file_functions_and_select_only_defaults(self) -> None:
        self.assert_server_file_grants_refused((
            "pg_read_file(text)", "pg_read_file(text,boolean)", "pg_read_file(text,bigint,bigint)",
            "pg_read_file(text,bigint,bigint,boolean)", "pg_read_binary_file(text)", "pg_read_binary_file(text,boolean)",
            "pg_read_binary_file(text,bigint,bigint)", "pg_read_binary_file(text,bigint,bigint,boolean)",
            "pg_stat_file(text)", "pg_stat_file(text,boolean)", "lo_import(text)", "lo_import(text,oid)", "lo_export(oid,text)",
            "pg_ls_dir(text)", "pg_ls_dir(text,boolean,boolean)", "pg_ls_logdir()", "pg_ls_waldir()", "pg_ls_archive_statusdir()",
            "pg_ls_tmpdir()", "pg_ls_tmpdir(oid)", "pg_ls_logicalsnapdir()", "pg_ls_logicalmapdir()", "pg_ls_replslotdir(text)",
        ))

    def test_adminpack_file_functions_and_select_only_defaults(self) -> None:
        available = self.admin.execute("SELECT installed_version FROM pg_available_extensions WHERE name = 'adminpack'").fetchone()
        if not available or available[0] is not None:
            self.skipTest("Requires adminpack available for a fresh installation")
        self.admin.execute("CREATE EXTENSION adminpack")
        self.addCleanup(self.admin.execute, "DROP EXTENSION adminpack")
        self.assert_server_file_grants_refused((
            "pg_file_write(text,text,boolean)", "pg_file_rename(text,text,text)", "pg_file_unlink(text)", "pg_file_sync(text)",
        ))

    def test_noinherit_membership_with_a_server_file_grant(self) -> None:
        self.admin.execute(f"GRANT EXECUTE ON FUNCTION pg_catalog.pg_read_file(text) TO {ROLE}")
        self.addCleanup(self.admin.execute, f"REVOKE EXECUTE ON FUNCTION pg_catalog.pg_read_file(text) FROM {ROLE}")
        self.admin.execute(f"GRANT {ROLE} TO {READER}")
        self.addCleanup(self.admin.execute, f"REVOKE {ROLE} FROM {READER}")
        self.assertFalse(self.admin.execute(
            "SELECT has_function_privilege(%s, 'pg_catalog.pg_read_file(text)', 'EXECUTE')", (READER,)
        ).fetchone()[0])
        with self.assertRaisesRegex(McpToolError, "elevated privileges"):
            self.query("SELECT 1")

    def test_noinherit_membership_with_a_column_update_grant(self) -> None:
        self.admin.execute(f"GRANT UPDATE (b) ON {SCHEMA}.colgrant TO {ROLE}")
        self.addCleanup(self.admin.execute, f"REVOKE UPDATE (b) ON {SCHEMA}.colgrant FROM {ROLE}")
        with self.assertRaisesRegex(McpToolError, "modify data"):
            self.query("SELECT 1", connection="ro")
        self.admin.execute(f"GRANT {ROLE} TO {READER}")
        self.addCleanup(self.admin.execute, f"REVOKE {ROLE} FROM {READER}")
        self.assertFalse(self.admin.execute("SELECT pg_has_role(%s, %s, 'USAGE')", (READER, ROLE)).fetchone()[0])
        with self.assertRaisesRegex(McpToolError, "modify data"):
            self.query("SELECT 1")

    def test_public_and_explicit_writes_include_partitions_and_views(self) -> None:
        for privilege, table, grantee in (("INSERT", "events_2", "PUBLIC"), ("UPDATE", "big_orders", READER),
                                          ("DELETE", "events", READER), ("TRUNCATE", "orders", READER)):
            with self.subTest(privilege=privilege):
                self.admin.execute(f"GRANT {privilege} ON {SCHEMA}.{table} TO {grantee}")
                try:
                    with self.assertRaisesRegex(McpToolError, "modify data"):
                        self.query("SELECT 1")
                finally:
                    self.admin.execute(f"REVOKE {privilege} ON {SCHEMA}.{table} FROM {grantee}")

    def test_table_owner_even_after_revoking_writes(self) -> None:
        self.admin.execute(f"CREATE TABLE {SCHEMA}.owned (i int)")
        self.addCleanup(self.admin.execute, f"DROP TABLE {SCHEMA}.owned")
        self.admin.execute(f"ALTER TABLE {SCHEMA}.owned OWNER TO {READER}")
        self.admin.execute(f"REVOKE ALL ON {SCHEMA}.owned FROM {READER}")
        with self.assertRaisesRegex(McpToolError, "modify data"):
            self.query("SELECT 1")

    def test_shadowed_catalog_and_function_do_not_hide_writes_or_change_the_user_path(self) -> None:
        self.admin.execute(f"CREATE VIEW {SCHEMA}.pg_class AS SELECT * FROM pg_catalog.pg_class WHERE false")
        self.addCleanup(self.admin.execute, f"DROP VIEW {SCHEMA}.pg_class")
        self.admin.execute(f"CREATE FUNCTION {SCHEMA}.has_table_privilege(oid, oid, text) RETURNS bool "
                           "LANGUAGE sql AS 'SELECT false'")
        self.addCleanup(self.admin.execute, f"DROP FUNCTION {SCHEMA}.has_table_privilege(oid, oid, text)")
        self.admin.execute(f"ALTER ROLE {READER} SET search_path = {SCHEMA}, pg_catalog")
        self.addCleanup(self.admin.execute, f"ALTER ROLE {READER} RESET search_path")
        self.assertEqual(self.query("SELECT current_setting('search_path'), count(*) FROM orders")["rows"],
                         [[f"{SCHEMA}, pg_catalog", 3]])
        self.admin.execute(f"GRANT DELETE ON {SCHEMA}.orders TO {READER}")
        self.addCleanup(self.admin.execute, f"REVOKE DELETE ON {SCHEMA}.orders FROM {READER}")
        with self.assertRaisesRegex(McpToolError, "modify data"):
            self.query("SELECT 1")

    def test_dblink_in_a_custom_schema(self) -> None:
        available = self.admin.execute("SELECT installed_version FROM pg_available_extensions WHERE name = 'dblink'").fetchone()
        if not available or available[0] is not None:
            self.skipTest("Requires dblink available for a fresh installation")
        self.admin.execute(f"CREATE EXTENSION dblink WITH SCHEMA {SCHEMA}")
        self.addCleanup(self.admin.execute, "DROP EXTENSION dblink")
        self.admin.execute(f"REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA {SCHEMA} FROM PUBLIC")
        self.assertEqual(self.query("SELECT 1")["rows"], [[1]])
        self.admin.execute(f"GRANT EXECUTE ON FUNCTION {SCHEMA}.dblink_connect(text) TO PUBLIC")
        with self.assertRaisesRegex(McpToolError, "dblink"):
            self.query("SELECT 1")

    # -- limits --------------------------------------------------------------------------------------------------------

    def test_rows_are_limited_and_the_cut_is_reported(self) -> None:
        default = self.query(f"SELECT n FROM {SCHEMA}.numbers ORDER BY n")
        self.assertEqual((default["row_count"], default["truncated"], default["truncated_reason"]), (200, True, "rows"))
        self.assertEqual(default["rows"][-1], [200])
        capped = self.query(f"SELECT n FROM {SCHEMA}.numbers ORDER BY n", 5000)
        self.assertEqual((capped["row_count"], capped["truncated_reason"]), (1000, "rows"))
        exact = self.query(f"SELECT n FROM {SCHEMA}.numbers WHERE n <= 3 ORDER BY n", 3)
        self.assertEqual((exact["row_count"], exact["truncated"]), (3, False))
        self.assertNotIn("truncated_reason", exact)

    def test_a_huge_result_is_not_drained(self) -> None:
        started = time.monotonic()
        # 5e11 rows, streamed: reading them all would run into the time limit.
        result = self.query(f"SELECT n, generate_series(1, 100000000) AS g FROM {SCHEMA}.numbers", 10)
        self.assertEqual((result["row_count"], result["truncated_reason"]), (10, "rows"))
        self.assertLess(time.monotonic() - started, 20)  # draining 5e11 rows would run into the 30 s limit

    def test_the_byte_budget_and_long_text_are_enforced(self) -> None:
        wide = self.query(f"SELECT * FROM {SCHEMA}.wide ORDER BY id", 1000)
        self.assertEqual((wide["truncated"], wide["truncated_reason"]), (True, "bytes"))
        self.assertGreater(wide["row_count"], 0)
        self.assertLess(wide["row_count"], 60)
        self.assertLessEqual(len(json.dumps(wide["rows"], ensure_ascii=False).encode()), BYTE_BUDGET)
        document = self.query(f"SELECT body FROM {SCHEMA}.documents")
        cell = document["rows"][0][0]
        self.assertTrue(cell.startswith("long text long text"))
        self.assertIn("10000 characters in total", cell)
        self.assertLess(len(cell), CELL_CHARS + 100)
        self.assertEqual((document["cells_truncated"], document["truncated"]), (1, False))

    def test_large_cells_are_read_in_small_batches_and_cut(self) -> None:
        # 120 rows of 1 MB: the old fixed batch would have materialized all of them before cutting any cell.
        result = self.query(f"SELECT id, body FROM {SCHEMA}.blobs ORDER BY id", 1000)
        self.assertEqual((result["truncated_reason"], result["cells_truncated"]), ("bytes", result["row_count"]))
        self.assertLess(result["row_count"], 120)
        self.assertTrue(result["rows"][0][1].endswith("[truncated, 1000000 characters in total]"))
        self.assert_no_sessions()

    def test_values_are_typed(self) -> None:
        result = self.query(f"SELECT order_id, total, placed IS NOT NULL AS has_time, meta, '{{1,2}}'::int[] AS arr, "
                            f"'\\x0102'::bytea AS raw, NULL::text AS nothing FROM {SCHEMA}.orders ORDER BY line, order_id LIMIT 1")
        self.assertEqual([c["type"] for c in result["columns"]], ["int4", "numeric(10,2)", "bool", "jsonb", "int4[]", "bytea", "text"])
        self.assertEqual(result["rows"], [[10, "50.25", True, '{"tags": ["a", "b"]}', "[1, 2]", {"binary": True, "size": 2}, None]])

    def test_percent_signs_and_trailing_semicolons_work(self) -> None:
        self.assertEqual(self.query(f"SELECT name FROM {SCHEMA}.customers WHERE name LIKE 'A%' ;")["rows"], [["Ada"]])
        self.assertEqual(self.query("VALUES (1), (2)")["row_count"], 2)

    def test_the_server_timeout_cancels_a_slow_query_and_the_next_call_works(self) -> None:
        self.service.limits = QueryLimits(statement_timeout_seconds=1, watchdog_seconds=30)
        started = time.monotonic()
        with self.assertRaises(McpToolError) as caught:
            self.query("SELECT pg_sleep(30)")
        self.assertLess(time.monotonic() - started, 25)  # far below the 30 s sleep: the query was cancelled
        self.assertIn("time limit", str(caught.exception))
        self.assertEqual(self.query("SELECT 1")["rows"], [[1]])
        self.assert_no_sessions()

    def test_the_client_watchdog_cancels_when_the_server_timeout_does_not_fire(self) -> None:
        self.service.limits = QueryLimits(statement_timeout_seconds=60, watchdog_seconds=1)
        started = time.monotonic()
        with self.assertRaises(McpToolError) as caught:
            self.query("SELECT pg_sleep(30)")
        self.assertLess(time.monotonic() - started, 25)  # far below the 30 s sleep: the query was cancelled
        self.assertIn("time limit of 1 s", str(caught.exception))
        self.assertEqual(self.query("SELECT 2")["rows"], [[2]])
        self.assert_no_sessions()

    # -- schema inspection ---------------------------------------------------------------------------------------------

    def test_listing_all_schemas_hides_system_schemas_and_lists_tables_and_views(self) -> None:
        result = self.service.inspect_schema("main")
        names = [schema["name"] for schema in result["schemas"]]
        self.assertIn(SCHEMA, names)
        for system in ("pg_catalog", "information_schema", "pg_toast"):
            self.assertNotIn(system, names)
        tables = {t["name"]: t["kind"] for s in result["schemas"] if s["name"] == SCHEMA for t in s["tables"]}
        self.assertEqual(tables["orders"], "table")
        self.assertEqual(tables["big_orders"], "view")
        self.assertIn("Mixed Case", tables)
        self.assertFalse(result["truncated"])

    def test_partitions_are_counted_on_their_parent_and_not_listed(self) -> None:
        for result in (self.service.inspect_schema("main"), self.service.inspect_schema("main", SCHEMA)):
            tables = {t["name"]: t for s in result["schemas"] if s["name"] == SCHEMA for t in s["tables"]}
            self.assertEqual(tables["events"], {"name": "events", "kind": "table", "partitions": 3})
            self.assertNotIn("partitions", tables["orders"])
            self.assertFalse([name for name in tables if name.startswith("events_")])
        # a partition is still reachable by its own name, and the parent can be queried
        partition = self.service.inspect_schema("main", SCHEMA, "events_2")
        self.assertEqual((partition["kind"], [c["name"] for c in partition["columns"]]), ("table", ["id", "day"]))
        self.assertEqual(self.service.inspect_schema("main", SCHEMA, "events")["kind"], "table")
        self.assertEqual(self.query(f"SELECT count(*) FROM {SCHEMA}.events")["rows"], [[3]])

    def test_a_system_schema_is_listed_only_when_asked_for(self) -> None:
        result = self.service.inspect_schema("main", "information_schema")
        self.assertEqual([s["name"] for s in result["schemas"]], ["information_schema"])
        self.assertIn("tables", [t["name"] for t in result["schemas"][0]["tables"]])

    def test_columns_and_the_primary_key_in_key_order(self) -> None:
        result = self.service.inspect_schema("main", SCHEMA, "orders")
        self.assertEqual(result["primary_key"], ["line", "order_id"])
        self.assertEqual(result["kind"], "table")
        by_name = {column["name"]: column for column in result["columns"]}
        self.assertEqual(by_name["total"], {"name": "total", "type": "numeric(10,2)", "nullable": False, "default": "0"})
        self.assertEqual(by_name["placed"]["default"], "now()")
        self.assertTrue(by_name["meta"]["nullable"])
        self.assertIsNone(by_name["meta"]["default"])
        view = self.service.inspect_schema("main", SCHEMA, "big_orders")
        self.assertEqual((view["kind"], view["primary_key"]), ("view", []))
        self.assertEqual(self.service.inspect_schema("main", SCHEMA, "Mixed Case")["columns"][0]["name"], 'Odd "Name"')

    def test_names_are_bound_parameters_not_sql(self) -> None:
        for schema, table in ((SCHEMA, "orders' OR '1'='1"), (SCHEMA + "'; DROP TABLE " + SCHEMA + ".customers; --", "orders"),
                              (SCHEMA, "orders\" --"), ("%", "%"), (SCHEMA, "ORDERS")):
            with self.subTest(schema=schema[:20], table=table), self.assertRaises(McpToolError) as caught:
                self.service.inspect_schema("main", schema, table)
            self.assertIn("not found", str(caught.exception))
        self.assertEqual(self.count("customers"), 2)

    # -- failures reveal nothing about the endpoint --------------------------------------------------------------------

    def test_wrong_password_and_sql_errors_leak_no_endpoint_or_login(self) -> None:
        with self.assertRaises(McpToolError) as caught:
            self.query("SELECT 1", connection="wrong-password")
        message = str(caught.exception)
        for leaked in (SETTINGS["host"], SETTINGS["port"], SETTINGS["user"], SETTINGS["database"], SETTINGS["password"], "not-the-password"):
            self.assertNotIn(leaked, message)
        with self.assertRaises(McpToolError) as caught:
            self.query(f"SELECT * FROM {SCHEMA}.no_such_table")
        self.assertIn("no_such_table", str(caught.exception))
        for leaked in (SETTINGS["user"], SETTINGS["password"]):
            self.assertNotIn(leaked, str(caught.exception))


if __name__ == "__main__":
    unittest.main()
