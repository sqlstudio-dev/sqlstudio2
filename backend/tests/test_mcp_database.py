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

"""Assistant database tools: access checks, credentials, errors, limits and cancellation."""

import io
import json
import os
import tempfile
import threading
import time
import unittest
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, call, patch

import anyio
import psycopg

from app.database import mcp_secrets
from app.database.connection_store import ConnectionProfile, ConnectionStore, mcp_key_hash
from app.mcp_db.cancel import CancelToken, run_cancellable
from app.mcp_db.engine import McpEngine
from app.mcp_db.errors import UNKNOWN_CONNECTION, McpToolError
from app.mcp_db.limits import BYTE_BUDGET, CELL_CHARS, FETCH_BATCH, FETCH_BYTES, MAX_ROWS, QueryLimits
from app.mcp_db.postgres import PostgresEngine
from app.mcp_db.results import collect_rows, next_fetch_size, resolve_max_rows
from app.mcp_db.service import McpDatabaseService
from app.plugins.loader import PluginRegistry, load_plugins

HOST, USER, DATABASE, PASSWORD = "db.internal.example", "app_user", "secretdb", "s3cret-pw-value"
PROFILE_ID = "internal-id"
GRANT_ID = "0123456789abcdef"


def profile(connection_id: str = PROFILE_ID, **extra: object) -> dict[str, object]:
    return {"id": connection_id, "name": "Reporting", "type": "postgresql", "host": HOST, "port": 5432,
            "username": USER, "database": DATABASE, "assistantAccess": "read", "assistantId": GRANT_ID, **extra}


