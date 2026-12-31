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

import asyncio
import json
import runpy
import socket
import sqlite3
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
from functools import partial
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, patch

import duckdb
import httpx2
import psycopg
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.agent import create_agent_router
from app.database.connection_store import MAX_MCP_KEYS, ConnectionProfile
from app.desktop_credential import HEADER, require_credential
from app.mcp_channel import COPY_AGAIN, PROOF_PATH, channel_proof
from app.mcp_db.cancel import CancelToken
from app.mcp_db.errors import UNKNOWN_CONNECTION
from app.mcp_db.limits import MAX_EXTERNAL_CALLS, MAX_ROWS
from app.mcp_db.service import McpDatabaseService
from app.mcp_db.sqlite import SqliteEngine
from app.plugins.loader import load_plugins
from plugins import mysql_connector
from tests.agent_requests import interrupt_query
from tests.backend_environment import backend_environment

BASE = "/api/agent/connections"
QUERY = f"{BASE}/saved/query"
SCHEMA = f"{BASE}/saved/schema"
CREDENTIAL = "test-credential-" * 3
GRANT = "0123456789abcdef"
AGENT = {HEADER: "f" * 64}
EXTERNAL_QUERY = "/api/mcp/agent/run_query"
LIST = "/api/mcp/agent/list_connections"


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
            patch.dict("os.environ", backend_environment(self.root), clear=True),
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
        for path in ("/api/health", "/api/mcp/consent", "/api/connections/saved/mcp/client-config", "/api/connections",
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
        self.assertEqual(self.client.post(path, headers=external, json={}).json(), {"detail": COPY_AGAIN})
        for pair in ((CREDENTIAL, AGENT[HEADER]), (AGENT[HEADER], CREDENTIAL)):
            self.assertEqual(self.client.post(path, headers=[(HEADER, value) for value in pair]).status_code, 401)

    def test_standalone_routes_require_the_desktop_guard(self) -> None:
        app = FastAPI()
        app.include_router(create_agent_router(McpDatabaseService(self.store, plugins=load_plugins(only=set())), self.store))
        with TestClient(app) as client:
            self.assertEqual(client.post(LIST, headers=AGENT).status_code, 401)
            self.assertEqual(client.get("/api/mcp/consent?current=sync", headers={HEADER: CREDENTIAL}).status_code, 401)
            self.assertEqual(client.post("/api/mcp/consent", json={"id": "missing", "allow": True}).status_code, 401)

    def test_only_exact_proof_challenges_are_public_and_still_check_host_and_origin(self) -> None:
        nonce = b"a" * 64
        del self.client.headers[HEADER]
        result = self.client.post(PROOF_PATH, content=nonce)
        self.assertEqual((result.status_code, result.content), (200, channel_proof(AGENT[HEADER].encode(), nonce)))
        for path in (PROOF_PATH + "/", PROOF_PATH + "?x", "/api/mcp/%70roof", LIST, "/api/connections"):
            self.assertEqual(self.client.post(path, content=nonce).status_code, 401)
        for invalid in (b"", b"x" * 64, nonce[:-1], nonce + b"a"):
            self.assertEqual(self.client.post(PROOF_PATH, content=invalid).status_code, 401)
        self.assertEqual(self.client.request("GET", PROOF_PATH, content=nonce).status_code, 401)
        self.assertEqual(self.client.post(PROOF_PATH, content=nonce, headers=AGENT).status_code, 401)
        self.assertEqual(self.client.post(PROOF_PATH, content=nonce, headers={"Host": "evil.example"}).status_code, 400)
        self.assertEqual(self.client.post(PROOF_PATH, content=nonce, headers={"Origin": "https://evil.example"}).status_code, 403)

    def test_disconnect_mid_proof_does_not_raise_or_send_a_response(self) -> None:
        scope = {"type": "http", "method": "POST", "path": PROOF_PATH, "raw_path": PROOF_PATH.encode(),
                 "server": ("127.0.0.1", 8000), "query_string": b"",
                 "headers": [(b"host", b"127.0.0.1:8000"), (b"content-length", b"64")]}
        receive = AsyncMock(side_effect=[{"type": "http.request", "body": b"a" * 32, "more_body": True},
                                         {"type": "http.disconnect"}])
        send = AsyncMock()
        self.client.portal.call(self.app, scope, receive, send)
        self.assertEqual(receive.await_count, 2)
        send.assert_not_awaited()

    def external_body(self) -> dict[str, str]:
        grant = self.store.set_mcp_access("saved", "read").mcpId
        self.enterContext(patch("app.mcp_db.consent.Consent.request"))
        self.enterContext(patch("app.database.mcp_secrets.delete_password"))
        return {"key": self.store.add_mcp_key("saved"), "session": "a" * 32, "connection_id": grant, "client": "client",
                "sql": "SELECT 42"}

    def test_external_overload_leaves_page_and_revoke_responsive_even_during_password_read(self) -> None:
        body = self.external_body()
        release = threading.Event()
        reading = threading.Event()

        def password(grant: str, profile: ConnectionProfile) -> str:
            reading.set()
            release.wait(8)
            return "old password"

        async def burst() -> None:
            async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=self.app),
                                         base_url="http://127.0.0.1:8000", headers=AGENT) as client:
                # One worker holds the sole database slot, the rest wait for it.
                calls = [asyncio.create_task(client.post(EXTERNAL_QUERY, json=body)) for _ in range(MAX_EXTERNAL_CALLS)]
                try:
                    async with asyncio.timeout(3):
                        while not reading.is_set():
                            await asyncio.sleep(0.01)
                        extra = [client.post(EXTERNAL_QUERY, json=body) for _ in range(60)]
                        *errors, page, revoke = await asyncio.gather(
                            *extra, client.post(LIST, json={"key": body["key"]}), client.get("/api/connections", headers={HEADER: CREDENTIAL}),
                            client.put("/api/connections/saved/mcp", json={"access": "none"}, headers={HEADER: CREDENTIAL}))
                        self.assertEqual((page.status_code, revoke.status_code), (200, 200))
                        for error in errors:
                            self.assertIn("Too many database calls", error.json()["detail"])
                finally:
                    release.set()
                    results = await asyncio.gather(*calls)
                self.assertTrue(all(result.status_code == 403 for result in results))

        shared = self.store.get("saved")
        self.password.side_effect = password
        with patch.object(SqliteEngine, "connect") as connect:
            self.client.portal.call(burst)
            self.password.assert_called_once_with(body["connection_id"], shared)
            connect.assert_not_called()

    def test_list_connections_during_slow_queries_with_a_small_default_executor(self) -> None:
        body = self.external_body()
        release = threading.Event()

        async def burst() -> None:
            loop = asyncio.get_running_loop()
            loop.set_default_executor(ThreadPoolExecutor(max_workers=5))  # One CPU plus four.
            running = asyncio.Event()

            def query(*args: object, **kwargs: object) -> dict[str, object]:
                loop.call_soon_threadsafe(running.set)
                release.wait(5)
                return {"rows": []}

            async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=self.app),
                                         base_url="http://127.0.0.1:8000", headers=AGENT) as client:
                calls = []
                with patch.object(McpDatabaseService, "run_query", side_effect=query):
                    try:
                        async with asyncio.timeout(3):
                            for _ in range(6):
                                running.clear()
                                calls.append(asyncio.create_task(client.post(EXTERNAL_QUERY, json=body)))
                                await running.wait()
                            result = await client.post(LIST, json={"key": body["key"]})
                            self.assertEqual(result.json()["connections"][0]["id"], body["connection_id"])
                    finally:
                        release.set()
                        await asyncio.gather(*calls)

        self.client.portal.call(burst)

    def test_disconnect_keeps_external_capacity_until_the_worker_exits(self) -> None:
        body = self.external_body()
        running = threading.Event()
        release = threading.Event()

        def block(grant: str, profile: ConnectionProfile) -> str:
            running.set()
            release.wait(5)
            return ""

        self.password.side_effect = block
        with patch("app.api.mcp.MAX_EXTERNAL_CALLS", 1):
            try:
                status = self.client.portal.call(interrupt_query, self.app, EXTERNAL_QUERY, body,
                                                 lambda: self.assertTrue(running.wait(2)), AGENT[HEADER])
                self.assertEqual(status, 499)
                for path, request in ((LIST, {"key": body["key"]}), (EXTERNAL_QUERY, body)):
                    response = self.client.post(path, headers=AGENT, json=request)
                    self.assertIn("Too many database calls", response.json()["detail"])
            finally:
                release.set()
            self.wait_for_external_capacity()

    def wait_for_external_capacity(self) -> None:
        deadline = time.monotonic() + 2
        while "Too many" in self.client.post(LIST, headers=AGENT, json={}).text:
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.01)

    def test_silent_mysql_kill_connection_releases_external_capacity(self) -> None:
        body = self.external_body()
        accepted = threading.Event()

        def query(*args: object) -> dict[str, object]:
            # Trigger the real watchdog while the SQLite stand-in is still running.
            self.store.set_mcp_access("saved", "none")
            accepted.wait(3)
            return {"rows": []}

        with (socket.create_server(("127.0.0.1", 0)) as listener,
              patch.object(mysql_connector, "KILL_TIMEOUT_SECONDS", 0.25),
              patch("app.api.mcp.MAX_EXTERNAL_CALLS", 1),
              patch.object(SqliteEngine, "run_query", side_effect=query),
              ThreadPoolExecutor(max_workers=1) as pool):
            listener.settimeout(2)
            cancel = partial(mysql_connector.MySqlConnector().cancel, object(), *listener.getsockname(), "test", "")
            with patch.object(SqliteEngine, "cancel_action", return_value=cancel):
                result = pool.submit(self.client.post, EXTERNAL_QUERY, headers=AGENT, json=body)
                peer, _ = listener.accept()
                with peer:
                    accepted.set()
                    # Never send the greeting. Closing the peer on failure also unblocks a regressed driver.
                    peer.settimeout(2)
                    self.assertEqual(peer.recv(1), b"")
                    self.assertIn(result.result(timeout=2).status_code, (403, 422))
                    self.wait_for_external_capacity()

    def test_disconnect_keeps_external_capacity_until_driver_cancel_exits(self) -> None:
        body = self.external_body()
        running = threading.Event()
        cancelled = threading.Event()
        release = threading.Event()

        def slow_cancel() -> None:
            cancelled.set()
            release.wait(5)

        def query(*args: object) -> dict[str, object]:
            running.set()
            cancelled.wait(5)
            return {"rows": []}

        with (patch("app.api.mcp.MAX_EXTERNAL_CALLS", 1),
              patch.object(SqliteEngine, "run_query", side_effect=query),
              patch.object(SqliteEngine, "cancel_action", return_value=slow_cancel)):
            try:
                status = self.client.portal.call(interrupt_query, self.app, EXTERNAL_QUERY, body,
                                                 lambda: self.assertTrue(running.wait(2)), AGENT[HEADER])
                self.assertEqual(status, 499)
                self.assertTrue(cancelled.wait(2))
                # The sole database slot is free again, but the driver cancel is still blocked.
                self.assertEqual(self.post(SCHEMA, {}).status_code, 200)
                self.assertIn("Too many database calls", self.client.post(LIST, headers=AGENT, json={}).json()["detail"])
            finally:
                release.set()
            self.wait_for_external_capacity()

    def test_grant_changes_interrupt_running_reads_without_waiting_for_driver(self) -> None:
        for action in ("revoke", "edit", "delete"):
            with self.subTest(action=action):
                body = self.external_body()
                running = threading.Event()
                cancelled = threading.Event()
                release = threading.Event()

                def query(*args: object) -> dict[str, object]:
                    running.set()
                    cancelled.wait(5)
                    return {"rows": [["private result"]]}

                def slow_cancel() -> None:
                    with self.store.mcp_lock:
                        cancelled.set()
                    release.wait(5)

                with (patch("app.api.mcp.MAX_EXTERNAL_CALLS", 1),
                      patch.object(SqliteEngine, "run_query", side_effect=query),
                      patch.object(SqliteEngine, "cancel_action", return_value=slow_cancel),
                      ThreadPoolExecutor(max_workers=2) as pool):
                    result = pool.submit(self.client.post, EXTERNAL_QUERY, headers=AGENT, json=body)
                    try:
                        self.assertTrue(running.wait(2))
                        if action == "delete":
                            change = pool.submit(self.client.delete, "/api/connections/saved")
                        elif action == "edit":
                            change = pool.submit(self.client.put, "/api/connections/saved", json={
                                "name": "Private", "type": "sqlite", "host": "localhost", "port": 0,
                                "database": self.profile.database})
                        else:
                            change = pool.submit(self.client.put, "/api/connections/saved/mcp", json={"access": "none"})
                        self.assertEqual(change.result(timeout=2).status_code, 204 if action == "delete" else 200)
                        self.assertTrue(cancelled.wait(2))
                        if action == "revoke":
                            page = pool.submit(self.post, SCHEMA, {})
                            self.assertEqual(page.result(timeout=2).status_code, 200)
                            self.assertIn("Too many database calls", self.client.post(LIST, headers=AGENT, json={}).json()["detail"])
                    finally:
                        release.set()
                    response = result.result(timeout=2)
                    self.assertIn(response.status_code, (403, 422))
                    self.assertNotIn("private result", response.text)

    def test_grant_replaced_during_cleanup_discards_successful_result(self) -> None:
        body = self.external_body()
        finish = SqliteEngine.finish

        def regrant(engine: SqliteEngine, plugin: Any, connection: sqlite3.Connection) -> None:
            finish(engine, plugin, connection)
            self.store.set_mcp_access("saved", "read")

        with patch.object(SqliteEngine, "finish", regrant):
            result = self.client.post(EXTERNAL_QUERY, headers=AGENT, json=body)
        self.assertEqual(result.status_code, 403)
        self.assertNotIn("rows", result.json())

    def test_grant_ids_cannot_be_exchanged(self) -> None:
        external = self.store.set_mcp_access("saved", "read").mcpId
        key = self.store.add_mcp_key("saved")
        self.assertEqual(self.post(SCHEMA, {"assistant_id": external}).status_code, 403)
        for invalid in ("saved", GRANT):
            response = self.client.post("/api/mcp/agent/inspect_schema", headers={HEADER: "f" * 64},
                                        json={"key": key, "session": "a" * 32, "client": "client", "connection_id": invalid})
            self.assertEqual(response.status_code, 403)
            self.assertIn("Unknown", response.json()["detail"])
        self.password.assert_not_called()

    def test_external_calls_without_a_valid_key_reach_nothing_and_look_the_same(self) -> None:
        self.store.set_mcp_access("saved", "read")
        withdrawn = self.store.add_mcp_key("saved")
        self.store.set_mcp_access("saved", "none")
        grant = self.store.set_mcp_access("saved", "read").mcpId
        key = self.store.add_mcp_key("saved")
        [stored] = self.store.get("saved").mcpKeys
        call = {"session": "a" * 32, "client": "client", "connection_id": grant}
        with patch("app.mcp_db.consent.Consent.request") as consent:
            for invalid in ({}, {"key": ""}, {"key": "saved"}, {"key": grant}, {"key": key.upper()}, {"key": key + "\n"},
                            {"key": key[:-1]}, {"key": "0" * 64}, {"key": stored}, {"key": withdrawn}):
                for tool, body in (("list_connections", {}), ("inspect_schema", call), ("run_query", {**call, "sql": "SELECT 1"})):
                    with self.subTest(invalid=invalid, tool=tool):
                        response = self.client.post("/api/mcp/agent/" + tool, headers=AGENT, json={**body, **invalid})
                        self.assertEqual((response.status_code, response.json()), (403, {"detail": COPY_AGAIN}))
            refused = self.client.post(LIST, headers=AGENT, json={"key": key, "extra": 1})
            self.assertEqual(refused.status_code, 422)
            self.assertNotIn(key, refused.text)
        consent.assert_not_called()
        self.password.assert_not_called()
        self.assertEqual(self.client.post(LIST, headers=AGENT, json={"key": key}).json()["connections"][0]["id"], grant)

    def test_two_keys_in_one_session_need_consent_for_each_connection(self) -> None:
        other = replace(self.profile, id="other", assistantAccess="none", assistantId="")
        self.store.add(other)
        grants = {name: self.store.set_mcp_access(name, "read").mcpId for name in ("saved", "other")}
        keys = {name: self.store.add_mcp_key(name) for name in grants}

        def query(key: str, grant: str) -> Any:
            return self.client.post(EXTERNAL_QUERY, headers=AGENT, json={
                "key": keys[key], "session": "a" * 32, "client": "client", "connection_id": grants[grant], "sql": "SELECT 1"})

        with patch("app.mcp_db.consent.Consent.request") as consent:
            for own, foreign in (("saved", "other"), ("other", "saved")):
                self.assertEqual(query(own, own).status_code, 200)
                session, grant, details = consent.await_args.args
                self.assertEqual((session, grant), ("a" * 32, grants[own]))
                self.assertNotIn(keys[own], json.dumps(details))
                consent.reset_mock()
                self.assertEqual(query(own, foreign).json(), {"detail": UNKNOWN_CONNECTION})
                consent.assert_not_called()

    def test_a_key_withdrawn_while_the_user_decides_or_during_the_read_reaches_nothing(self) -> None:
        for name, end in (("access off", lambda: self.store.set_mcp_access("saved", "none")),
                          ("displaced", lambda: [self.store.add_mcp_key("saved") for _ in range(MAX_MCP_KEYS)])):
            with self.subTest(name):
                grant = self.store.set_mcp_access("saved", "read").mcpId
                body = {"key": self.store.add_mcp_key("saved"), "session": "a" * 32, "client": "client",
                        "connection_id": grant, "sql": "SELECT 1"}
                with patch("app.mcp_db.consent.Consent.request", side_effect=lambda *_: end()):
                    response = self.client.post(EXTERNAL_QUERY, headers=AGENT, json=body)
                self.assertEqual(response.json(), {"detail": COPY_AGAIN})
        self.password.assert_not_called()
        body = self.external_body()
        self.password.side_effect = lambda grant, profile: self.store.set_mcp_access("saved", "none") and ""
        self.assertEqual(self.client.post(EXTERNAL_QUERY, headers=AGENT, json=body).json(), {"detail": COPY_AGAIN})

    def test_a_displaced_key_ends_its_queued_running_and_finished_reads(self) -> None:
        acquire, finish = McpDatabaseService._acquire_slot, SqliteEngine.finish
        cancelled = threading.Event()

        def displace() -> None:
            for _ in range(MAX_MCP_KEYS):
                self.store.add_mcp_key("saved")

        def queued(service: McpDatabaseService, token: CancelToken) -> None:
            displace()
            acquire(service, token)

        def running(*args: object) -> dict[str, object]:
            displace()
            cancelled.wait(5)
            return {"rows": [["private result"]]}

        def finished(engine: SqliteEngine, plugin: Any, connection: sqlite3.Connection) -> None:
            finish(engine, plugin, connection)
            displace()

        for name, change in (("queued", patch.object(McpDatabaseService, "_acquire_slot", queued)),
                             ("running", patch.object(SqliteEngine, "run_query", side_effect=running)),
                             ("finished", patch.object(SqliteEngine, "finish", finished))):
            with self.subTest(name):
                body = self.external_body()
                self.password.reset_mock()
                with change, patch.object(SqliteEngine, "cancel_action", return_value=cancelled.set):
                    response = self.client.post(EXTERNAL_QUERY, headers=AGENT, json=body)
                self.assertEqual((response.status_code, response.json()), (403, {"detail": COPY_AGAIN}))
                self.assertEqual(self.password.called, name != "queued")
                if name == "running":
                    self.assertTrue(cancelled.is_set())

    def test_a_new_copy_does_not_disturb_the_read_of_a_valid_key(self) -> None:
        body = self.external_body()
        cancelled = threading.Event()

        def query(*args: object) -> dict[str, object]:
            self.store.add_mcp_key("saved")
            self.assertFalse(cancelled.wait(0.3))
            return {"rows": [[1]]}

        with (patch.object(SqliteEngine, "run_query", side_effect=query),
              patch.object(SqliteEngine, "cancel_action", return_value=cancelled.set)):
            response = self.client.post(EXTERNAL_QUERY, headers=AGENT, json=body)
        self.assertEqual((response.status_code, response.json()), (200, {"rows": [[1]]}))

    def test_external_login_is_shown_in_consent_and_hidden_from_listing_connection_errors_and_logs(self) -> None:
        self.store.add(ConnectionProfile("pg", "Local", "postgresql", "localhost", 5432, "writer", "main"))
        user = "private_reader"
        grant = self.store.set_mcp_access("pg", "read", username=user).mcpId
        key = self.store.add_mcp_key("pg")
        listed = self.client.post(LIST, headers=AGENT, json={"key": key})
        self.assertEqual(listed.json(), {"connections": [{"id": grant, "name": "postgresql connection", "type": "postgresql"}]})
        body = {"key": key, "session": "a" * 32, "connection_id": grant, "client": "client", "sql": "SELECT 1"}
        with (patch("app.mcp_db.consent.Consent.request") as consent,
              patch("app.mcp_db.postgres.PostgresEngine.connect", side_effect=psycopg.OperationalError(user)),
              self.assertLogs("app.mcp_db.service") as logs):
            reply = self.client.post(EXTERNAL_QUERY, headers=AGENT, json=body)
        self.assertEqual(consent.await_args.args[2]["username"], user)
        self.assertEqual(reply.status_code, 422)
        self.assertNotIn(user, reply.text + str(logs.output))

    def test_external_failure_and_late_revocation_do_not_expose_secrets(self) -> None:
        grant = self.store.set_mcp_access("saved", "read").mcpId
        sql = "SELECT 'private_statement'"
        token = "f" * 64
        key = self.store.add_mcp_key("saved")
        body = {"key": key, "session": "a" * 32, "connection_id": grant, "client": "private_client", "sql": sql}

        def query() -> Any:
            return self.client.post("/api/mcp/agent/run_query", headers={HEADER: token}, json=body)

        self.password.side_effect = RuntimeError("private_host private_user private_password")
        with patch("app.mcp_db.consent.Consent.request"), self.assertLogs("app.api.agent") as logs:
            reply = query()
        self.assertEqual(reply.status_code, 500)
        for secret in (token, sql, "private_", grant, key):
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
        self.password.assert_called_with(GRANT, self.store.get("saved"))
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
