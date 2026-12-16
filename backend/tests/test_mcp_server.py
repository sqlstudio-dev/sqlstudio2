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

import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

import anyio
from mcp import Client
from mcp.client.stdio import StdioServerParameters

SERVER = Path(__file__).resolve().parents[1] / "mcp_server.py"


def profile(connection_id: str, name: str, **extra: object) -> dict[str, object]:
    return {"id": connection_id, "name": name, "type": "postgresql", "host": "db.internal.example", "port": 5432,
            "username": "app_user", "database": "secretdb", "options": {"note": "x"}, **extra}


class McpServerStdioTest(unittest.TestCase):
    def call_list_connections(self, connections: list[dict[str, object]]) -> tuple[list[str], list[dict[str, str]], str]:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "connection.json"
            path.write_text(json.dumps({"version": 1, "connections": connections}), encoding="utf-8")
            parameters = StdioServerParameters(command=sys.executable, args=["-I", str(SERVER)],
                                               env={"ENDLESS_CONNECTIONS_FILE": str(path)})

            async def run() -> tuple[list[str], list[dict[str, str]], str]:
                async with Client(parameters) as client:
                    tools = [tool.name for tool in (await client.list_tools()).tools]
                    result = await client.call_tool("list_connections", {})
                    text = "".join(block.text for block in result.content if hasattr(block, "text"))
                    return tools, result.structured_content["connections"], text

            tools, rows, text = anyio.run(run)
            return tools, rows, text

    def test_only_shared_connections_are_listed_without_secrets(self) -> None:
        tools, rows, text = self.call_list_connections([
            profile("a", "Shared read", mcpAccess="read"),
            profile("b", "Shared write", mcpAccess="write"),
            profile("c", "Explicitly none", mcpAccess="none"),
            profile("d", "No policy field"),
            profile("e", "Unknown policy", mcpAccess="admin"),
        ])
        self.assertEqual(tools, ["list_connections"])
        self.assertEqual(rows, [{"id": "a", "name": "Shared read", "type": "postgresql"},
                                {"id": "b", "name": "Shared write", "type": "postgresql"}])
        for leaked in ("db.internal.example", "app_user", "secretdb", "5432", "password", "options"):
            self.assertNotIn(leaked, text)

    def test_no_connection_file_lists_nothing(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            parameters = StdioServerParameters(command=sys.executable, args=["-I", str(SERVER)],
                                               env={"ENDLESS_CONNECTIONS_FILE": str(Path(directory) / "missing.json")})

            async def run() -> list[object]:
                async with Client(parameters) as client:
                    result = await client.call_tool("list_connections", {})
                    return result.structured_content["connections"]

            self.assertEqual(anyio.run(run), [])


class McpUnreadableFileTest(unittest.TestCase):
    def test_corrupt_or_partial_file_lists_nothing_and_logs_one_line_without_contents(self) -> None:
        from contextlib import redirect_stderr
        from app.database.connection_store import ConnectionStore
        from mcp_server import shared_connections
        for content in ('{"connections": [{"id": "a", "name": "SECRET-TOKEN"', "not json SECRET-TOKEN", '{"connections": 5}'):
            with self.subTest(content=content), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "connection.json"
                path.write_text(content, encoding="utf-8")
                log = io.StringIO()
                with redirect_stderr(log):
                    self.assertEqual(shared_connections(ConnectionStore(path)), [])
                self.assertEqual(len(log.getvalue().splitlines()), 1)
                self.assertNotIn("SECRET-TOKEN", log.getvalue())


class McpAccessPolicyTest(unittest.TestCase):
    def test_policy_defaults_to_none_survives_edit_and_roundtrip(self) -> None:
        from app.database.connection_store import ConnectionProfile, ConnectionStore
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "connection.json"
            path.write_text(json.dumps({"version": 1, "connections": [profile("a", "Old file"), profile("b", "Shared", mcpAccess="read")]}))
            store = ConnectionStore(path)
            self.assertEqual([c.mcpAccess for c in store.load()], ["none", "read"])
            edited = store.update(ConnectionProfile.from_json({**profile("b", "Renamed"), "mcpAccess": "write"}))
            self.assertEqual(edited.mcpAccess, "read")  # editing a profile never widens sharing
            self.assertEqual([c.mcpAccess for c in ConnectionStore(path).load()], ["none", "read"])


if __name__ == "__main__":
    unittest.main()
