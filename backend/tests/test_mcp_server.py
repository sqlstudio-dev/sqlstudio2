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
sys.path.insert(0, str(SERVER.parent))


def mid(n: int) -> str:
    return f"{n:016x}"


def shared(connection_id: str, name: str, n: int, **extra: object) -> dict[str, object]:
    return profile(connection_id, name, mcpAccess="read", mcpId=mid(n), **extra)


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
            profile("a", "Shared read", mcpAccess="read", mcpId=mid(1)),
            profile("b", "Shared write", mcpAccess="write", mcpId=mid(2)),
            profile("c", "Explicitly none", mcpAccess="none"),
            profile("d", "No policy field"),
            profile("e", "Unknown policy", mcpAccess="admin", mcpId=mid(5)),
        ])
        self.assertEqual(tools, ["list_connections", "inspect_schema", "run_query"])
        self.assertEqual(rows, [{"id": mid(1), "name": "postgresql connection 1", "type": "postgresql"},
                                {"id": mid(2), "name": "postgresql connection 2", "type": "postgresql"}])
        for leaked in ("db.internal.example", "app_user", "secretdb", "5432", "password", "options", "Shared"):
            self.assertNotIn(leaked, text)

    def test_ids_and_blank_names_never_leak_endpoints(self) -> None:
        _, rows, text = self.call_list_connections([
            profile("pg:db.example.com:5432", "postgresql @ db.example.com", mcpAccess="read", mcpId=mid(1), mcpLabel="Reporting"),
            profile("/var/data/app.sqlite", "", type="sqlite", database="/var/data/app.sqlite", mcpAccess="read", mcpId=mid(2)),
            profile("x", "Approved", mcpAccess="read", mcpId=mid(3), mcpLabel="Approved"),
        ])
        self.assertEqual([row["name"] for row in rows], ["Reporting", "sqlite connection 1", "Approved"])
        for leaked in ("db.example.com", "5432", "/var/data", "app.sqlite", "app_user", "secretdb", "pg:", "postgresql @"):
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


class McpBadProfileTest(unittest.TestCase):
    def test_one_unparseable_profile_is_skipped_and_the_rest_listed(self) -> None:
        from contextlib import redirect_stderr
        from app.database.connection_store import ConnectionStore
        from mcp_server import shared_connections
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "connection.json"
            path.write_text('{"connections": [' + json.dumps(profile("good", "G", mcpAccess="read", mcpId=mid(1))) + ', '
                            + json.dumps(profile("bad", "B", mcpAccess="read", mcpId=mid(2))).replace("5432", "1e999") + ']}', encoding="utf-8")
            log = io.StringIO()
            with redirect_stderr(log):
                rows = shared_connections(ConnectionStore(path))
            self.assertEqual([row["id"] for row in rows], [mid(1)])
            self.assertEqual(len(log.getvalue().splitlines()), 1)
            self.assertNotIn("db.internal.example", log.getvalue())

    def test_missing_file_lists_nothing_silently(self) -> None:
        from contextlib import redirect_stderr
        from app.database.connection_store import ConnectionStore
        from mcp_server import shared_connections
        log = io.StringIO()
        with tempfile.TemporaryDirectory() as directory, redirect_stderr(log):
            self.assertEqual(shared_connections(ConnectionStore(Path(directory) / "none.json")), [])
        self.assertEqual(log.getvalue(), "")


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

    def test_update_resets_grant_only_when_the_endpoint_or_identity_changes(self) -> None:
        from app.database.connection_store import ConnectionProfile, ConnectionStore
        shared = profile("b", "Shared", mcpAccess="write", mcpId=mid(7), mcpLabel="Reporting")
        for change, resets in ({"name": "Renamed"}, False), ({"host": "other.example"}, True), ({"port": 5433}, True), \
                ({"username": "someone"}, True), ({"database": "other"}, True), ({"parameters": {"path": "/x.db"}}, True):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "connection.json"
                path.write_text(json.dumps({"version": 1, "connections": [shared]}))
                store = ConnectionStore(path)
                edited = store.update(ConnectionProfile.from_json({**shared, **change}))
                self.assertEqual((edited.mcpAccess, edited.mcpLabel, edited.mcpId),
                                 ("none", "", "") if resets else ("write", "Reporting", mid(7)))
                self.assertEqual(ConnectionStore(path).load()[0].mcpAccess, edited.mcpAccess)


