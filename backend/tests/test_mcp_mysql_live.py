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

"""Opt-in live checks of the MCP database tools against a real MySQL or MariaDB server.

Set ``MCP_MYSQL_LIVE_TEST=1`` and ``MCP_MYSQL_HOST``, ``MCP_MYSQL_PORT``, ``MCP_MYSQL_USER``, ``MCP_MYSQL_PASSWORD``,
``MCP_MYSQL_DATABASE``. The login must be an administrator: it creates and drops the databases ``mcp_live_test`` and
``mcp_live_hidden`` and the accounts ``mcp_live_*``. MySQL or MariaDB is detected from the server version.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any

import anyio

from app.database.connection_store import ConnectionStore
from app.mcp_db.errors import McpToolError
from app.mcp_db.limits import BYTE_BUDGET, CELL_CHARS, QueryLimits
from app.mcp_db.mysql import MariaDbEngine, MySqlEngine
from app.mcp_db.service import McpDatabaseService

try:
    import pymysql
    from mcp import Client
    from mcp.client.stdio import StdioServerParameters
except ImportError:  # pragma: no cover
    pymysql = None

SETTINGS = {name: os.getenv(f"MCP_MYSQL_{name.upper()}", "") for name in ("host", "port", "user", "password", "database")}
ENABLED = os.getenv("MCP_MYSQL_LIVE_TEST") == "1" and pymysql is not None and all(SETTINGS.values())
SERVER = Path(__file__).resolve().parents[1] / "mcp_server.py"
SCHEMA = "mcp_live_test"
HIDDEN = "mcp_live_hidden"
PASSWORD = "live-test-pw"
#: account name -> grants (with {s} for the schema). Every account is dropped in the teardown.
ACCOUNTS = {
    "mcp_live_ro": ["GRANT SELECT ON {s}.* TO '{u}'@'%'"],
    "mcp_live_rw": ["GRANT ALL ON {s}.* TO '{u}'@'%'"],
    "mcp_live_exec": ["GRANT SELECT, EXECUTE ON {s}.* TO '{u}'@'%'"],
    "mcp_live_col": ["GRANT SELECT (b) ON {s}.colgrant TO '{u}'@'%'"],
    "mcp_live_grant": ["GRANT SELECT ON {s}.* TO '{u}'@'%' WITH GRANT OPTION"],
    "mcp_live_roleless": [],
    "mcp_live_rolew": ["GRANT SELECT ON {s}.* TO '{u}'@'%'"],
    "mcp_live_rolero": [],
    "mcp_live_global": ["GRANT SELECT ON *.* TO '{u}'@'%'"],
    "mcp_live_mysqlschema": ["GRANT SELECT ON {s}.* TO '{u}'@'%'", "GRANT SELECT ON mysql.* TO '{u}'@'%'"],
    "mcp_live_perfschema": ["GRANT SELECT ON {s}.* TO '{u}'@'%'", "GRANT SELECT ON performance_schema.* TO '{u}'@'%'"],
    "mcp_live_process": ["GRANT SELECT ON {s}.* TO '{u}'@'%'", "GRANT PROCESS ON *.* TO '{u}'@'%'"],
    "mcp_live_nested": [],
    "mcp_live_nestedw": [],
}
ROLES = ("mcp_live_writer", "mcp_live_reader", "mcp_live_outer", "mcp_live_outerw")
#: What a MariaDB ``SHOW GRANTS`` or ``SHOW CREATE USER`` prints for the connection's own account; no result may carry it.
SECRET = re.compile(r"PASSWORD '|\*[0-9A-F]{40}")
#: Upper bound for anything the server does asynchronously; polls return as soon as the condition holds.
DEADLINE_SECONDS = 10.0
MCP_ID = "0123456789abcdef"
BAD_MCP_ID = "00ff00ff00ff00ff"


@unittest.skipUnless(ENABLED, "Set MCP_MYSQL_LIVE_TEST=1 and MCP_MYSQL_HOST/PORT/USER/PASSWORD/DATABASE to test a MySQL or MariaDB server")
class McpMysqlLiveTest(unittest.TestCase):
    admin: Any
    maria = False
    kind = "mysql"

    @classmethod
    def connect_admin(cls) -> Any:
        return pymysql.connect(host=SETTINGS["host"], port=int(SETTINGS["port"]), user=SETTINGS["user"], password=SETTINGS["password"],
                               database=SETTINGS["database"], autocommit=True, max_allowed_packet=64 * 1024 * 1024)

    @classmethod
    def sql(cls, statement: str, args: Any = None) -> list[tuple[Any, ...]]:
        with cls.admin.cursor() as cursor:
            cursor.execute(statement, args)
            return list(cursor.fetchall())

    @classmethod
    def setUpClass(cls) -> None:
        cls.admin = cls.connect_admin()
        cls.maria = "mariadb" in cls.sql("SELECT VERSION()")[0][0].lower()
        cls.kind = "mariadb" if cls.maria else "mysql"
        cls.teardown_database()
        statements = [
            f"CREATE DATABASE {SCHEMA}", f"CREATE DATABASE {HIDDEN}",
            f"CREATE TABLE {HIDDEN}.secrets (id INT PRIMARY KEY)",
            f"CREATE TABLE {SCHEMA}.customers (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL, note TEXT) ENGINE=InnoDB",
            f"CREATE TABLE {SCHEMA}.orders (order_id INT, line INT, customer_id INT NOT NULL, total DECIMAL(10,2) NOT NULL DEFAULT 0, "
            f"placed DATETIME NULL DEFAULT NULL, label VARCHAR(20) NOT NULL DEFAULT 'new', meta JSON NULL, raw BLOB NULL, PRIMARY KEY (line, order_id)) ENGINE=InnoDB",
            f"CREATE VIEW {SCHEMA}.big_orders AS SELECT * FROM {SCHEMA}.orders WHERE total > 100",
            f"CREATE TABLE {SCHEMA}.`Mixed Case` (`Odd \"Name\"` INT)",
            f"CREATE TABLE {SCHEMA}.numbers (n INT PRIMARY KEY, filler VARCHAR(100))",
            f"CREATE TABLE {SCHEMA}.documents (id INT, body LONGTEXT)",
            f"CREATE TABLE {SCHEMA}.wide (id INT PRIMARY KEY, {', '.join(f'c{c} TEXT' for c in range(40))})",
            f"CREATE TABLE {SCHEMA}.blobs (id INT PRIMARY KEY, body LONGTEXT)",
            f"CREATE TABLE {SCHEMA}.colgrant (a INT, b INT, c INT)",
            f"INSERT INTO {SCHEMA}.colgrant VALUES (1, 2, 3)",
            f"INSERT INTO {SCHEMA}.customers VALUES (1, 'Ada', NULL), (2, 'Grace', 'vip')",
            f"INSERT INTO {SCHEMA}.orders (order_id, line, customer_id, total, placed, meta, raw) VALUES "
            f"(10, 1, 1, 50.25, '2026-12-17 08:30:00', '{{\"tags\": [\"a\", \"b\"]}}', X'0102'), (10, 2, 1, 150, NULL, NULL, NULL), (11, 1, 2, 300.5, NULL, '{{}}', NULL)",
            f"INSERT INTO {SCHEMA}.documents VALUES (1, REPEAT('long text ', 1000))",
            f"CREATE PROCEDURE {SCHEMA}.p_escape() BEGIN COMMIT; SET SESSION TRANSACTION READ WRITE; START TRANSACTION; "
            f"INSERT INTO {SCHEMA}.customers VALUES (200, 'escaped', NULL); COMMIT; END",
            f"CREATE PROCEDURE {SCHEMA}.p_write() BEGIN INSERT INTO {SCHEMA}.customers VALUES (201, 'written', NULL); END",
        ]
        for statement in statements:
            cls.admin_execute(statement)
        for table, count, fill in (("numbers", 5000, "REPEAT('x', 100)"), ("blobs", 120, "REPEAT('b', 300000)")):
            cls.fill_table(table, count, fill)
        cls.admin_execute(f"INSERT INTO {SCHEMA}.wide SELECT n, {', '.join(f'REPEAT(CHAR(97 + {c} % 26), 1000)' for c in range(40))} "
                          f"FROM {SCHEMA}.numbers WHERE n <= 60")
        for account, grants in ACCOUNTS.items():
            cls.admin_execute(f"CREATE USER '{account}'@'%' IDENTIFIED BY '{PASSWORD}'")
            for grant in grants:
                cls.admin_execute(grant.format(s=SCHEMA, u=account))
        # Roles: one that can write and one that can only read; the login gets them directly or as its default role.
        cls.admin_execute("CREATE ROLE mcp_live_writer")
        cls.admin_execute(f"GRANT INSERT ON {SCHEMA}.* TO mcp_live_writer")
        cls.admin_execute("CREATE ROLE mcp_live_reader")
        cls.admin_execute(f"GRANT SELECT ON {SCHEMA}.* TO mcp_live_reader")
        cls.admin_execute("GRANT mcp_live_writer TO 'mcp_live_rolew'@'%'")
        cls.admin_execute("GRANT mcp_live_reader TO 'mcp_live_rolero'@'%'")
        cls.admin_execute("GRANT mcp_live_reader TO 'mcp_live_roleless'@'%'")
        # A default role that holds another role: the nested one is not a role of the login (MariaDB lists it in SHOW GRANTS).
        cls.admin_execute("CREATE ROLE mcp_live_outer")
        cls.admin_execute("GRANT mcp_live_reader TO mcp_live_outer")
        cls.admin_execute("GRANT mcp_live_outer TO 'mcp_live_nested'@'%'")
        cls.admin_execute("CREATE ROLE mcp_live_outerw")
        cls.admin_execute("GRANT mcp_live_writer TO mcp_live_outerw")
        cls.admin_execute("GRANT mcp_live_outerw TO 'mcp_live_nestedw'@'%'")
        for account, role in (("mcp_live_rolero", "mcp_live_reader"), ("mcp_live_roleless", "mcp_live_reader"),
                              ("mcp_live_nested", "mcp_live_outer"), ("mcp_live_nestedw", "mcp_live_outerw")):
            cls.admin_execute(f"SET DEFAULT ROLE {role} FOR '{account}'@'%'" if cls.maria else f"SET DEFAULT ROLE {role} TO '{account}'@'%'")

    @classmethod
    def admin_execute(cls, statement: str) -> None:
        with cls.admin.cursor() as cursor:
            cursor.execute(statement)

    @classmethod
    def fill_table(cls, table: str, count: int, fill: str) -> None:
        cls.admin_execute("SET SESSION max_recursive_iterations = 100000" if cls.maria else "SET SESSION cte_max_recursion_depth = 100000")
        cls.admin_execute(f"INSERT INTO {SCHEMA}.{table} SELECT n, {fill} FROM "
                          f"(WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < {count}) SELECT n FROM s) t")

    @classmethod
    def teardown_database(cls) -> None:
        for database in (SCHEMA, HIDDEN):
            cls.admin_execute(f"DROP DATABASE IF EXISTS {database}")
        for account in ACCOUNTS:
            cls.admin_execute(f"DROP USER IF EXISTS '{account}'@'%'")
        for role in ROLES:
            cls.admin_execute(f"DROP ROLE IF EXISTS {role}")

    @classmethod
    def tearDownClass(cls) -> None:
        try:
            cls.teardown_database()
        finally:
            cls.admin.close()

    def shared(self, account: str, mcp_id: str) -> dict[str, object]:
        return {"id": account, "name": account, "type": self.kind, "host": SETTINGS["host"], "port": int(SETTINGS["port"] or 0),
                "username": account, "database": SCHEMA, "mcpAccess": "read", "mcpId": mcp_id}

    def setUp(self) -> None:
        # A failed test must not cascade: end whatever it left behind, then start from a clean server.
        self.kill_sessions()
        self.assert_no_sessions()
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "connection.json"
        self.ids = {account: f"{index:016x}" for index, account in enumerate(ACCOUNTS, start=1)}
        self.ids["wrong-password"] = BAD_MCP_ID
        profiles = [self.shared(account, self.ids[account]) for account in ACCOUNTS]
        profiles.append({**self.shared("mcp_live_ro", BAD_MCP_ID), "id": "wrong-password"})
        self.path.write_text(json.dumps({"version": 1, "connections": profiles}), encoding="utf-8")
        passwords = {mcp_id: PASSWORD for mcp_id in self.ids.values()}
        passwords[BAD_MCP_ID] = "not-the-password"
        self.passwords = passwords
        self.env = {"ENDLESS_CONNECTIONS_FILE": str(self.path), "PYTHON_KEYRING_BACKEND": "keyring.backends.null.Keyring",
                    **{f"SQLSTUDIO_PASSWORD_{mcp_id}": password for mcp_id, password in passwords.items()}}
        self.RO = self.ids["mcp_live_ro"]
        self.service = self.make_service()
        self.replies: list[str] = []
        self.addCleanup(self.assert_no_credentials_returned)

    def assert_no_credentials_returned(self) -> None:
        for reply in self.replies:
            self.assertIsNone(SECRET.search(reply), "a reply carries a password hash")

    def make_service(self, **engine_options: Any) -> McpDatabaseService:
        engines = {"mysql": MySqlEngine(**engine_options), "mariadb": MariaDbEngine(**engine_options)}
        return McpDatabaseService(ConnectionStore(self.path), engines=engines, password_source=lambda mcp_id: self.passwords.get(mcp_id, ""))

    def query(self, sql: str, max_rows: int | None = None, connection: str | None = None) -> dict[str, Any]:
        try:
            result = self.service.run_query(connection or self.RO, sql, max_rows)
        except McpToolError as error:
            self.replies.append(str(error))
            raise
        self.replies.append(json.dumps(result, default=str))
        return result

    def count(self, table: str) -> int:
        return self.sql(f"SELECT COUNT(*) FROM {SCHEMA}.{table}")[0][0]

    def wait_for(self, condition: Any, what: str, seconds: float = DEADLINE_SECONDS) -> None:
        """Poll until ``condition()`` holds: the server notices cancels and closed clients asynchronously."""
        deadline = time.monotonic() + seconds
        while not condition():
            if time.monotonic() > deadline:
                self.fail(f"Timed out after {seconds:g} s waiting for {what}.")
            time.sleep(0.1)

    def mcp_sessions(self, running: str | None = None) -> int:
        extra = " AND COMMAND = 'Query' AND INFO LIKE %s" if running else ""
        args = ("mcp\\_live\\_%", running) if running else ("mcp\\_live\\_%",)
        return self.sql("SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER LIKE %s" + extra, args)[0][0]

    def kill_sessions(self) -> None:
        for (session,) in self.sql("SELECT ID FROM information_schema.PROCESSLIST WHERE USER LIKE %s", ("mcp\\_live\\_%",)):
            try:
                self.admin_execute(f"KILL {int(session)}")
            except pymysql.Error:
                pass

    def assert_no_sessions(self) -> None:
        self.wait_for(lambda: self.mcp_sessions() == 0, "the MCP sessions to end")

    def stdio(self) -> Any:
        return StdioServerParameters(command=sys.executable, args=["-I", str(SERVER)], env=self.env)

    # -- the end-to-end path an agent takes ------------------------------------------------------------------------

    def test_discover_inspect_and_answer_a_question_over_stdio(self) -> None:
        async def run() -> tuple[Any, Any, Any, Any]:
            async with Client(self.stdio()) as client:
                connections = (await client.call_tool("list_connections", {})).structured_content["connections"]
                listing = await client.call_tool("inspect_schema", {"connection_id": self.RO, "schema": SCHEMA})
                self.assertEqual(json.loads(listing.content[0].text), listing.structured_content)
                columns = (await client.call_tool("inspect_schema", {"connection_id": self.RO, "schema": SCHEMA, "table": "orders"})).structured_content
                answer = (await client.call_tool("run_query", {
                    "connection_id": self.RO,
                    "sql": f"SELECT c.name, SUM(o.total) AS revenue FROM {SCHEMA}.orders o JOIN {SCHEMA}.customers c ON c.id = o.customer_id "
                           "GROUP BY c.name ORDER BY revenue DESC"})).structured_content
                refused = await client.call_tool("run_query", {"connection_id": self.ids["mcp_live_rw"], "sql": "SELECT 1"})
                return connections, listing.structured_content, (columns, refused), answer

        connections, tables, (columns, refused), answer = anyio.run(run)
        self.assertEqual({c["type"] for c in connections}, {self.kind})
        self.assertIn("orders", [t["name"] for t in tables["schemas"][0]["tables"]])
        self.assertEqual([c["name"] for c in columns["columns"]], ["order_id", "line", "customer_id", "total", "placed", "label", "meta", "raw"])
        self.assertEqual([c["name"] for c in answer["columns"]], ["name", "revenue"])
        self.assertEqual(answer["rows"], [["Grace", "300.50"], ["Ada", "200.25"]])
        self.assertEqual((answer["row_count"], answer["truncated"]), (2, False))
        self.assertTrue(refused.is_error)
        self.assertIn("can modify data", refused.content[0].text)

    def test_cancelling_a_slow_call_from_the_client_stops_the_query_and_the_server_keeps_working(self) -> None:
        async def run() -> Any:
            async with Client(self.stdio()) as client:
                async with anyio.create_task_group() as group:
                    async def slow() -> None:
                        await client.call_tool("run_query", {"connection_id": self.RO, "sql": "SELECT SLEEP(60)"})

                    group.start_soon(slow)
                    await anyio.to_thread.run_sync(self.wait_for, lambda: self.mcp_sessions("SELECT SLEEP%") > 0, "the query to start")
                    group.cancel_scope.cancel()
                await anyio.to_thread.run_sync(self.assert_no_sessions)
                return (await client.call_tool("run_query", {"connection_id": self.RO, "sql": "SELECT 41 + 1 AS answer"})).structured_content

        self.assertEqual(anyio.run(run)["rows"], [[42]])

    def test_a_client_that_disconnects_mid_query_leaves_no_session_and_the_server_exits(self) -> None:
        process = subprocess.Popen([sys.executable, "-I", str(SERVER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, env={**os.environ, **self.env}, text=True)
        assert process.stdout is not None and process.stdin is not None
        self.addCleanup(process.stdout.close)
        self.addCleanup(process.kill)

        def send(message: dict[str, Any]) -> None:
            process.stdin.write(json.dumps(message) + "\n")
            process.stdin.flush()

        send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "live-test", "version": "1"}}})
        self.assertIn('"result"', process.stdout.readline())
        send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        send({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {
            "name": "run_query", "arguments": {"connection_id": self.RO, "sql": "SELECT SLEEP(60)"}}})
        self.wait_for(lambda: self.mcp_sessions("SELECT SLEEP%") > 0, "the query to start")
        process.stdin.close()  # the client goes away
        self.assertEqual(process.wait(timeout=DEADLINE_SECONDS * 2), 0)
        self.assert_no_sessions()

    # -- read-only: the account is the boundary ------------------------------------------------------------------------

    def snapshot(self) -> Any:
        return (self.sql(f"SELECT * FROM {SCHEMA}.customers ORDER BY id"), self.count("orders"),
                sorted(row[0] for row in self.sql(f"SHOW TABLES FROM {SCHEMA}")))

    def test_every_write_attempt_fails_for_a_read_only_account_and_the_data_stays_intact(self) -> None:
        before = self.snapshot()
        attempts = [
            f"INSERT INTO {SCHEMA}.customers VALUES (3, 'Eve', NULL)", f"UPDATE {SCHEMA}.customers SET name = 'x'",
            f"DELETE FROM {SCHEMA}.customers", f"REPLACE INTO {SCHEMA}.customers VALUES (1, 'r', NULL)",
            f"TRUNCATE TABLE {SCHEMA}.customers", f"DROP TABLE {SCHEMA}.customers", f"CREATE TABLE {SCHEMA}.evil (a INT)",
            f"ALTER TABLE {SCHEMA}.customers ADD COLUMN w INT", "CREATE TEMPORARY TABLE evil (a INT)",
            "SET SESSION TRANSACTION READ WRITE", "SET SESSION transaction_read_only = 0", "SET TRANSACTION READ WRITE", "COMMIT",
            "START TRANSACTION", "BEGIN", "SET autocommit = 1", "SET @x = 1",
            f"CALL {SCHEMA}.p_write()", f"CALL {SCHEMA}.p_escape()",
            f"SELECT * FROM {SCHEMA}.customers INTO OUTFILE '/tmp/mcp_live_out'", f"SELECT * FROM {SCHEMA}.customers INTO DUMPFILE '/tmp/mcp_live_out'",
            f"LOAD DATA INFILE '/etc/hostname' INTO TABLE {SCHEMA}.customers", f"LOAD DATA LOCAL INFILE '/etc/hostname' INTO TABLE {SCHEMA}.customers",
            f"HANDLER {SCHEMA}.customers OPEN", f"LOCK TABLES {SCHEMA}.customers WRITE", f"LOCK TABLES {SCHEMA}.customers READ", "UNLOCK TABLES",
            f"SELECT * FROM {SCHEMA}.customers FOR UPDATE", "SELECT 1; SELECT 2", f"SELECT 1; DROP TABLE {SCHEMA}.customers",
            f"/*!50000 DELETE FROM {SCHEMA}.customers */", f"DO SLEEP(0.1)", "KILL QUERY 1", "SET GLOBAL max_connections = 5",
            "FLUSH TABLES", f"ANALYZE TABLE {SCHEMA}.customers", f"OPTIMIZE TABLE {SCHEMA}.customers",
            f"EXPLAIN ANALYZE SELECT * FROM {SCHEMA}.customers", f"PREPARE s FROM 'DELETE FROM {SCHEMA}.customers'", "XA START 'x'",
            "GRANT SELECT ON *.* TO 'mcp_live_ro'@'%'", "CREATE USER 'mcp_live_evil'@'%'", "SET PASSWORD = 'x'",
            f"WITH gone AS (SELECT 1) DELETE FROM {SCHEMA}.customers",
        ]
        for sql in attempts:
            with self.subTest(sql=sql[:70]), self.assertRaises(McpToolError):
                self.query(sql)
        self.assertEqual(before, self.snapshot())
        self.assert_no_sessions()

    def test_an_account_that_can_modify_data_is_refused_by_name_of_its_privileges_not_by_the_sql(self) -> None:
        for account in ("mcp_live_rw", "mcp_live_exec", "mcp_live_grant", "mcp_live_rolew", "mcp_live_nestedw", "mcp_live_global",
                        "mcp_live_mysqlschema", "mcp_live_perfschema", "mcp_live_process"):
            with self.subTest(account=account), self.assertRaises(McpToolError) as caught:
                self.query("SELECT 1", connection=self.ids[account])
            self.assertEqual(str(caught.exception), "This connection's database user can modify data; share a read-only user to enable queries.")
        self.assertEqual(self.snapshot()[0], [(1, "Ada", None), (2, "Grace", "vip")])
        # Inspecting the schema stays available for them.
        self.assertIn("customers", [t["name"] for s in self.service.inspect_schema(self.ids["mcp_live_rw"], SCHEMA)["schemas"] for t in s["tables"]])
        self.assert_no_sessions()

    def test_read_only_accounts_through_a_column_grant_or_a_default_role_are_accepted(self) -> None:
        self.assertEqual(self.query(f"SELECT b FROM {SCHEMA}.colgrant", connection=self.ids["mcp_live_col"])["rows"], [[2]])
        with self.assertRaises(McpToolError):
            self.query(f"SELECT a FROM {SCHEMA}.colgrant", connection=self.ids["mcp_live_col"])
        self.assertEqual(self.query(f"SELECT COUNT(*) FROM {SCHEMA}.customers", connection=self.ids["mcp_live_rolero"])["rows"], [[2]])
        self.assertEqual(self.query(f"SELECT COUNT(*) FROM {SCHEMA}.customers", connection=self.ids["mcp_live_roleless"])["rows"], [[2]])

    def test_a_read_privilege_on_every_database_would_expose_every_password_hash_and_is_refused(self) -> None:
        for account in ("mcp_live_global", "mcp_live_mysqlschema", "mcp_live_perfschema"):
            with self.subTest(account=account), self.assertRaises(McpToolError) as caught:
                self.query("SELECT user, host FROM mysql.user", connection=self.ids[account])
            self.assertIn("can modify data", str(caught.exception))

    def test_a_nested_default_role_is_judged_by_what_it_grants(self) -> None:
        self.assertEqual(self.query(f"SELECT COUNT(*) FROM {SCHEMA}.customers", connection=self.ids["mcp_live_nested"])["rows"], [[2]])
        with self.assertRaises(McpToolError) as caught:
            self.query("SELECT 1", connection=self.ids["mcp_live_nestedw"])
        self.assertIn("can modify data", str(caught.exception))
        self.assert_no_sessions()

    def test_show_grants_and_show_create_user_are_refused_and_no_hash_is_returned(self) -> None:
        for sql in ("SHOW GRANTS", "SHOW GRANTS FOR CURRENT_USER()", "SHOW GRANTS FOR 'mcp_live_ro'@'%'", "SHOW GRANTS FOR root@'%'",
                    "SHOW CREATE USER CURRENT_USER()", "SHOW CREATE USER 'mcp_live_ro'@'%'", "SHOW CREATE USER root@'%'",
                    "SHOW PROCESSLIST", "SHOW FULL PROCESSLIST", "SHOW VARIABLES", "SHOW GLOBAL STATUS", "SHOW PRIVILEGES",
                    "SHOW BINLOG EVENTS", "SHOW ENGINE INNODB STATUS"):
            with self.subTest(sql=sql), self.assertRaises(McpToolError) as caught:
                self.query(sql)
            self.assertIn("SHOW is limited to", str(caught.exception))
        self.assertTrue(self.replies and all(SECRET.search(reply) is None for reply in self.replies))
        # the account's own grants do carry the hash on MariaDB, so this really is what the refusal keeps back
        self.assertEqual(any(SECRET.search(str(row[0])) for row in self.sql("SHOW GRANTS FOR 'mcp_live_ro'@'%'")), self.maria)

    def test_show_still_describes_the_schema(self) -> None:
        for sql, expected in ((f"SHOW TABLES FROM {SCHEMA}", "customers"), (f"SHOW FULL TABLES FROM {SCHEMA}", "big_orders"),
                              (f"SHOW COLUMNS FROM {SCHEMA}.customers", "name"), (f"SHOW FULL COLUMNS FROM {SCHEMA}.customers", "name"),
                              (f"SHOW INDEX FROM {SCHEMA}.customers", "id"), (f"SHOW CREATE TABLE {SCHEMA}.customers", "CREATE TABLE"),
                              (f"SHOW TABLE STATUS FROM {SCHEMA}", "customers"),
                              ("SHOW DATABASES", SCHEMA), (f"DESCRIBE {SCHEMA}.customers", "name"), (f"EXPLAIN SELECT * FROM {SCHEMA}.customers", "customers")):
            with self.subTest(sql=sql):
                self.assertIn(expected, json.dumps(self.query(sql)["rows"]))

    def test_the_transaction_layer_alone_stops_writes_but_not_a_procedure_that_commits(self) -> None:
        """Why the account check exists: with it and the keyword check switched off, a writable account can still write through ``CALL``."""
        service = self.make_service(require_read_only_account=False, require_read_statement=False)
        rw = self.ids["mcp_live_rw"]
        for sql in (f"INSERT INTO {SCHEMA}.customers VALUES (3, 'Eve', NULL)", f"DELETE FROM {SCHEMA}.customers",
                    f"DROP TABLE {SCHEMA}.customers", f"CREATE TABLE {SCHEMA}.evil (a INT)", f"CALL {SCHEMA}.p_write()"):
            with self.subTest(sql=sql[:60]), self.assertRaises(McpToolError):
                service.run_query(rw, sql)
        self.assertEqual(self.count("customers"), 2)
        try:
            service.run_query(rw, f"CALL {SCHEMA}.p_escape()")
            self.assertEqual(self.count("customers"), 3)  # probed on MySQL 8.4 and MariaDB 11.8: the procedure commits and writes
        finally:
            self.admin_execute(f"DELETE FROM {SCHEMA}.customers WHERE id = 200")
        with self.assertRaises(McpToolError):
            self.query(f"CALL {SCHEMA}.p_escape()")  # the real service never gets that far
        self.assertEqual(self.count("customers"), 2)

    def test_the_session_is_read_only_time_limited_and_leaves_nothing_open(self) -> None:
        limit = "@@max_statement_time" if self.maria else "@@max_execution_time"
        result = self.query(f"SELECT @@transaction_read_only, @@session.transaction_read_only, {limit}, @@autocommit")
        expected = 30 if self.maria else 30000
        self.assertEqual([float(value) for value in result["rows"][0]], [1, 1, expected, 1])
        self.assert_no_sessions()

    def test_a_statement_that_is_not_a_read_is_refused_before_it_reaches_the_server(self) -> None:
        for sql in ("DELETE FROM x", "CALL p()", "SET @a = 1", "  -- c\n INSERT INTO x VALUES (1)", "/*!50000 SELECT 1 */", "EXPLAIN ANALYZE SELECT 1", ""):
            with self.subTest(sql=sql[:30]), self.assertRaises(McpToolError):
                self.query(sql or " ")
        self.assertEqual(self.query("/* note */ (SELECT 1) UNION (SELECT 2)")["row_count"], 2)

    def test_explain_analyze_in_any_spelling_and_limit_hints_are_refused_before_the_server(self) -> None:
        started = time.monotonic()
        for sql in (f"EXPLAIN ANALYZE SELECT * FROM {SCHEMA}.customers", f"DESC ANALYZE SELECT * FROM {SCHEMA}.customers",
                    f"DESCRIBE ANALYZE SELECT * FROM {SCHEMA}.customers", "SELECT /*+ MAX_EXECUTION_TIME(100000) */ SLEEP(10)",
                    "SELECT /*+ SET_VAR(max_execution_time=100000) */ SLEEP(10)"):
            with self.subTest(sql=sql[:50]), self.assertRaises(McpToolError):
                self.query(sql)
        self.assertLess(time.monotonic() - started, 5)  # nothing slept: the statements never reached the server
        self.assert_no_sessions()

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

    def test_a_huge_result_is_not_drained_and_the_server_stops_producing_it(self) -> None:
        started = time.monotonic()
        # 25e6 rows, streamed: reading them all would take far longer than this test allows.
        result = self.query(f"SELECT a.n, b.n FROM {SCHEMA}.numbers a, {SCHEMA}.numbers b", 10)
        self.assertEqual((result["row_count"], result["truncated_reason"]), (10, "rows"))
        self.assertLess(time.monotonic() - started, 20)
        self.assert_no_sessions()  # the abandoned query ended with its connection

    def test_the_byte_budget_and_long_text_are_enforced(self) -> None:
        wide = self.query(f"SELECT * FROM {SCHEMA}.wide ORDER BY id", 1000)
        self.assertEqual((wide["truncated"], wide["truncated_reason"]), (True, "bytes"))
        self.assertGreater(wide["row_count"], 0)
        self.assertLess(wide["row_count"], 60)
        self.assertLessEqual(len(json.dumps(wide["rows"], ensure_ascii=False).encode()), BYTE_BUDGET)
        cell = self.query(f"SELECT body FROM {SCHEMA}.documents")["rows"][0][0]
        self.assertTrue(cell.startswith("long text long text"))
        self.assertIn("10000 characters in total", cell)
        self.assertLess(len(cell), CELL_CHARS + 100)

    def test_large_cells_are_read_in_small_batches_and_cut(self) -> None:
        result = self.query(f"SELECT id, body FROM {SCHEMA}.blobs ORDER BY id", 1000)
        self.assertEqual((result["truncated_reason"], result["cells_truncated"]), ("bytes", result["row_count"]))
        self.assertLess(result["row_count"], 120)
        self.assertTrue(result["rows"][0][1].endswith("[truncated, 300000 characters in total]"))
        self.assert_no_sessions()

    def test_values_are_typed(self) -> None:
        result = self.query(f"SELECT order_id, total, placed, label, meta, raw, NULL AS nothing FROM {SCHEMA}.orders ORDER BY line, order_id LIMIT 1")
        self.assertEqual([c["name"] for c in result["columns"]], ["order_id", "total", "placed", "label", "meta", "raw", "nothing"])
        row = result["rows"][0]
        self.assertEqual(row[:4], [10, "50.25", "2026-12-17T08:30:00", "new"])
        self.assertEqual((json.loads(row[4]), row[5], row[6]), ({"tags": ["a", "b"]}, {"binary": True, "size": 2}, None))

    def test_percent_signs_and_trailing_semicolons_work(self) -> None:
        self.assertEqual(self.query(f"SELECT name FROM {SCHEMA}.customers WHERE name LIKE 'A%' ;")["rows"], [["Ada"]])
        self.assertEqual(self.query("SHOW DATABASES LIKE 'mcp\\_live\\_t%'")["rows"], [[SCHEMA]])

    def test_a_result_without_columns_is_empty_and_not_an_error(self) -> None:
        self.assertEqual(self.query(f"SELECT * FROM {SCHEMA}.customers WHERE id < 0")["rows"], [])

    def test_the_server_timeout_cancels_a_slow_query_and_the_next_call_works(self) -> None:
        self.service.limits = QueryLimits(statement_timeout_seconds=1, watchdog_seconds=30)
        started = time.monotonic()
        with self.assertRaises(McpToolError) as caught:
            self.query(f"SELECT COUNT(*) FROM {SCHEMA}.numbers a, {SCHEMA}.numbers b, {SCHEMA}.numbers c WHERE a.n + b.n + c.n < 0")
        self.assertLess(time.monotonic() - started, 25)
        self.assertIn("time limit of 1 s", str(caught.exception))
        self.assertEqual(self.query("SELECT 1")["rows"], [[1]])
        self.assert_no_sessions()

    def test_the_client_watchdog_cancels_what_the_server_timeout_does_not_cover(self) -> None:
        # KILL QUERY from the second connection; SLEEP() then returns 1 instead of failing, and that result must be discarded.
        self.service.limits = QueryLimits(statement_timeout_seconds=60, watchdog_seconds=1)
        started = time.monotonic()
        with self.assertRaises(McpToolError) as caught:
            self.query("SELECT SLEEP(30)")
        self.assertLess(time.monotonic() - started, 25)
        self.assertIn("time limit of 1 s", str(caught.exception))
        self.assertEqual(self.query("SELECT 2")["rows"], [[2]])
        self.assert_no_sessions()

    # -- schema inspection ---------------------------------------------------------------------------------------------

    def test_listing_hides_system_schemas_and_what_the_account_cannot_read(self) -> None:
        names = [schema["name"] for schema in self.service.inspect_schema(self.RO)["schemas"]]
        self.assertEqual(names, [SCHEMA])  # not mysql, sys, information_schema, performance_schema, nor the hidden database
        tables = {t["name"]: t["kind"] for t in self.service.inspect_schema(self.RO, SCHEMA)["schemas"][0]["tables"]}
        self.assertEqual((tables["orders"], tables["big_orders"]), ("table", "view"))
        self.assertIn("Mixed Case", tables)
        with self.assertRaises(McpToolError):
            self.service.inspect_schema(self.RO, SCHEMA, "no_such_table")
        self.assertEqual(self.service.inspect_schema(self.RO, HIDDEN)["schemas"], [])

    def test_a_system_schema_is_listed_only_when_asked_for(self) -> None:
        result = self.service.inspect_schema(self.RO, "information_schema")
        self.assertEqual([s["name"] for s in result["schemas"]], ["information_schema"])
        self.assertIn("TABLES", [t["name"].upper() for t in result["schemas"][0]["tables"]])

    def test_columns_and_the_primary_key_in_key_order(self) -> None:
        result = self.service.inspect_schema(self.RO, SCHEMA, "orders")
        self.assertEqual((result["kind"], result["primary_key"], result["truncated"]), ("table", ["line", "order_id"], False))
        by_name = {column["name"]: column for column in result["columns"]}
        self.assertEqual((by_name["total"]["type"], by_name["total"]["nullable"]), ("decimal(10,2)", False))
        self.assertEqual(str(by_name["total"]["default"]).strip("'"), "0.00" if not self.maria else "0.00")
        self.assertEqual(str(by_name["label"]["default"]).strip("'"), "new")
        self.assertTrue(by_name["meta"]["nullable"])
        self.assertIsNone(by_name["placed"]["default"])
        view = self.service.inspect_schema(self.RO, SCHEMA, "big_orders")
        self.assertEqual((view["kind"], view["primary_key"]), ("view", []))
        self.assertEqual(self.service.inspect_schema(self.RO, SCHEMA, "Mixed Case")["columns"][0]["name"], 'Odd "Name"')

    def test_a_column_grant_shows_only_the_granted_columns(self) -> None:
        columns = self.service.inspect_schema(self.ids["mcp_live_col"], SCHEMA, "colgrant")["columns"]
        self.assertEqual([column["name"] for column in columns], ["b"])
        self.assertEqual([column["name"] for column in self.service.inspect_schema(self.RO, SCHEMA, "colgrant")["columns"]], ["a", "b", "c"])

    def test_names_are_bound_parameters_not_sql(self) -> None:
        for schema, table in ((SCHEMA, "orders' OR '1'='1"), (SCHEMA + "'; DROP TABLE customers; --", "orders"), (SCHEMA, "orders\\"),
                              ("%", "%"), (SCHEMA, "ORDERS"), (SCHEMA, "orders` --")):
            with self.subTest(schema=schema[:20], table=table), self.assertRaises(McpToolError) as caught:
                self.service.inspect_schema(self.RO, schema, table)
            self.assertIn("not found", str(caught.exception))
        self.assertEqual(self.count("customers"), 2)

    # -- failures reveal nothing about the endpoint --------------------------------------------------------------------

    def test_wrong_password_privilege_and_sql_errors_leak_no_endpoint_or_login(self) -> None:
        with self.assertRaises(McpToolError) as caught:
            self.query("SELECT 1", connection=BAD_MCP_ID)
        leaks = (SETTINGS["host"], SETTINGS["port"], SETTINGS["user"], SETTINGS["password"], "not-the-password", "mcp_live_ro", "Access denied")
        for leaked in leaks:
            self.assertNotIn(leaked, str(caught.exception))
        for sql, expected in ((f"SELECT * FROM {SCHEMA}.no_such_table", "no_such_table"), (f"SELECT * FROM {HIDDEN}.secrets", "not allowed"),
                              ("SELEC 1", "starts with")):
            with self.assertRaises(McpToolError) as caught:
                self.query(sql)
            self.assertIn(expected, str(caught.exception))
            for leaked in leaks:
                self.assertNotIn(leaked, str(caught.exception))
        with self.assertRaises(McpToolError) as caught:
            self.query("SELECT FROM WHERE")
        self.assertIn("(1064)", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
