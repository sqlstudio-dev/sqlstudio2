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

"""Stdio MCP, consent and SQLite through the real desktop API."""

import asyncio
import json
import os
import runpy
import secrets
import socket
import sqlite3
import stat
import sys
import tempfile
import threading
import time
import unittest
from contextlib import closing
from functools import partial
from pathlib import Path
from typing import Any
from unittest.mock import Mock, patch

import httpx2
import uvicorn

from app.database.connection_store import ConnectionProfile, ConnectionStore, mcp_key_hash
from app.desktop_credential import HEADER, require_credential
from app.mcp_channel import COPY_AGAIN, KEY_VARIABLE, PROOF_PATH, channel_file, publish_channel, read_channel, remove_channel
from app.mcp_db.access import configured_connection
from app.mcp_db.consent import Consent, DECLINED, EXPIRED, NO_WINDOW, RECONNECT_SECONDS
from app.mcp_db.errors import UNKNOWN_CONNECTION, McpToolError
from app.mcp_db.service import McpDatabaseService
from app.mcp_db.sqlite import SqliteEngine
from app.plugins.loader import load_plugins
from mcp_server import NOT_RUNNING, call, take_client_key
from tests.backend_environment import backend_environment

SERVER = Path(__file__).resolve().parents[1] / "mcp_server.py"
GRANT = "0123456789abcdef"
KEY = "5a" * 32
SQL = "SELECT id FROM items ORDER BY id /* private_statement */"
CONSENT = "/api/mcp/consent"


class ChannelTests(unittest.TestCase):
    def test_private_replacement_and_cleanup(self) -> None:
        folder = self.enterContext(tempfile.TemporaryDirectory())
        with patch.dict(os.environ, {"ENDLESS_DATA_DIR": folder}):
            publish_channel(8000, "a" * 64)
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(channel_file().stat().st_mode), 0o600)
            publish_channel(8001, "b" * 64)
            remove_channel("a" * 64)
            self.assertEqual(read_channel(), (8001, "b" * 64))
            remove_channel("b" * 64)
            self.assertFalse(channel_file().exists())

    def test_only_unambiguous_external_grants_with_neutral_or_approved_names(self) -> None:
        store = ConnectionStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "connection.json")
        for index, fields in enumerate([
            {"mcpAccess": "read", "mcpId": GRANT, "mcpLabel": "Reporting"},
            {"mcpAccess": "write", "mcpId": "a" * 16},
            {"mcpAccess": "admin", "mcpId": "b" * 16},
            {"mcpAccess": "read", "mcpId": "c" * 16},
            {"assistantAccess": "read", "assistantId": "c" * 16},
            {"mcpAccess": "read", "mcpId": "bad"},
            {"assistantAccess": "read", "assistantId": "d" * 16},
        ]):
            store.add(ConnectionProfile.from_json({"id": f"private-{index}", "type": "mysql", "host": "hidden",
                                                   "name": "mysql @ hidden",
                                                   "mcpKeys": [mcp_key_hash(f"private-{index}", f"{index}" * 64)], **fields}))
        self.assertEqual([configured_connection(store, f"{i}" * 64)["connections"] for i in range(2)], [
            [{"id": GRANT, "name": "Reporting", "type": "mysql"}],
            [{"id": "a" * 16, "name": "mysql connection", "type": "mysql"}],
        ])
        for index in range(2, 7):
            with self.subTest(index), self.assertRaisesRegex(McpToolError, COPY_AGAIN):
                configured_connection(store, f"{index}" * 64)


class ClientKeyTests(unittest.TestCase):
    def test_the_key_is_removed_from_the_inherited_environment(self) -> None:
        for value, expected in ((KEY, KEY), ("bad\r\nX: y", "")):
            with patch.dict(os.environ, {KEY_VARIABLE: value}):
                self.assertEqual(take_client_key(), expected)
                self.assertNotIn(KEY_VARIABLE, os.environ)
        self.assertEqual(take_client_key(), "")


