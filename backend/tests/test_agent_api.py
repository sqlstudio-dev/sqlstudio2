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

"""The built-in assistant's database routes, including real file locks and ASGI cancellation."""

import json
import runpy
import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import closing
from dataclasses import replace
from functools import partial
from pathlib import Path
from typing import Any
from unittest.mock import patch

import duckdb
import psycopg
from fastapi.testclient import TestClient

from app.database.connection_store import ConnectionProfile
from app.desktop_credential import HEADER, require_credential
from app.mcp_db.cancel import CancelToken
from app.mcp_db.limits import MAX_ROWS
from app.mcp_db.service import McpDatabaseService
from app.mcp_db.sqlite import SqliteEngine
from app.plugins.loader import load_plugins
from tests.agent_requests import interrupt_query

BASE = "/api/agent/connections"
QUERY = f"{BASE}/saved/query"
SCHEMA = f"{BASE}/saved/schema"
CREDENTIAL = "test-credential-" * 3
GRANT = "0123456789abcdef"


class AgentApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        database = self.root / "private.sqlite"
        self.tab = self.enterContext(closing(sqlite3.connect(database, autocommit=True)))
        self.tab.executescript("CREATE TABLE items(id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1), (2);")
        self.profile = ConnectionProfile("saved", "Private", "sqlite", "", 0, database=str(database),
                                         assistantAccess="read", assistantId=GRANT)
        # A legacy entry without a type is retained on load but cannot carry a sharing grant.
        path = self.root / "connection.json"
        path.write_text(json.dumps({"connections": [self.profile.to_json(), {"id": "legacy"}]}), encoding="utf-8")
        plugins = load_plugins(only={"sqlite_connector.py", "duckdb_connector.py", "postgresql_connector.py"})
        with (
            patch.dict("os.environ", {"ENDLESS_DATA_DIR": str(self.root)}, clear=True),
            patch("app.plugins.loader.load_plugins", return_value=plugins),
            patch("app.mcp_db.service.McpDatabaseService", partial(McpDatabaseService, max_concurrent_calls=1)),
        ):
            module = runpy.run_module("app.main")
        self.addCleanup(module["data_dir_lock"].close)
        self.store = module["store"]
        self.app = require_credential(module["app"], CREDENTIAL, mcp_token="f" * 64)
        self.password = self.enterContext(patch("app.database.mcp_secrets.read_password", return_value=""))
        self.client = self.enterContext(TestClient(self.app, base_url="http://127.0.0.1:8000", headers={HEADER: CREDENTIAL}))

    def post(self, url: str, body: dict[str, object], **options: Any) -> Any:
        """Call as the page does: with the connection's current grant, unless the test names another."""
        profile = self.store.get(url.split("/")[-2])
        return self.client.post(url, json={"assistant_id": profile.assistantId if profile else GRANT, **body}, **options)

    def test_route_credentials_are_disjoint(self) -> None:
        external = {HEADER: "f" * 64}
        for path in ("/api/health", "/api/mcp/consent", "/api/mcp/client-config", "/api/connections",
                     "/api/models", "/api/migrations", "/api/mcp/agent", "/docs", QUERY, SCHEMA, "/api/sessions"):
            with self.subTest(path=path):
                self.assertEqual(self.client.get(path, headers=external).status_code, 401)
                self.assertEqual(self.client.post(path, headers=external, json={}).status_code, 401)
        for tool in ("list_connections", "inspect_schema", "run_query"):
            path = "/api/mcp/agent/" + tool
            self.assertEqual(self.client.post(path, json={}).status_code, 401)
            self.assertEqual(self.client.post(path, headers={**external, "Origin": "https://evil.example"}).status_code, 403)
            self.assertEqual(self.client.post(path, headers={**external, "Host": "evil.example"}).status_code, 400)
        path = "/api/mcp/agent/list_connections"
        self.assertEqual(self.client.post(path, headers=external).json(), {"connections": []})
        self.assertEqual(self.client.post(path, headers=[(HEADER, CREDENTIAL), (HEADER, "f" * 64)]).status_code, 401)

    def test_grant_ids_cannot_be_exchanged(self) -> None:
        external = self.store.set_mcp_access("saved", "read").mcpId
        self.assertEqual(self.post(SCHEMA, {"assistant_id": external}).status_code, 403)
        for invalid in ("saved", GRANT):
            response = self.client.post("/api/mcp/agent/inspect_schema", headers={HEADER: "f" * 64},
                                        json={"session": "a" * 32, "client": "client", "connection_id": invalid})
            self.assertEqual(response.status_code, 403)
            self.assertIn("Unknown", response.json()["detail"])
        self.password.assert_not_called()

    def test_external_failure_and_late_revocation_do_not_expose_secrets(self) -> None:
        grant = self.store.set_mcp_access("saved", "read").mcpId
        sql = "SELECT 'private_statement'"
        token = "f" * 64
        body = {"session": "a" * 32, "connection_id": grant, "client": "private_client", "sql": sql}

        def query() -> Any:
            return self.client.post("/api/mcp/agent/run_query", headers={HEADER: token}, json=body)

        self.password.side_effect = RuntimeError("private_host private_user private_password")
        with patch("app.mcp_db.consent.Consent.request"), self.assertLogs("app.api.agent") as logs:
            reply = query()
        self.assertEqual(reply.status_code, 500)
        for secret in (token, sql, "private_", grant):
            self.assertNotIn(secret, reply.text + str(logs.output))
        self.password.reset_mock()

        acquire = McpDatabaseService._acquire_slot

        def revoke(service: McpDatabaseService, cancel: CancelToken) -> None:
            self.store.set_mcp_access("saved", "none")
            acquire(service, cancel)

        with patch("app.mcp_db.consent.Consent.request"), patch.object(McpDatabaseService, "_acquire_slot", revoke):
            self.assertEqual(query().status_code, 403)
        self.password.assert_not_called()

    def test_a_call_must_name_the_current_grant(self) -> None:
        refusal = self.post(f"{BASE}/missing/query", {"sql": "SELECT 1"}).json()
        self.store.set_assistant_access("saved", "read")  # shared again: the earlier approval no longer counts
        for url, body in ((QUERY, {"sql": "SELECT 1"}), (SCHEMA, {})):
            stale = self.post(url, {**body, "assistant_id": GRANT})
            self.assertEqual((stale.status_code, stale.json()), (403, refusal))
            self.assertEqual(self.client.post(url, json=body).status_code, 422)  # no grant at all
        self.password.assert_not_called()

    def test_postgres_requires_a_database_for_new_and_existing_grants(self) -> None:
        pg = replace(self.profile, id="pg", type="postgresql", host="localhost", port=5432, database="", assistantId="f" * 16)
        self.store.add(pg)
        expected = {"host": pg.host, "port": pg.port, "database": "", "username": pg.username, "parameters": {}}
        grant = self.client.put("/api/connections/pg/assistant", json={"access": "read", "expected": expected})
        self.assertEqual(grant.status_code, 422)
        self.assertIn("Set the database", grant.json()["detail"])
        self.assertEqual(self.client.put("/api/connections/pg/mcp", json={"access": "read", "expected": expected}).status_code, 422)
        with patch("app.mcp_db.postgres.PostgresEngine.connect") as connect:
            for operation, body in (("query", {"sql": "SELECT 1"}), ("schema", {})):
                reply = self.post(f"{BASE}/pg/{operation}", body)
                self.assertEqual((reply.status_code, reply.json()), (422, grant.json()))
            connect.assert_not_called()
        self.password.assert_not_called()

    def test_default_schema_is_validated_and_changes_nothing_on_sqlite(self) -> None:
        for url, body in ((QUERY, {"sql": "SELECT count(*) FROM items"}), (SCHEMA, {})):
            self.assertEqual(self.post(url, {**body, "default_schema": "elsewhere"}).status_code, 200)
            for invalid in ("", "x" * 257):
                reply = self.post(url, {**body, "default_schema": invalid})
                self.assertEqual((reply.status_code, reply.json()), (422, {"detail": "schema and table must be non-empty names."}))

    def test_open_sqlite_tab_allows_schema_and_read_but_no_write(self) -> None:
        self.assertEqual(self.post(SCHEMA, {}).json()["object_count"], 1)
        columns = self.post(SCHEMA, {"schema": "main", "table": "items"})
        self.assertEqual(columns.json()["primary_key"], ["id"])
        result = self.post(QUERY, {"sql": "SELECT id FROM items ORDER BY id", "max_rows": 1})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()["rows"], [[1]])
        self.assertTrue(result.json()["truncated"])
        self.assertEqual(result.json()["truncated_reason"], "rows")
        self.password.assert_called_with(GRANT)
        refused = self.post(QUERY, {"sql": "DELETE FROM items"})
        self.assertEqual(refused.status_code, 422)
        self.assertIn("read-only", refused.json()["detail"])
        self.assertEqual(self.tab.execute("SELECT count(*) FROM items").fetchone(), (2,))

    def test_row_limit_is_capped_and_invalid_arguments_are_refused(self) -> None:
        sql = "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n) SELECT i FROM n"
        result = self.post(QUERY, {"sql": sql, "max_rows": MAX_ROWS + 100}).json()
        self.assertEqual(result["row_count"], MAX_ROWS)
        self.assertTrue(result["truncated"])
        invalid = self.post(QUERY, {"sql": sql, "max_rows": 0})
        self.assertEqual(invalid.status_code, 422)
        self.assertIn("positive integer", invalid.json()["detail"])

    def test_same_refusal_for_missing_unshared_invalid_revoked_and_edited(self) -> None:
        missing = self.post(f"{BASE}/missing/query", {"sql": "select 1"})
        self.assertEqual(missing.status_code, 403)
        self.assertIn("sharing", missing.json()["detail"])

        def refused(profile_id: str) -> None:
            for tool, body in (("schema", {}), ("query", {"sql": "select 1"})):
                reply = self.post(f"{BASE}/{profile_id}/{tool}", body)
                self.assertEqual((reply.status_code, reply.json()), (403, missing.json()))

        refused("legacy")
        refused(GRANT)
        self.store.set_assistant_access("saved", "read", assistant_id="bad")
        refused("saved")
        self.store.set_assistant_access("saved", "none")
        refused("saved")
        self.store.set_assistant_access("saved", "read")
        self.store.update(replace(self.profile, database="other.sqlite"))
        refused("saved")
        self.password.assert_not_called()

    def test_a_queued_query_cannot_use_a_replacement_grant(self) -> None:
        acquire = McpDatabaseService._acquire_slot

        def regrant(service: McpDatabaseService, token: CancelToken) -> None:
            self.store.set_assistant_access("saved", "read")
            acquire(service, token)

        with patch.object(McpDatabaseService, "_acquire_slot", regrant):
            result = self.post(QUERY, {"sql": "select 1"})
        self.assertEqual(result.status_code, 403)
        self.password.assert_not_called()
        self.assertEqual(self.post(QUERY, {"sql": "select 1"}).status_code, 200)

    def test_agent_call_does_not_reload_or_drop_legacy_profile_on_save(self) -> None:
        before = self.store.list()
        with patch.object(self.store, "load", side_effect=AssertionError("unexpected reload")):
            self.assertEqual(self.post(SCHEMA, {}).status_code, 200)
            self.store.save()
        self.assertEqual(self.store.load(), before)
        self.assertIsNotNone(self.store.get("legacy"))

    def test_duckdb_open_for_writing_in_app(self) -> None:
        path = self.root / "private.duckdb"
        self.store.add(replace(self.profile, id="duck", type="duckdb", database=str(path), assistantId="f" * 16))
        url = f"{BASE}/duck/query"
        with duckdb.connect(str(path)) as tab:
            tab.execute("CREATE TABLE items AS SELECT 42 AS id")
            reply = self.post(url, {"sql": "SELECT * FROM items"})
            self.assertEqual(reply.status_code, 422)
            self.assertIn("open in the app", reply.json()["detail"])
            self.assertIn("copy", reply.json()["detail"])
            self.assertNotIn(str(path), reply.text)
        self.assertEqual(self.post(url, {"sql": "SELECT * FROM items"}).json()["rows"], [[42]])

    def test_request_guard_credential_and_validation(self) -> None:
        self.assertEqual(self.post(SCHEMA, {}, headers={HEADER: "wrong"}).status_code, 401)
        self.assertEqual(self.post(SCHEMA, {}, headers={"Origin": "https://foreign.example"}).status_code, 403)
        for url, body in ((QUERY, {"password": "SECRET"}), (QUERY, {"sql": "SECRET", "max_rows": True}),
                          (SCHEMA, {"schema": ["SECRET"]})):
            reply = self.post(url, body)
            self.assertEqual(reply.status_code, 422)
            self.assertNotIn("SECRET", reply.text)
            self.assertEqual(set(reply.json()["detail"][0]), {"loc", "msg", "type"})
        self.password.assert_not_called()

    def test_unsupported_engine_and_blank_sql_return_safe_tool_errors(self) -> None:
        self.store.add(replace(self.profile, id="other", type="clickhouse", assistantId="a" * 16))
        for url, sql, detail in ((f"{BASE}/other/query", "SELECT 1", "Not supported yet for clickhouse connections."),
                                 (QUERY, "  ", "sql must not be empty.")):
            response = self.post(url, {"sql": sql})
            self.assertEqual((response.status_code, response.json()), (422, {"detail": detail}))
        self.password.assert_not_called()

    def test_unreachable_server_does_not_expose_connection_details(self) -> None:
        self.store.add(replace(self.profile, id="pg", type="postgresql", host="SECRET", assistantId="f" * 16))
        with (
            patch("app.mcp_db.postgres.PostgresEngine.connect", side_effect=psycopg.OperationalError("SECRET")),
            self.assertLogs("app.mcp_db.service") as logs,
        ):
            response = self.post(f"{BASE}/pg/schema", {})
        self.assertEqual(response.status_code, 422)
        self.assertIn("server is reachable", response.json()["detail"])
        self.assertNotIn("SECRET", response.text + str(logs.output))

    def test_unexpected_error_is_redacted(self) -> None:
        self.password.side_effect = RuntimeError("SECRET endpoint, user, path and password")
        with self.assertLogs("app.api.agent") as logs:
            reply = self.post(QUERY, {"sql": "SELECT 'SECRET'"})
        self.assertEqual(reply.status_code, 500)
        self.assertIn("RuntimeError", logs.output[0])
        self.assertNotIn("SECRET", reply.text + str(logs.output))

    def test_disconnect_interrupts_statement_and_releases_slot(self) -> None:
        self.check_cancellation(shutdown=False)

    def test_shutdown_interrupts_statement_and_releases_slot(self) -> None:
        self.check_cancellation(shutdown=True)

    def check_cancellation(self, *, shutdown: bool) -> None:
        running = threading.Event()
        restrict = SqliteEngine.restrict

        def observe(connection: sqlite3.Connection, deadline: float) -> None:
            restrict(connection, deadline)

            def progress() -> int:
                running.set()
                return int(time.monotonic() > deadline)

            connection.set_progress_handler(progress, 1000)

        def wait_running() -> None:
            self.assertTrue(running.wait(3))

        sql = "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n) SELECT sum(i) FROM n"
        with patch.object(SqliteEngine, "restrict", staticmethod(observe)):
            cancel = self.app.state.cancel_agent_calls if shutdown else None
            body = {"sql": sql, "assistant_id": GRANT}
            status = self.client.portal.call(interrupt_query, self.app, QUERY, body, wait_running, CREDENTIAL, cancel)
            self.assertEqual(status, 499)
        # One slot only. The next request must get it well before the 30 s statement timeout.
        start = time.monotonic()
        result = self.post(QUERY, {"sql": "SELECT 1"})
        self.assertEqual(result.json()["rows"], [[1]])
        self.assertLess(time.monotonic() - start, 5)