class McpMixedFileTest(unittest.TestCase):
    def rows_for(self, text: str) -> tuple[list[dict[str, str]], str]:
        from contextlib import redirect_stderr
        from app.database.connection_store import ConnectionStore
        from mcp_server import shared_connections
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "connection.json"
            path.write_text(text, encoding="utf-8")
            log = io.StringIO()
            with redirect_stderr(log):
                return shared_connections(ConnectionStore(path)), log.getvalue()

    def test_mixed_file_returns_exactly_the_valid_shared_rows(self) -> None:
        entries = [
            json.dumps(shared("ok1", "One", 1)),
            json.dumps(profile("unshared", "U", mcpId=mid(2))),
            json.dumps(profile("noid", "N", mcpAccess="read")),
            json.dumps(profile("badid", "B", mcpAccess="read", mcpId="ABCDEF0123456789")),
            json.dumps(profile("shortid", "S", mcpAccess="read", mcpId="abc")),
            json.dumps(profile("numid", "N", mcpAccess="read", mcpId=5)),
            '"just a string"', "42", "null", "[1]",
            json.dumps(shared("", "empty id", 3)),
            json.dumps({**shared("x", "non-string id", 4), "id": 7}),
            '{"id": "\\ud800", "name": "lone surrogate", "type": "postgresql", "mcpAccess": "read", "mcpId": "%s"}' % mid(5),
            json.dumps(shared("overflow", "O", 6)).replace("5432", "1e999"),
            json.dumps(shared("ok2", "Two", 8)),
        ]
        rows, log = self.rows_for('{"connections": [' + ", ".join(entries) + "]}")
        self.assertEqual([row["id"] for row in rows], [mid(1), mid(8)])
        self.assertNotIn("db.internal.example", log)
        self.assertNotIn("lone surrogate", log)

    def test_bad_type_id_and_label_entries_are_skipped_or_neutralised(self) -> None:
        entries = [
            json.dumps(shared("ok1", "One", 1)),
            json.dumps(shared("objtype", "OBJTYPE-SECRET", 2, type={"x": "OBJTYPE-SECRET"})),
            json.dumps(shared("listtype", "LT", 3, type=["postgresql"])),
            json.dumps(shared("emptytype", "ET", 4, type="")),
            '{"id": "surtype", "name": "S", "type": "\\ud800", "mcpAccess": "read", "mcpId": "%s"}' % mid(5),
            json.dumps(shared("x", "BADID-SECRET", 6, id={"y": "BADID-SECRET"})),
            json.dumps(shared("lbl", "L", 7, mcpLabel={"z": "BADLABEL-SECRET"})),
            json.dumps(shared("ok2", "Two", 8)),
        ]
        rows, log = self.rows_for('{"connections": [' + ", ".join(entries) + "]}")
        self.assertEqual([row["id"] for row in rows], [mid(1), mid(7), mid(8)])
        self.assertEqual(rows[1]["name"], "postgresql connection 2")
        output = json.dumps(rows) + log
        for leaked in ("SECRET", "surtype", "ud800", "objtype"):
            self.assertNotIn(leaked, output)

    def test_repaired_id_never_inherits_the_grant_across_save_and_mcp_reload(self) -> None:
        from app.database.connection_store import ConnectionStore
        from mcp_server import shared_connections
        for bad_id in (7, "", "\ud800"):
            with self.subTest(bad_id=bad_id), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "connection.json"
                path.write_text(json.dumps({"version": 1, "connections": [
                    shared("k", "Keep", 1), shared("x", "Broken", 2, id=bad_id, mcpLabel="Label")]}))
                store = ConnectionStore(path)
                repaired = store.load()[1]
                self.assertEqual((repaired.mcpAccess, repaired.mcpLabel, repaired.mcpId), ("none", "", ""))
                store.touch("k")
                self.assertEqual([row["id"] for row in shared_connections(ConnectionStore(path))], [mid(1)])

    def test_object_typed_grant_is_not_revived_by_an_app_load_and_save(self) -> None:
        from app.database.connection_store import ConnectionStore
        from mcp_server import shared_connections
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "connection.json"
            path.write_text(json.dumps({"version": 1, "connections": [
                shared("k", "Keep", 1),
                shared("t", "Typed", 2, type={"host": "db.internal.example"}, mcpLabel="Label")]}))
            self.assertEqual([row["id"] for row in shared_connections(ConnectionStore(path))], [mid(1)])
            store = ConnectionStore(path)
            coerced = store.load()[1]
            self.assertEqual((coerced.mcpAccess, coerced.mcpLabel, coerced.mcpId), ("none", "", ""))
            store.touch("k")
            from contextlib import redirect_stdout
            output = io.StringIO()
            with redirect_stdout(output):
                rows = shared_connections(ConnectionStore(path))
            self.assertEqual([row["id"] for row in rows], [mid(1)])
            self.assertNotIn("db.internal.example", json.dumps(rows) + output.getvalue())

    def test_numeric_id_keeps_its_string_form_across_loads_while_its_grant_is_cleared(self) -> None:
        from app.database.connection_store import ConnectionStore
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "connection.json"
            path.write_text(json.dumps({"version": 1, "connections": [
                shared("x", "Numeric", 1, id=7, mcpLabel="Label")]}))
            store = ConnectionStore(path)
            first = store.load()[0]
            self.assertEqual((first.id, first.mcpAccess, first.mcpLabel, first.mcpId), ("7", "none", "", ""))
            store.touch("7")
            self.assertEqual([c.id for c in ConnectionStore(path).load()], ["7"])
            self.assertEqual([c.id for c in ConnectionStore(path).load()], ["7"])

    def test_non_string_label_falls_back_to_the_neutral_label(self) -> None:
        for label in ({"a": 1}, ["x"], 5, True, None, "\ud800"):
            with self.subTest(label=label):
                rows, _ = self.rows_for(json.dumps({"connections": [shared("a", "A", 1, mcpLabel=label)]}))
                self.assertEqual([row["name"] for row in rows], ["postgresql connection 1"])


if __name__ == "__main__":
    unittest.main()