class TransportTests(unittest.IsolatedAsyncioTestCase):
    async def test_stale_channel_sends_only_a_challenge_to_the_new_listener(self) -> None:
        received = bytearray()
        closed = asyncio.Event()

        async def impostor(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            try:
                received.extend(await reader.readuntil(b"\r\n\r\n"))
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 32\r\n\r\n"
                             + b"untrusted response".ljust(32))
                await writer.drain()
                received.extend(await reader.read())
            finally:
                writer.close()
                await writer.wait_closed()
                closed.set()

        token = secrets.token_hex(32)
        async with asyncio.timeout(5), await asyncio.start_server(impostor, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            with patch("mcp_server.read_channel", return_value=(port, token)):
                result = await call("run_query", {"connection_id": GRANT, "sql": SQL})
            await closed.wait()
        self.assertTrue(result.is_error)
        self.assertEqual(result.content[0].text, NOT_RUNNING)
        self.assertTrue(received.startswith(f"POST {PROOF_PATH} HTTP/1.1\r\n".encode()))
        self.assertRegex(bytes(received).partition(b"\r\n\r\n")[2], rb"^[0-9a-f]{64}$")
        for secret in (token, SQL, GRANT, "run_query"):
            self.assertNotIn(secret.encode(), received)

    async def test_overall_deadline_is_distinct_from_an_unreachable_app(self) -> None:
        with patch("mcp_server.REQUEST_TIMEOUT_SECONDS", 0), patch("mcp_server.read_channel", return_value=(8123, "a" * 64)):
            result = await call("list_connections", {})
        self.assertTrue(result.is_error)
        self.assertEqual(result.content[0].text, "The request took too long. Try again.")

        with patch("mcp_server.read_channel", return_value=(8123, "a" * 64)), patch("asyncio.open_connection", side_effect=TimeoutError):
            result = await call("list_connections", {})
        self.assertTrue(result.is_error)
        self.assertEqual(result.content[0].text, NOT_RUNNING)

    async def test_no_proxy_or_redirect_and_refusal_is_safe(self) -> None:
        reader = asyncio.StreamReader()
        reader.feed_data(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: https://other.example/\r\n\r\n")
        reader.feed_eof()
        writer = Mock(spec=asyncio.StreamWriter)
        with (patch.dict(os.environ, {"HTTP_PROXY": "http://other.example"}),
              patch("mcp_server.read_channel", return_value=(8123, "a" * 64)),
              patch("asyncio.open_connection", side_effect=[(reader, writer), ConnectionRefusedError()]) as connect):
            for _ in range(2):
                result = await call("list_connections", {})
                self.assertTrue(result.is_error)
                self.assertEqual(result.content[0].text, NOT_RUNNING)
                connect.assert_awaited_once_with("127.0.0.1", 8123)
                connect.reset_mock()
        writer.close.assert_called_once()


class ConsentTests(unittest.IsolatedAsyncioTestCase):
    async def test_decision_after_deadline_cannot_approve_before_waiter_resumes(self) -> None:
        consent = Consent()
        await consent.poll("sync")
        async with asyncio.timeout(2):
            waiting = asyncio.create_task(consent.request("a", GRANT, {}))
            prompt = await consent.poll("")
            with patch("app.mcp_db.consent.anyio.current_time", return_value=float("inf")):
                self.assertFalse(consent.decide(prompt["id"], True))
            with self.assertRaisesRegex(McpToolError, EXPIRED):
                await waiting

    async def test_window_loss_while_waiting_and_reconnect_after_an_old_poll_drops(self) -> None:
        self.assertGreater(RECONNECT_SECONDS, 2)
        for reconnect in (True, False):
            with self.subTest(reconnect=reconnect), patch("app.mcp_db.consent.RECONNECT_SECONDS", 0.1):
                consent = Consent()
                async with asyncio.timeout(2):
                    await consent.poll("sync")
                    waiting = asyncio.create_task(consent.request("a", GRANT, {}))
                    prompt = await consent.poll("")
                    poll = asyncio.create_task(consent.poll(prompt["id"]))
                    await asyncio.sleep(0.15)
                    poll.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await poll
                    if reconnect:
                        await asyncio.sleep(0.02)
                        self.assertEqual(await consent.poll(""), prompt)
                        self.assertTrue(consent.decide(prompt["id"], True))
                        await waiting
                    else:
                        with self.assertRaisesRegex(McpToolError, NO_WINDOW):
                            await waiting

    async def test_decline_covers_queued_and_new_sessions_but_only_for_that_grant(self) -> None:
        consent = Consent()
        await consent.poll("sync")
        async with asyncio.timeout(2):
            allowed = asyncio.create_task(consent.request("allowed", GRANT, {}))
            self.assertTrue(consent.decide((await consent.poll(""))["id"], True))
            await allowed
            first = asyncio.create_task(consent.request("first", GRANT, {}))
            prompt = await consent.poll("")
            other = asyncio.create_task(consent.request("other", "different", {"name": "other"}))
            queued = asyncio.create_task(consent.request("queued", GRANT, {}))
            await asyncio.sleep(0)
            self.assertTrue(consent.decide(prompt["id"], False))
            for attempt in (first, queued):
                with self.assertRaisesRegex(McpToolError, DECLINED):
                    await attempt
            now = asyncio.get_running_loop().time()
            with patch("app.mcp_db.consent.anyio.current_time", return_value=now + 59):
                with self.assertRaisesRegex(McpToolError, DECLINED):
                    await consent.request("new", GRANT, {})
            await consent.request("allowed", GRANT, {})
            remaining = await consent.poll("")
            self.assertEqual(remaining["name"], "other")
            self.assertTrue(consent.decide(remaining["id"], True))
            await other
            with patch("app.mcp_db.consent.anyio.current_time", return_value=now + 61):
                await consent.poll("sync")
                retry = asyncio.create_task(consent.request("new", GRANT, {}))
                self.assertTrue(consent.decide((await consent.poll(""))["id"], True))
                await retry

    async def test_grouping_fifo_cancellation_and_queue_bound(self) -> None:
        consent = Consent()
        with self.assertRaisesRegex(McpToolError, NO_WINDOW):
            await consent.request("a", GRANT, {})
        await consent.poll("sync")
        async with asyncio.timeout(3), asyncio.TaskGroup() as group:
            first = group.create_task(consent.request("a", GRANT, {"sql": "first"}))
            prompt = await consent.poll("")
            other = group.create_task(consent.request("b", GRANT, {"sql": "other"}))
            same = group.create_task(consent.request("a", GRANT, {"sql": "second"}))
            await asyncio.sleep(0)
            with patch("app.mcp_db.consent.MAX_WAITERS", 3), self.assertRaisesRegex(McpToolError, "Too many"):
                await consent.request("c", GRANT, {})
            first.cancel()
            replacement = await consent.poll(prompt["id"])
            self.assertEqual(replacement["sql"], "second")
            self.assertFalse(consent.decide(prompt["id"], True))
            self.assertTrue(consent.decide(replacement["id"], True))
            await same
            self.assertFalse(other.done())
            self.assertEqual((await consent.poll(""))["sql"], "other")
            other.cancel()


class StdioTests(unittest.IsolatedAsyncioTestCase):
    """Send MCP frames directly so the test controls cancellation, clientInfo and EOF."""

    async def asyncSetUp(self) -> None:
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, backend_environment(self.folder), clear=True))
        self.token = secrets.token_hex(32)
        self.client = await self.start_client()

    async def start_client(self, *arguments: str, key: str | None = KEY) -> asyncio.subprocess.Process:
        """By default as a configuration of the connection that ``serve`` shares."""
        environment = {**os.environ, **({} if key is None else {KEY_VARIABLE: key})}
        arguments = arguments or ("-I", str(SERVER))
        process = await asyncio.create_subprocess_exec(
            sys.executable, *arguments, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, cwd=self.folder, env=environment)
        self.addAsyncCleanup(self.stop_client, process)
        await self.send(process, 1, "initialize", {"protocolVersion": "2025-11-25", "capabilities": {},
                                                   "clientInfo": {"name": "Test\u202e" + "x" * 200, "version": "1"}})
        await self.receive(process, 1)
        await self.send(process, None, "notifications/initialized", {})
        return process

    async def stop_client(self, process: asyncio.subprocess.Process) -> None:
        process.stdin.close()
        try:
            async with asyncio.timeout(8):
                await process.wait()
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        self.assertEqual(process.returncode, 0)
        self.assertEqual(await process.stderr.read(), b"")

    async def send(self, process: asyncio.subprocess.Process, number: int | None, method: str, params: dict[str, Any]) -> None:
        frame = {"jsonrpc": "2.0", "method": method, "params": params}
        if number is not None:
            frame["id"] = number
        process.stdin.write(json.dumps(frame).encode() + b"\n")
        await process.stdin.drain()

    async def receive(self, process: asyncio.subprocess.Process, number: int) -> dict[str, Any]:
        async with asyncio.timeout(12):
            while line := await process.stdout.readline():
                frame = json.loads(line)
                if frame.get("id") == number:
                    return frame["result"]
        self.fail("MCP exited before replying")

    async def tool(self, number: int, name: str, process: asyncio.subprocess.Process | None = None, **args: object) -> None:
        await self.send(process or self.client, number, "tools/call", {"name": name, "arguments": args})

    async def error(self, number: int, message: str, process: asyncio.subprocess.Process | None = None) -> None:
        result = await self.receive(process or self.client, number)
        self.assertTrue(result["isError"])
        self.assertIn(message, result["content"][0]["text"])

    async def test_missing_and_invalid_channels(self) -> None:
        for i, contents in enumerate((None, "{", '{"version": 1, "port": true, "token": "private"}'), 2):
            if contents:
                channel_file().write_text(contents, encoding="utf-8")
            await self.tool(i, "list_connections")
            await self.error(i, NOT_RUNNING)

    async def serve(self) -> httpx2.AsyncClient:
        path = self.folder / "private.sqlite"
        with closing(sqlite3.connect(path, autocommit=True)) as db:
            db.executescript("CREATE TABLE items(id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1), (2);")
        store = ConnectionStore(self.folder / "connection.json")
        store.add(ConnectionProfile("private-id", "private-name", "sqlite", "private-host", 0, "private-user", str(path),
                                    mcpAccess="read", mcpId=GRANT, mcpLabel="Reports",
                                    mcpKeys=(mcp_key_hash("private-id", KEY),)))
        plugins = load_plugins(only={"sqlite_connector.py"})
        with (patch("app.plugins.loader.load_plugins", return_value=plugins),
              patch("app.mcp_db.service.McpDatabaseService", partial(McpDatabaseService, max_concurrent_calls=1))):
            module = runpy.run_module("app.main")
        self.addCleanup(module["data_dir_lock"].close)
        self.store = module["store"]
        self.password = self.enterContext(patch("app.database.mcp_secrets.read_password", return_value=""))
        page = secrets.token_hex(32)
        app = require_credential(module["app"], page, mcp_token=self.token)
        sock = self.enterContext(socket.socket())
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(app, access_log=False, log_config=None, lifespan="on"))
        task = asyncio.create_task(server.serve(sockets=[sock]))

        async def shutdown() -> None:
            server.should_exit = True
            app.state.cancel_agent_calls()
            await asyncio.wait_for(task, 10)

        self.addAsyncCleanup(shutdown)
        async with asyncio.timeout(10):
            while not server.started:
                if task.done():
                    await task
                    self.fail("Desktop API did not start")
                await asyncio.sleep(0.01)
        publish_channel(port, self.token)
        return await self.enterAsyncContext(httpx2.AsyncClient(base_url=f"http://127.0.0.1:{port}", headers={HEADER: page},
                                                             timeout=8, trust_env=False))

    async def configured_client(self, page: httpx2.AsyncClient, connection_id: str) -> asyncio.subprocess.Process:
        response = await page.post(f"/api/connections/{connection_id}/mcp/client-config")
        [config] = response.json()["mcpServers"].values()
        self.assertEqual((config["command"], config["env"]["ENDLESS_DATA_DIR"]), (sys.executable, str(self.folder.resolve())))
        return await self.start_client(*config["args"], key=config["env"][KEY_VARIABLE])

    async def listed(self, number: int, process: asyncio.subprocess.Process) -> list[dict[str, str]]:
        await self.tool(number, "list_connections", process)
        return (await self.receive(process, number))["structuredContent"]["connections"]

    async def test_each_configuration_reaches_only_its_own_connection(self) -> None:
        page = await self.serve()
        path = self.folder / "other.sqlite"
        with closing(sqlite3.connect(path, autocommit=True)) as db:
            db.executescript("CREATE TABLE items(id INTEGER PRIMARY KEY); INSERT INTO items VALUES (7);")
        self.store.add(ConnectionProfile("other-id", "other-name", "sqlite", "", 0, "", str(path),
                                         mcpAccess="read", mcpId="f" * 16, mcpLabel="Reports"))
        first = await self.configured_client(page, "private-id")
        second = await self.configured_client(page, "other-id")
        for process, own, foreign, rows in ((first, GRANT, "f" * 16, [[1], [2]]), (second, "f" * 16, GRANT, [[7]])):
            self.assertEqual(await self.listed(2, process), [{"id": own, "name": "Reports", "type": "sqlite"}])
            refusals = []
            with patch.object(Consent, "request") as consent:
                for number, unreachable in enumerate((foreign, "0" * 16, "other-id", "private-id"), 3):
                    for tool, arguments in (("run_query", {"sql": SQL}), ("inspect_schema", {})):
                        await self.tool(number, tool, process, connection_id=unreachable, **arguments)
                        refusals.append(await self.receive(process, number))
            consent.assert_not_called()
            self.assertTrue(all(refusal == refusals[0] for refusal in refusals))
            self.assertEqual((refusals[0]["isError"], refusals[0]["content"][0]["text"]), (True, UNKNOWN_CONNECTION))
            await page.get(CONSENT, params={"current": "sync"})
            await self.tool(9, "run_query", process, connection_id=own, sql=SQL)
            prompt = (await page.get(CONSENT)).json()
            await page.post(CONSENT, json={"id": prompt["id"], "allow": True})
            self.assertEqual((await self.receive(process, 9))["structuredContent"]["rows"], rows)

        # The allowed session of the other connection still cannot reach this one.
        await self.tool(10, "run_query", second, connection_id=GRANT, sql=SQL)
        await self.error(10, UNKNOWN_CONNECTION, second)

        twin = await self.configured_client(page, "private-id")
        for process in (first, twin):
            self.assertEqual(await self.listed(11, process), [{"id": GRANT, "name": "Reports", "type": "sqlite"}])

        with patch("app.database.mcp_secrets.delete_password"):
            await page.put("/api/connections/private-id/mcp", json={"access": "none"})
            self.store.set_mcp_access("private-id", "read", "Again")
            grant = self.store.get("private-id").mcpId
            again = await self.configured_client(page, "private-id")
            for process in (first, twin):  # both sessions are still running
                for number, (tool, body) in enumerate((("list_connections", {}), ("run_query", {"connection_id": grant, "sql": SQL}),
                                                       ("inspect_schema", {"connection_id": GRANT})), 12):
                    await self.tool(number, tool, process, **body)
                    await self.error(number, COPY_AGAIN, process)
            self.assertEqual(await self.listed(15, again), [{"id": grant, "name": "Again", "type": "sqlite"}])
            self.assertEqual((await page.delete("/api/connections/private-id")).status_code, 204)
        await self.tool(16, "inspect_schema", again, connection_id=grant)
        await self.error(16, COPY_AGAIN, again)
        self.assertEqual(len(await self.listed(17, second)), 1)

    async def test_a_configuration_without_a_valid_key_starts_and_asks_to_copy_it_again(self) -> None:
        await self.serve()
        for arguments, key in (((), None), ((), ""), ((), "private-id"), ((), GRANT), ((), KEY.upper()), ((), KEY + "0"),
                               ((), mcp_key_hash("private-id", KEY)), (("--connection", "a" * 32), None), (("--help",), None)):
            with self.subTest(arguments=arguments, key=key):
                process = await self.start_client("-I", str(SERVER), *arguments, key=key)
                await self.send(process, 2, "tools/list", {})
                self.assertEqual(len((await self.receive(process, 2))["tools"]), 3)
                for number, (tool, body) in enumerate((("list_connections", {}), ("inspect_schema", {"connection_id": GRANT}),
                                                       ("run_query", {"connection_id": GRANT, "sql": SQL})), 3):
                    await self.tool(number, tool, process, **body)
                    result = await self.receive(process, number)
                    self.assertEqual((result["isError"], result["content"][0]["text"]), (True, COPY_AGAIN))

    async def test_stdio_to_desktop_sqlite(self) -> None:
        page = await self.serve()
        port, token = read_channel()
        publish_channel(port, "a" * 64)
        await self.tool(2, "list_connections")
        await self.error(2, NOT_RUNNING)
        publish_channel(port, token)
        await self.send(self.client, 3, "tools/list", {})
        self.assertEqual([t["name"] for t in (await self.receive(self.client, 3))["tools"]],
                         ["list_connections", "inspect_schema", "run_query"])
        await self.tool(4, "list_connections")
        listing = await self.receive(self.client, 4)
        self.assertEqual(listing["structuredContent"], {"connections": [{"id": GRANT, "name": "Reports", "type": "sqlite"}]})
        self.assertNotIn("private", json.dumps(listing))
        await self.tool(5, "inspect_schema", connection_id=GRANT)
        await self.error(5, NO_WINDOW)
        await page.get(CONSENT, params={"current": "sync"})
        await self.tool(6, "run_query", connection_id=GRANT, sql=SQL, max_rows=1)
        prompt = (await page.get(CONSENT)).json()
        self.assertEqual(prompt["client"], "Test\u202e" + "x" * 114 + "…")
        self.assertEqual(prompt["input"], {"sql": SQL, "max_rows": 1})
        self.password.assert_not_called()
        self.assertEqual((await page.post(CONSENT, json={"id": prompt["id"], "allow": True})).status_code, 204)
        result = await self.receive(self.client, 6)
        self.assertEqual(result["structuredContent"]["rows"], [[1]])
        self.assertTrue(result["structuredContent"]["truncated"])
        self.password.assert_called_once_with(GRANT, self.store.get("private-id"))
        await self.tool(7, "inspect_schema", connection_id=GRANT, schema="main", table="items")
        self.assertEqual((await self.receive(self.client, 7))["structuredContent"]["primary_key"], ["id"])

        other = await self.start_client()
        await page.get(CONSENT, params={"current": "sync"})
        await self.tool(8, "inspect_schema", other, connection_id=GRANT, schema="main")
        prompt = (await page.get(CONSENT)).json()
        self.assertEqual(prompt["input"], {"schema": "main", "table": None})
        await page.post(CONSENT, json={"id": prompt["id"], "allow": False})
        await self.error(8, DECLINED, other)
        await self.tool(9, "run_query", other, connection_id=GRANT, sql=SQL)
        await self.error(9, DECLINED, other)

        running = threading.Event()
        restrict = SqliteEngine.restrict

        def observe(connection: sqlite3.Connection, deadline: float) -> None:
            restrict(connection, deadline)

            def progress() -> int:
                running.set()
                return int(time.monotonic() > deadline)

            connection.set_progress_handler(progress, 1000)

        with patch.object(SqliteEngine, "restrict", staticmethod(observe)):
            await page.get(CONSENT, params={"current": "sync"})
            await self.tool(10, "run_query", connection_id=GRANT,
                            sql="WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n) SELECT sum(i) FROM n")
            self.assertTrue(await asyncio.to_thread(running.wait, 4))
            await self.send(self.client, None, "notifications/cancelled", {"requestId": 10})
        await self.tool(11, "run_query", connection_id=GRANT, sql="SELECT 42")
        async with asyncio.timeout(5):  # only one slot, held until the cancelled worker exits
            self.assertEqual((await self.receive(self.client, 11))["structuredContent"]["rows"], [[42]])

    async def test_withdraw_expire_revoke_and_eof(self) -> None:
        page = await self.serve()
        await page.get(CONSENT, params={"current": "sync"})
        await self.tool(2, "run_query", connection_id=GRANT, sql=SQL)
        prompt = (await page.get(CONSENT)).json()
        await self.send(self.client, None, "notifications/cancelled", {"requestId": 2})
        self.assertIsNone((await page.get(CONSENT, params={"current": prompt["id"]})).json())
        self.assertEqual((await page.post(CONSENT, json={"id": prompt["id"], "allow": True})).status_code, 409)
        with patch("app.mcp_db.consent.CONSENT_SECONDS", 0.3):
            await self.tool(3, "inspect_schema", connection_id=GRANT)
            await self.error(3, EXPIRED)
        await self.tool(4, "run_query", connection_id=GRANT, sql=SQL)
        prompt = (await page.get(CONSENT)).json()
        self.store.set_mcp_access("private-id", "none")
        await page.post(CONSENT, json={"id": prompt["id"], "allow": True})
        await self.error(4, COPY_AGAIN)
        self.password.assert_not_called()
        grant = self.store.set_mcp_access("private-id", "read").mcpId
        client = await self.configured_client(page, "private-id")
        await self.tool(5, "run_query", client, connection_id=grant, sql=SQL)
        prompt = (await page.get(CONSENT)).json()
        self.assertNotIn(KEY, json.dumps(prompt))
        client.stdin.close()
        self.assertIsNone((await page.get(CONSENT, params={"current": prompt["id"]})).json())