class StoreCase(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "connection.json"

    def write(self, *profiles: dict[str, object]) -> ConnectionStore:
        self.path.write_text(json.dumps({"version": 1, "connections": list(profiles)}), encoding="utf-8")
        return ConnectionStore(self.path)


class FakeConnection:
    def __init__(self) -> None:
        self.closed = False


class FakePlugin:
    id = "postgresql"
    name = "PostgreSQL"
    aliases = ("postgres",)

    def __init__(self) -> None:
        self.cancelled = threading.Event()
        self.cancel_calls = 0
        self.closed: list[FakeConnection] = []

    def availability(self) -> str | None:
        return None

    def cancel(self, connection: Any, host: str, port: int, username: str, password: str) -> bool:
        self.cancel_calls += 1
        self.cancelled.set()
        return True

    def close(self, connection: FakeConnection) -> None:
        connection.closed = True
        self.closed.append(connection)


class FakeEngine(McpEngine):
    engine_id = "postgresql"
    connection_types = ("postgresql", "postgres")

    def __init__(self) -> None:
        self.passwords: list[str] = []
        self.finished = 0
        self.block_until_cancelled: threading.Event | None = None
        self.connect_error: Exception | None = None
        self.operation_error: Exception | None = None
        self.gate: threading.Event | None = None
        self.running = 0
        self.peak = 0
        self._count_lock = threading.Lock()

    def connect(self, plugin: Any, profile: Any, password: str, limits: QueryLimits) -> FakeConnection:
        self.passwords.append(password)
        if self.connect_error:
            raise self.connect_error
        return FakeConnection()

    def inspect_schema(self, connection: Any, schema: str | None, table: str | None) -> dict[str, Any]:
        return {"schemas": [], "schema_argument": schema, "table_argument": table}

    def run_query(self, plugin: Any, connection: Any, sql: str, max_rows: int, token: CancelToken | None = None) -> dict[str, Any]:
        if self.block_until_cancelled is not None:
            self.block_until_cancelled.wait(10)
            raise RuntimeError("cancelled")
        if self.operation_error:
            raise self.operation_error
        if self.gate is not None:
            with self._count_lock:
                self.running += 1
                self.peak = max(self.peak, self.running)
            try:
                self.gate.wait(10)
            finally:
                with self._count_lock:
                    self.running -= 1
        return {"rows": [[1]], "sql": sql, "max_rows": max_rows}

    def translate_error(self, error: BaseException, cancel_reason: str | None, limits: QueryLimits) -> McpToolError:
        return McpToolError(f"fake error ({cancel_reason})")

    def finish(self, plugin: Any, connection: FakeConnection) -> None:
        self.finished += 1
        plugin.close(connection)


class ServiceCase(StoreCase):
    def service(self, store: ConnectionStore, engine: McpEngine | None = None, plugin: FakePlugin | None = None,
                limits: QueryLimits | None = None, password: str = "") -> McpDatabaseService:
        self.engine = engine or FakeEngine()
        self.plugin = plugin or FakePlugin()
        return McpDatabaseService(store, limits=limits, engines={"postgresql": self.engine}, plugins=PluginRegistry([self.plugin]),
                                  password_source=lambda assistant_id: password)


class AccessTest(ServiceCase):
    def assert_unknown(self, connection_id: Any, store: ConnectionStore) -> None:
        service = self.service(store)
        for call in (lambda: service.run_query(connection_id, "select 1"), lambda: service.inspect_schema(connection_id)):
            with self.assertRaises(McpToolError) as caught:
                call()
            self.assertEqual(str(caught.exception), UNKNOWN_CONNECTION)
        self.assertEqual(self.engine.passwords, [])  # nothing was connected

    def test_missing_unshared_and_invalid_ids_all_give_the_same_error(self) -> None:
        store = self.write(profile("a"), profile("b", assistantAccess="none", assistantId="aaaaaaaaaaaaaaaa"),
                           profile("c", assistantId="not-a-valid-id"), profile("d", assistantId=""))
        for connection_id in ("missing", "b", "c", "d", GRANT_ID, 5, None, [GRANT_ID]):
            with self.subTest(connection_id=connection_id):
                self.assert_unknown(connection_id, store)

    def test_an_id_held_by_two_profiles_is_refused(self) -> None:
        self.assert_unknown("a", self.write(profile("a"), profile("b")))
        self.assert_unknown("a", self.write(profile("a"), profile("a", assistantId="f" * 16)))

    def test_access_is_checked_before_the_arguments(self) -> None:
        service = self.service(self.write(profile()))
        with self.assertRaises(McpToolError) as caught:
            service.run_query("ffffffffffffffff", "")
        self.assertEqual(str(caught.exception), UNKNOWN_CONNECTION)

    def test_a_grant_revoked_between_calls_stops_working(self) -> None:
        store = self.write(profile())
        service = self.service(store)
        self.assertEqual(service.run_query(PROFILE_ID, "select 1")["rows"], [[1]])
        store.set_assistant_access(PROFILE_ID, "none")
        with self.assertRaises(McpToolError) as caught:
            service.run_query(PROFILE_ID, "select 1")
        self.assertEqual(str(caught.exception), UNKNOWN_CONNECTION)

    def test_a_regranted_connection_uses_the_new_grant_for_credentials(self) -> None:
        store = self.write(profile())
        service = self.service(store)
        service._password_source = lambda grant: grant
        service.run_query(PROFILE_ID, "select 1")
        store.set_assistant_access(PROFILE_ID, "read", assistant_id="fedcba9876543210")
        service.run_query(PROFILE_ID, "select 1")
        self.assertEqual(self.engine.passwords, [GRANT_ID, "fedcba9876543210"])

    def run_queued(self, service: McpDatabaseService, while_waiting: Callable[[], None]) -> None:
        service._slots = threading.BoundedSemaphore(1)
        waiting = threading.Event()
        acquire = service._slots.acquire

        def wait_for_slot(timeout: float) -> bool:
            waiting.set()
            return acquire(timeout=timeout)

        with ThreadPoolExecutor(max_workers=1) as pool:
            with service._slots, patch.object(service._slots, "acquire", side_effect=wait_for_slot):
                result = pool.submit(service.run_query, PROFILE_ID, "select 1")
                self.assertTrue(waiting.wait(timeout=5))
                while_waiting()
            result.result(timeout=5)

    def test_a_grant_revoked_while_waiting_for_a_slot_prevents_connecting(self) -> None:
        store = self.write(profile())
        service = self.service(store)

        def revoke() -> None:
            store.set_assistant_access(PROFILE_ID, "none")

        with self.assertRaises(McpToolError) as caught:
            self.run_queued(service, revoke)
        self.assertEqual(str(caught.exception), UNKNOWN_CONNECTION)
        self.assertEqual(self.engine.passwords, [])
        self.assertTrue(service._slots.acquire(blocking=False))
        service._slots.release()

    def test_a_queued_call_uses_the_current_password(self) -> None:
        service = self.service(self.write(profile()), password="old")

        def rotate() -> None:
            service._password_source = lambda assistant_id: "new"

        self.run_queued(service, rotate)
        self.assertEqual(self.engine.passwords, ["new"])

    def test_inputs_are_validated_after_access(self) -> None:
        service = self.service(self.write(profile()))
        for sql in ("", "  \n\t ", None, "x" * 100_001):
            with self.subTest(sql=str(sql)[:10]), self.assertRaises(McpToolError):
                service.run_query(PROFILE_ID, sql)
        for max_rows in (0, -1, True, "5", 2.5):
            with self.subTest(max_rows=max_rows), self.assertRaises(McpToolError):
                service.run_query(PROFILE_ID, "select 1", max_rows)
        with self.assertRaises(McpToolError):
            service.inspect_schema(PROFILE_ID, "", "t")
        self.assertEqual(self.engine.passwords, [])

    def test_max_rows_defaults_and_is_capped(self) -> None:
        service = self.service(self.write(profile()))
        self.assertEqual(service.run_query(PROFILE_ID, "select 1")["max_rows"], 200)
        self.assertEqual(service.run_query(PROFILE_ID, "select 1", 10_000)["max_rows"], MAX_ROWS)
        self.assertEqual(service.run_query(PROFILE_ID, "select 1", 7)["max_rows"], 7)


class UnsupportedEngineTest(ServiceCase):
    def test_other_engines_get_a_clear_error_and_no_connection(self) -> None:
        for connection_type in ("clickhouse", "oracle", "mssql"):
            with self.subTest(type=connection_type):
                service = self.service(self.write(profile(type=connection_type)))
                for call in (service.run_query, service.inspect_schema):
                    with self.assertRaises(McpToolError) as caught:
                        call(PROFILE_ID, "select 1") if call == service.run_query else call(PROFILE_ID)
                    self.assertEqual(str(caught.exception), f"Not supported yet for {connection_type} connections.")
                self.assertEqual(self.engine.passwords, [])

    def test_the_postgres_alias_is_served(self) -> None:
        service = self.service(self.write(profile(type="postgres")))
        self.assertEqual(service.run_query(PROFILE_ID, "select 1")["rows"], [[1]])


class PasswordSourceTest(StoreCase):
    def setUp(self) -> None:
        super().setUp()
        self.entries: dict[tuple[str, str], str] = {}
        self.raises: Exception | None = None

        def get_password(service: str, account: str) -> str | None:
            if self.raises:
                raise self.raises
            return self.entries.get((service, account))

        def set_password(service: str, account: str, password: str) -> None:
            self.entries[(service, account)] = password

        keyring = SimpleNamespace(get_password=get_password, set_password=set_password, get_keyring=object)
        patcher = patch.object(mcp_secrets, "keyring", keyring)
        patcher.start()
        self.addCleanup(patcher.stop)
        environment = patch.dict(os.environ, {}, clear=False)
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop(mcp_secrets.PASSWORD_ENV_PREFIX + GRANT_ID, None)

    def connect_with(self) -> str:
        engine = FakeEngine()
        service = McpDatabaseService(self.write(profile()), engines={"postgresql": engine}, plugins=PluginRegistry([FakePlugin()]))
        service.run_query(PROFILE_ID, "select 1")
        return engine.passwords[-1]

    def test_keychain_wins_over_the_environment(self) -> None:
        mcp_secrets.store_password(GRANT_ID, ConnectionProfile.from_json(profile()), "from-keychain")
        os.environ[mcp_secrets.PASSWORD_ENV_PREFIX + GRANT_ID] = "from-env"
        self.assertEqual(self.connect_with(), "from-keychain")

    def test_keychain_connect_and_cancel_use_the_same_grant_login(self) -> None:
        key, external = "a" * 64, "f" * 16
        store = self.write(profile(assistantUsername="inside", mcpUsername="outside", mcpAccess="read",
                                   mcpId=external, mcpKeys=[mcp_key_hash(PROFILE_ID, key)]))
        engine, plugin = FakeEngine(), FakePlugin()
        service = McpDatabaseService(store, engines={"postgresql": engine}, plugins=PluginRegistry([plugin]))
        for grant, user, client_key in ((GRANT_ID, "inside", None), (external, "outside", key)):
            password = f"password-{user}"
            mcp_secrets.store_password(grant, ConnectionProfile.from_json(profile(username=user)), password)
            token = CancelToken()
            connection = FakeConnection()

            def connect(plugin: FakePlugin, login: ConnectionProfile, secret: str, limits: QueryLimits) -> FakeConnection:
                self.assertEqual((login.username, secret), (user, password))
                token.request("client")
                return connection

            with (patch.object(engine, "connect", side_effect=connect), patch.object(plugin, "cancel") as cancel,
                  self.assertRaisesRegex(McpToolError, "cancelled")):
                service.run_query(grant if client_key else PROFILE_ID, "select 1", token=token, mcp_key=client_key)
            cancel.assert_called_once_with(connection, HOST, 5432, user, password)
            self.assertEqual(store.get(PROFILE_ID).username, USER)

    def test_file_edits_invalidate_both_passwords_before_either_tool_can_connect(self) -> None:
        key, external = "a" * 64, "f" * 16
        original = profile(mcpAccess="read", mcpId=external, mcpKeys=[mcp_key_hash(PROFILE_ID, key)],
                           tls={"caFile": "private-ca"}, parameters={"a": "x", "b": "y"})
        saved = self.write(original).get(PROFILE_ID)
        for grant in (GRANT_ID, external):
            mcp_secrets.store_password(grant, saved, PASSWORD)
            os.environ[mcp_secrets.PASSWORD_ENV_PREFIX + grant] = "unsafe-fallback"
        engine = FakeEngine()
        for field, value in (("id", "copy"), ("type", "postgres"), ("host", "other-host"), ("port", 5433),
                             ("username", "other-user"), ("database", "other-db"), ("tls", None),
                             ("tls", {"caFile": "other-ca"}), ("parameters", {"a": "x", "b": "z"})):
            edited = {**original, field: value}
            store = self.write(edited)
            service = McpDatabaseService(store, engines={"postgresql": engine}, plugins=PluginRegistry([FakePlugin()]))
            # A changed profile ID already invalidates the external client's key.
            callers = [(str(edited["id"]), None)] if field == "id" else [(PROFILE_ID, None), (external, key)]
            for connection_id, client_key in callers:
                for tool in (service.run_query, service.inspect_schema):
                    with (self.subTest(field=field, external=bool(client_key), tool=tool.__name__),
                          self.assertNoLogs(level="WARNING"), self.assertRaisesRegex(McpToolError, "AI agent access") as caught):
                        tool(connection_id, "SELECT 1", mcp_key=client_key)
                    for sensitive in (PASSWORD, HOST, USER, DATABASE, "other-host", "private-ca", "unsafe-fallback"):
                        self.assertNotIn(sensitive, str(caught.exception))
        self.assertEqual(engine.passwords, [])
        renamed = self.write({**original, "name": "New", "parameters": {"b": "y", "a": "x"}}).get(PROFILE_ID)
        self.assertEqual(mcp_secrets.resolve_password(GRANT_ID, renamed), PASSWORD)

    def test_legacy_or_empty_entry_never_falls_back_to_environment_or_passwordless_login(self) -> None:
        for entry in ("", PASSWORD, "v1:bad:secret"):
            self.entries[("SQLStudio2", GRANT_ID)] = entry
            for fallback in ("", "unsafe-fallback"):
                os.environ[mcp_secrets.PASSWORD_ENV_PREFIX + GRANT_ID] = fallback
                with self.assertRaisesRegex(McpToolError, "AI agent access"):
                    self.connect_with()

    def test_environment_is_used_without_a_keychain_entry(self) -> None:
        os.environ[mcp_secrets.PASSWORD_ENV_PREFIX + GRANT_ID] = "from-env"
        self.assertEqual(self.connect_with(), "from-env")

    def test_a_broken_keychain_falls_back_to_the_environment_and_logs_only_the_class(self) -> None:
        self.raises = RuntimeError(f"keychain locked, password={PASSWORD}")
        os.environ[mcp_secrets.PASSWORD_ENV_PREFIX + GRANT_ID] = "from-env"
        with self.assertLogs(mcp_secrets.logger, "WARNING") as logged:
            self.assertEqual(self.connect_with(), "from-env")
        self.assertNotIn(PASSWORD, "\n".join(logged.output))
        self.assertIn("RuntimeError", "\n".join(logged.output))

    def test_no_source_means_a_password_less_login(self) -> None:
        self.assertEqual(self.connect_with(), "")

    def test_the_entry_is_keyed_by_grant_not_by_profile(self) -> None:
        self.entries[("SQLStudio2", "internal-id")] = "wrong"
        os.environ[mcp_secrets.PASSWORD_ENV_PREFIX + "internal-id"] = "wrong"
        self.assertEqual(self.connect_with(), "")


class ErrorMessageTest(ServiceCase):
    """No error text or log line may carry the endpoint, the login or the password."""

    LEAKS = (HOST, "10.1.2.3", "5432", USER, DATABASE, PASSWORD, "postgresql://", "password authentication")

    def real_service(self, plugin_error: BaseException, password: str = PASSWORD) -> McpDatabaseService:
        class Plugin(FakePlugin):
            def connect(self, *args: Any, **kwargs: Any) -> Any:
                raise plugin_error

        return McpDatabaseService(self.write(profile()), engines={"postgresql": PostgresEngine()}, plugins=PluginRegistry([Plugin()]),
                                  password_source=lambda assistant_id: password)

    def fail(self, error: BaseException) -> tuple[str, str]:
        log = io.StringIO()
        with redirect_stderr(log), self.assertRaises(McpToolError) as caught:
            self.real_service(error).run_query(PROFILE_ID, "select 1")
        self.assertIsNone(caught.exception.__cause__)
        self.assertTrue(caught.exception.__suppress_context__)  # the driver's message never reaches a traceback
        return str(caught.exception), log.getvalue()

    def test_connection_failures_are_generic(self) -> None:
        raw = (f'connection failed: connection to server at "{HOST}" (10.1.2.3), port 5432 failed: FATAL:  password '
               f'authentication failed for user "{USER}" (database "{DATABASE}", password {PASSWORD})')
        for error in (psycopg.OperationalError(raw), psycopg.errors.InvalidPassword(raw), psycopg.InterfaceError(raw),
                      RuntimeError(raw), OSError(raw), ValueError(f"postgresql://{USER}:{PASSWORD}@{HOST}/{DATABASE}")):
            with self.subTest(error=type(error).__name__):
                message, log = self.fail(error)
                for leaked in self.LEAKS:
                    self.assertNotIn(leaked, message)
                    self.assertNotIn(leaked, log)
                self.assertIn(type(error).__name__, log)
                self.assertEqual(len(log.splitlines()), 1)

    def test_driver_failure_kinds_map_to_short_messages(self) -> None:
        engine, limits = PostgresEngine(), QueryLimits(30, 35)
        cases = [
            (psycopg.errors.QueryCanceled("x"), None, "exceeded its time limit of 30 s"),
            (RuntimeError("x"), "timeout", "exceeded its time limit of 35 s"),
            (psycopg.errors.QueryCanceled("x"), "client", "was cancelled"),
            (psycopg.errors.ReadOnlySqlTransaction("x"), None, "read-only"),
            (psycopg.errors.InsufficientPrivilege("x"), None, "not allowed"),
            (psycopg.errors.UndefinedTable("x"), None, "(42P01)"),
            (psycopg.errors.DiskFull("x"), None, "The database request failed."),
        ]
        for error, reason, expected in cases:
            with self.subTest(expected=expected):
                self.assertIn(expected, str(engine.translate_error(error, reason, limits)))

    def test_sql_diagnostics_are_kept_short_and_only_for_sql_errors(self) -> None:
        engine = PostgresEngine()
        error = psycopg.errors.UndefinedColumn("x")
        with patch.object(type(error), "diag", SimpleNamespace(message_primary='column "nope" does not exist' + "!" * 500)):
            message = str(engine.translate_error(error, None, QueryLimits()))
        self.assertIn('column "nope" does not exist', message)
        self.assertLess(len(message), 300)


class PostgresRoleCheckTest(unittest.TestCase):
    def setUp(self) -> None:
        self.engine = PostgresEngine()
        self.connection = MagicMock()
        self.check = self.connection.cursor.return_value.__enter__.return_value
        self.plugin = MagicMock()
        self.sql = "SELECT 42"

    def test_only_a_positive_verdict_opens_the_user_cursor_on_the_checked_connection(self) -> None:
        query = MagicMock()
        query.__enter__.return_value.fetchmany.return_value = []
        self.connection.cursor.side_effect = [self.connection.cursor.return_value, query]
        self.check.fetchall.return_value = [("ok",)]
        self.engine.run_query(self.plugin, self.connection, self.sql, 1)
        self.check.execute.assert_called_once()
        self.assertIn("name", self.connection.cursor.call_args.kwargs)
        query.__enter__.return_value.execute.assert_called_once_with(self.sql)

    def test_refusals_and_unexpected_catalog_results_stop_before_user_sql(self) -> None:
        for rows, reason in (([("privileged",)], "elevated privileges"), ([("write",)], "modify data"),
                             ([("dblink",)], "dblink"), ([], "Cannot verify"), ([(None,)], "Cannot verify"),
                             ([(HOST,)], "Cannot verify"), ([("ok", True)], "Cannot verify"),
                             ([["ok"]], "Cannot verify"), ([("ok",), ("write",)], "Cannot verify")):
            with self.subTest(rows=rows):
                self.connection.reset_mock()
                self.check.fetchall.return_value = rows
                with self.assertRaisesRegex(McpToolError, reason) as caught:
                    self.engine.run_query(self.plugin, self.connection, self.sql, 1)
                self.assertIn("Set a read-only database user in AI agent access", str(caught.exception))
                self.assertNotIn(HOST, str(caught.exception))
                self.connection.cursor.assert_called_once_with()
                self.check.execute.assert_called_once()
                self.assertNotIn(self.sql, self.check.execute.call_args.args[0])

    def test_failed_check_hides_diagnostics_and_does_not_disable_inspection(self) -> None:
        self.check.execute.side_effect = psycopg.errors.UndefinedTable(HOST)
        with self.assertLogs("app.mcp_db.postgres", "WARNING") as logs, self.assertRaisesRegex(McpToolError, "Cannot verify") as caught:
            self.engine.run_query(self.plugin, self.connection, self.sql, 1)
        self.assertNotIn(HOST, str(caught.exception))
        self.assertEqual(len(logs.output), 1)
        self.assertIn("UndefinedTable", logs.output[0])
        self.assertNotIn(HOST, logs.output[0])
        self.connection.cursor.assert_called_once_with()
        self.check.execute.side_effect = None
        self.check.fetchall.return_value = [("public", "orders", "r", None)]
        self.assertEqual(self.engine.inspect_schema(self.connection, None, None)["object_count"], 1)

    def test_cancel_during_verification_or_server_timeout_stops_before_execution(self) -> None:
        token = CancelToken()
        self.check.execute.side_effect = lambda _: token.request("client")
        self.check.fetchall.return_value = [("ok",)]
        with self.assertRaisesRegex(McpToolError, "cancelled"):
            self.engine.run_query(self.plugin, self.connection, self.sql, 1, token)
        self.check.execute.assert_called_once()
        self.connection.reset_mock()
        self.check.execute.side_effect = psycopg.errors.QueryCanceled()
        with self.assertNoLogs("app.mcp_db.postgres"), self.assertRaises(psycopg.errors.QueryCanceled):
            self.engine.run_query(self.plugin, self.connection, self.sql, 1)
        self.connection.cursor.assert_called_once_with()

    def test_driver_error_during_pending_cancel_reaches_the_cancellation_handler(self) -> None:
        token = CancelToken()
        self.check.execute.side_effect = lambda _: token.request("client")
        self.check.fetchall.side_effect = psycopg.OperationalError(HOST)
        with self.assertNoLogs("app.mcp_db.postgres"), self.assertRaises(psycopg.OperationalError):
            self.engine.run_query(self.plugin, self.connection, self.sql, 1, token)
        self.connection.cursor.assert_called_once_with()


class PostgresConnectTest(StoreCase):
    def connect(self, **extra: object) -> tuple[dict[str, Any], SimpleNamespace]:
        plugin = load_plugins(only={"postgresql_connector.py"}).for_type("postgresql")
        captured: dict[str, Any] = {}
        connection = SimpleNamespace(autocommit=True, read_only=None)

        def fake_connect(*args: Any, **kwargs: Any) -> SimpleNamespace:
            captured["args"], captured["kwargs"] = args, kwargs
            return connection

        parsed = ConnectionStore(self.path)
        self.write(profile(**extra))
        loaded = parsed.load()[0]
        with patch.object(plugin, "connect", fake_connect):
            PostgresEngine().connect(plugin, loaded, PASSWORD, QueryLimits(12.5, 20))
        return captured, connection

    def test_the_session_is_read_only_time_limited_and_named(self) -> None:
        captured, connection = self.connect()
        self.assertEqual(captured["args"], (HOST, 5432, USER, PASSWORD, DATABASE))
        self.assertEqual(captured["kwargs"]["options"], "-c default_transaction_read_only=on -c statement_timeout=12500")
        self.assertEqual(captured["kwargs"]["application_name"], "sqlstudio2-mcp")
        self.assertFalse(connection.autocommit)
        self.assertTrue(connection.read_only)

    def test_profile_parameters_are_kept_but_the_application_name_is_ours(self) -> None:
        captured, _ = self.connect(parameters={"application_name": "mine", "connect_timeout": "3"})
        self.assertEqual(captured["kwargs"]["application_name"], "sqlstudio2-mcp")
        self.assertEqual(captured["kwargs"]["connect_timeout"], 3)


class ResultLimitsTest(unittest.TestCase):
    @staticmethod
    def source(rows: list[list[Any]]) -> tuple[Any, list[int]]:
        position, calls = 0, []

        def fetchmany(size: int) -> list[list[Any]]:
            nonlocal position
            calls.append(size)
            batch = rows[position:position + size]
            position += len(batch)
            return batch

        return fetchmany, calls

    def test_max_rows_validation(self) -> None:
        self.assertEqual(resolve_max_rows(None), 200)
        self.assertEqual(resolve_max_rows(1), 1)
        self.assertEqual(resolve_max_rows(MAX_ROWS), MAX_ROWS)
        self.assertEqual(resolve_max_rows(MAX_ROWS + 1), MAX_ROWS)
        for bad in (0, -5, True, "3", 1.5):
            with self.subTest(bad=bad), self.assertRaises(McpToolError):
                resolve_max_rows(bad)

    def test_row_limit_stops_after_one_extra_row_and_never_drains(self) -> None:
        fetchmany, calls = self.source([[n] for n in range(100_000)])
        result = collect_rows(fetchmany, 300)
        self.assertEqual((result["row_count"], result["truncated"], result["truncated_reason"]), (300, True, "rows"))
        self.assertEqual(sum(calls), 301)
        self.assertEqual((calls[0], max(calls)), (1, FETCH_BATCH))

    def test_a_thousand_tiny_rows_need_at_most_forty_fetches(self) -> None:
        rows = [[n] for n in range(1000)]
        fetchmany, calls = self.source(rows)
        result = collect_rows(fetchmany, 1000)
        self.assertEqual(result["rows"], rows)
        self.assertFalse(result["truncated"])
        self.assertLessEqual(len(calls), 40)

    def test_a_result_that_fits_is_not_truncated(self) -> None:
        fetchmany, _ = self.source([[1], [2], [3]])
        result = collect_rows(fetchmany, 3)
        self.assertEqual(result, {"rows": [[1], [2], [3]], "row_count": 3, "truncated": False})
        self.assertEqual(collect_rows(self.source([])[0], 5), {"rows": [], "row_count": 0, "truncated": False})

    def test_byte_budget_stops_before_the_row_that_does_not_fit(self) -> None:
        wide = [["x" * 1000] * 60 for _ in range(50)]  # about 60 KB per row
        fetchmany, calls = self.source(wide)
        result = collect_rows(fetchmany, 1000)
        self.assertEqual((result["truncated"], result["truncated_reason"]), (True, "bytes"))
        self.assertEqual(result["row_count"], 4)
        self.assertLessEqual(len(json.dumps(result["rows"]).encode()), BYTE_BUDGET)
        self.assertEqual(sum(calls), 5)  # the other 45 rows stay on the server

    def test_fetch_sizes_shrink_after_large_rows_and_bound_memory(self) -> None:
        large = 30_000  # bytes per row as received; the cell is shown as a few dozen bytes
        fetchmany, calls = self.source([[b"\x00" * large] for _ in range(60)])
        result = collect_rows(fetchmany, 50)
        self.assertEqual((result["row_count"], result["truncated_reason"]), (50, "rows"))
        self.assertEqual(calls[0], 1)
        self.assertEqual(set(calls[1:-1]), {FETCH_BYTES // large})
        self.assertLessEqual(max(calls[1:]) * large, FETCH_BYTES)

    def test_large_rows_after_small_ones_bound_all_later_fetches(self) -> None:
        small = [["x"]] * 4
        large = [["z" * 65_536]]
        fetchmany, calls = self.source(small + large * FETCH_BATCH + small + large * 200)
        result = collect_rows(fetchmany, 200)
        self.assertEqual(result["truncated_reason"], "bytes")
        self.assertEqual(result["row_count"], 8 + result["cells_truncated"])
        self.assertEqual(calls[0], 1)
        self.assertLessEqual(max(calls), 32)
        self.assertEqual(set(calls[2:]), {1})  # even after the second run of small rows

    def test_a_row_larger_than_the_fetch_budget_is_fetched_alone(self) -> None:
        fetchmany, calls = self.source([["z" * 3_000_000] for _ in range(10)])
        result = collect_rows(fetchmany, 8)
        self.assertEqual((result["row_count"], result["cells_truncated"]), (8, 8))
        self.assertEqual(set(calls), {1})

    def test_next_fetch_size_follows_row_size_and_remaining_budget(self) -> None:
        wanted = 1000
        sizes = [next_fetch_size(wanted, BYTE_BUDGET, 100, received) for received in (100, 1000, 10_000, 100_000, 1_000_000, 10_000_000)]
        self.assertEqual(sizes[0], FETCH_BATCH)
        self.assertEqual(sizes, sorted(sizes, reverse=True))
        self.assertEqual(sizes[-1], 1)
        self.assertEqual(next_fetch_size(wanted, 0, 500, 500), 1)  # budget used up: only the row that proves the cut
        self.assertEqual(next_fetch_size(wanted, 1000, 500, 500), 3)
        self.assertEqual(next_fetch_size(2, BYTE_BUDGET, 10, 10), 2)  # never more than the rows still wanted
        self.assertEqual(next_fetch_size(wanted, BYTE_BUDGET, 0, 0), 1)

    def test_long_text_is_cut_with_a_marker_and_counted(self) -> None:
        result = collect_rows(self.source([["y" * (CELL_CHARS + 500), "short"]])[0], 10)
        cell = result["rows"][0][0]
        self.assertTrue(cell.startswith("y" * CELL_CHARS + "…"))
        self.assertIn(f"{CELL_CHARS + 500} characters in total", cell)
        self.assertEqual(result["rows"][0][1], "short")
        self.assertEqual(result["cells_truncated"], 1)
        self.assertFalse(result["truncated"])

    def test_cells_are_typed_json(self) -> None:
        moment = datetime(2026, 12, 17, 8, 30, tzinfo=timezone.utc)
        row = [None, True, 7, 2**60, 1.5, float("inf"), Decimal("10.50"), moment, b"\x00\x01", {"a": [1, "é"]}, [1, 2]]
        result = collect_rows(self.source([row])[0], 10)
        self.assertEqual(result["rows"][0], [None, True, 7, str(2**60), 1.5, "inf", "10.50", moment.isoformat(),
                                             {"binary": True, "size": 2}, '{"a": [1, "é"]}', "[1, 2]"])
        json.dumps(result)


class CancellationTest(ServiceCase):
    def test_watchdog_retries_failed_revoke_cancel_at_original_deadline(self) -> None:
        store = self.write(profile())
        service = self.service(store, limits=QueryLimits(watchdog_seconds=10))
        token = CancelToken()
        retried = threading.Event()

        def query(*args: object) -> dict[str, object]:
            store.set_assistant_access(PROFILE_ID, "none")
            retried.wait(2)
            return {"rows": []}

        def cancel(*args: object) -> bool:
            if clock.monotonic.return_value == 0:
                # The first driver cancel fails after consuming the entire time budget.
                clock.monotonic.return_value = 10
                return False
            retried.set()
            return True

        with (patch("app.mcp_db.service.time") as clock,
              patch.object(self.engine, "run_query", side_effect=query),
              patch.object(self.plugin, "cancel", side_effect=cancel),
              patch.object(token, "request", wraps=token.request) as request):
            clock.monotonic.return_value = 0
            with self.assertRaisesRegex(McpToolError, r"fake error \(client\)"):
                service.run_query(PROFILE_ID, "select 1", token=token)
            self.assertEqual(request.call_args_list, [call("client"), call("timeout")])
            self.assertTrue(retried.is_set())

    def test_the_watchdog_cancels_a_call_that_runs_too_long_and_cleans_up(self) -> None:
        engine = FakeEngine()
        plugin = FakePlugin()
        engine.block_until_cancelled = plugin.cancelled
        service = self.service(self.write(profile()), engine, plugin, QueryLimits(30, 0.2))
        started = time.monotonic()
        with self.assertRaises(McpToolError) as caught:
            service.run_query(PROFILE_ID, "select pg_sleep(60)")
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(str(caught.exception), "fake error (timeout)")
        self.assertEqual(plugin.cancel_calls, 1)
        self.assertEqual((engine.finished, [c.closed for c in plugin.closed]), (1, [True]))

    def test_parallel_calls_share_a_few_database_slots(self) -> None:
        engine = FakeEngine()
        engine.gate = threading.Event()
        service = self.service(self.write(profile()), engine, limits=QueryLimits(30, 20))
        service._slots = threading.BoundedSemaphore(2)
        results: list[dict[str, Any]] = []
        threads = [threading.Thread(target=lambda: results.append(service.run_query(PROFILE_ID, "select 1"))) for _ in range(6)]
        for thread in threads:
            thread.start()
        deadline = time.monotonic() + 5
        while engine.running < 2 and time.monotonic() < deadline:
            time.sleep(0.01)
        time.sleep(0.2)  # the other four had time to start; none may have got in
        self.assertEqual((engine.running, engine.peak), (2, 2))
        engine.gate.set()
        for thread in threads:
            thread.join(10)
        self.assertEqual((len(results), engine.peak, engine.finished), (6, 2, 6))

    def test_a_call_that_finds_no_free_slot_gives_up_with_a_clear_error(self) -> None:
        service = self.service(self.write(profile()), limits=QueryLimits(30, 0.5))
        service._slots = threading.BoundedSemaphore(1)
        started = time.monotonic()
        with service._slots, self.assertRaisesRegex(McpToolError, "Too many database calls"):
            service.run_query(PROFILE_ID, "select 2")
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(self.engine.passwords, [])
        self.assertEqual(service.run_query(PROFILE_ID, "select 3")["sql"], "select 3")  # the slot is free again

    def test_a_call_cancelled_while_it_waits_for_a_slot_leaves_at_once(self) -> None:
        engine = FakeEngine()
        engine.gate = threading.Event()
        service = self.service(self.write(profile()), engine, limits=QueryLimits(30, 20))
        service._slots = threading.BoundedSemaphore(1)
        holder = threading.Thread(target=lambda: service.run_query(PROFILE_ID, "select 1"))
        holder.start()
        while engine.running < 1:
            time.sleep(0.01)
        token = CancelToken()
        threading.Timer(0.2, token.request, args=("client",)).start()
        started = time.monotonic()
        with self.assertRaisesRegex(McpToolError, "cancelled"):
            service.run_query(PROFILE_ID, "select 2", None, token)
        self.assertLess(time.monotonic() - started, 3)
        engine.gate.set()
        holder.join(10)
        self.assertEqual(len(engine.passwords), 1)

    def test_a_finished_call_leaves_no_watchdog_behind(self) -> None:
        service = self.service(self.write(profile()), limits=QueryLimits(30, 0.2))
        service.run_query(PROFILE_ID, "select 1")
        time.sleep(0.5)
        self.assertEqual(self.plugin.cancel_calls, 0)
        self.assertEqual(self.engine.finished, 1)

    def test_the_connection_is_closed_when_the_work_fails(self) -> None:
        engine = FakeEngine()
        engine.operation_error = RuntimeError("boom")
        service = self.service(self.write(profile()), engine)
        with self.assertRaises(McpToolError):
            service.run_query(PROFILE_ID, "select 1")
        self.assertEqual((engine.finished, self.plugin.closed[0].closed), (1, True))

    def test_a_failed_connect_has_nothing_to_close(self) -> None:
        engine = FakeEngine()
        engine.connect_error = RuntimeError("down")
        service = self.service(self.write(profile()), engine)
        with self.assertRaises(McpToolError):
            service.run_query(PROFILE_ID, "select 1")
        self.assertEqual((engine.finished, self.plugin.closed), (0, []))

    def test_cancellation_at_slot_acquisition_releases_the_slot_without_connecting(self) -> None:
        token = CancelToken()
        service = self.service(self.write(profile()))
        service._slots = threading.BoundedSemaphore(1)
        acquire = service._slots.acquire

        def cancel_on_acquire(timeout: float) -> bool:
            token.request("client")
            return acquire(timeout=timeout)

        with patch.object(service._slots, "acquire", side_effect=cancel_on_acquire), self.assertRaisesRegex(McpToolError, "cancelled"):
            service.inspect_schema(PROFILE_ID, token=token)
        self.assertEqual(self.engine.passwords, [])
        self.assertTrue(service._slots.acquire(blocking=False))
        service._slots.release()

    def test_a_cancel_requested_during_connect_still_cancels(self) -> None:
        token = CancelToken()
        service = self.service(self.write(profile()))

        def connect(plugin: Any, profile: Any, password: str, limits: QueryLimits) -> FakeConnection:
            token.request("client")
            return FakeConnection()

        with patch.object(self.engine, "connect", side_effect=connect), self.assertRaises(McpToolError):
            service.run_query(PROFILE_ID, "select 1", token=token)
        self.assertEqual((self.plugin.cancel_calls, self.engine.finished), (1, 1))

    def test_token_runs_the_cancel_once_attached_and_keeps_the_first_reason(self) -> None:
        calls: list[int] = []
        token = CancelToken()
        token.attach(lambda: calls.append(1))
        token.request("timeout")
        token.request("client")
        self.assertEqual(token.reason, "timeout")
        token.detach()
        token.request("client")  # after the work ended: nothing to cancel, no error
        self.assertEqual(len(calls), 2)

    def test_a_failing_driver_cancel_is_swallowed(self) -> None:
        token = CancelToken()

        def broken() -> None:
            raise RuntimeError("connection already closed")

        token.attach(broken)
        token.request("client")

    def test_a_request_cancellation_cancels_the_database_work(self) -> None:
        finished = threading.Event()
        seen: list[str | None] = []

        def work(token: CancelToken) -> str:
            while token.reason is None:
                time.sleep(0.01)
            seen.append(token.reason)
            finished.set()
            return "done"

        async def main() -> None:
            with anyio.move_on_after(0.3):
                await run_cancellable(work)
            await anyio.to_thread.run_sync(finished.wait, 5)

        anyio.run(main)
        self.assertEqual(seen, ["client"])


if __name__ == "__main__":
    unittest.main()
