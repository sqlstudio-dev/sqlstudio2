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

"""The ``inspect_schema`` and ``run_query`` tools: access check, credentials, one connection per call, limits, cleanup."""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable, Mapping
from typing import Any

from app.database.connection_store import ConnectionProfile, ConnectionStore
from app.database.mcp_secrets import PasswordBindingError, resolve_password
from app.mcp_db.access import find_configured_profile, find_live_shared_profile, sharing_problem
from app.mcp_db.cancel import CancelToken
from app.mcp_db.engine import McpEngine, UnsupportedEngineError
from app.mcp_db.errors import McpToolError, UnknownConnectionError
from app.mcp_db.limits import MAX_CONCURRENT_CALLS, MAX_SQL_CHARS, QueryLimits
from app.mcp_db.duckdb import DuckDbEngine
from app.mcp_db.mysql import MariaDbEngine, MySqlEngine
from app.mcp_db.postgres import PostgresEngine
from app.mcp_db.results import resolve_max_rows
from app.mcp_db.sqlite import SqliteEngine
from app.plugins.base import ConnectorPlugin
from app.plugins.loader import PluginRegistry

logger = logging.getLogger(__name__)
SLOT_POLL_SECONDS = 0.1


def default_engines() -> dict[str, McpEngine]:
    """Engines by connector plugin id. Add another engine here when it exists."""
    engines = (PostgresEngine(), MySqlEngine(), MariaDbEngine(), SqliteEngine(), DuckDbEngine())
    return {engine.engine_id: engine for engine in engines}


class McpDatabaseService:
    def __init__(self, store: ConnectionStore, *, plugins: PluginRegistry, limits: QueryLimits | None = None,
                 engines: Mapping[str, McpEngine] | None = None, password_source: Callable[[str], str] | None = None,
                 max_concurrent_calls: int = MAX_CONCURRENT_CALLS) -> None:
        self._store = store
        self.limits = limits or QueryLimits()
        self._engines = dict(engines if engines is not None else default_engines())
        self._plugins = plugins
        # Held by a worker thread from connect to close, so a cancelled call whose thread still unwinds keeps its slot.
        self._slots = threading.BoundedSemaphore(max_concurrent_calls)
        self._password_source = password_source

    def inspect_schema(self, connection_id: str, schema: str | None = None, table: str | None = None,
                       token: CancelToken | None = None, *, approved_grant: str | None = None,
                       default_schema: str | None = None, mcp_key: str | None = None) -> dict[str, Any]:
        def operation(engine: McpEngine, plugin: ConnectorPlugin, connection: Any) -> dict[str, Any]:
            return engine.inspect_schema(connection, schema, table)

        return self._execute("inspect_schema", connection_id, token, operation,
                             lambda: self._check_names(schema, table, default_schema), approved_grant, default_schema, mcp_key)

    def run_query(self, connection_id: str, sql: str, max_rows: int | None = None, token: CancelToken | None = None, *,
                  approved_grant: str | None = None, default_schema: str | None = None, mcp_key: str | None = None) -> dict[str, Any]:
        token = token or CancelToken()
        limit = 0

        def validate() -> None:
            nonlocal limit
            if not isinstance(sql, str) or not sql.strip():
                raise McpToolError("sql must not be empty.")
            if len(sql) > MAX_SQL_CHARS:
                raise McpToolError(f"sql is longer than {MAX_SQL_CHARS} characters.")
            limit = resolve_max_rows(max_rows)
            self._check_names(default_schema)

        def operation(engine: McpEngine, plugin: ConnectorPlugin, connection: Any) -> dict[str, Any]:
            return engine.run_query(plugin, connection, sql, limit, token)

        return self._execute("run_query", connection_id, token, operation, validate, approved_grant, default_schema, mcp_key)

    @staticmethod
    def _check_names(*names: str | None) -> None:
        for value in names:
            if value is not None and (not isinstance(value, str) or not value or len(value) > 256):
                raise McpToolError("schema and table must be non-empty names.")

    def _execute(self, tool: str, connection_id: str, token: CancelToken | None, operation: Callable[[McpEngine, ConnectorPlugin, Any], dict[str, Any]],
                 validate: Callable[[], None], approved_grant: str | None, default_schema: str | None, mcp_key: str | None) -> dict[str, Any]:
        external = mcp_key is not None  # an external client brings the key of its configuration, the page none

        def find_profile() -> ConnectionProfile:
            if mcp_key is not None:
                return find_configured_profile(self._store, mcp_key, connection_id)
            return find_live_shared_profile(self._store, connection_id)

        # The grant is checked before anything else, so every refusal of an unusable id looks the same.
        profile = find_profile()
        login = profile.for_grant(external=external)
        grant_id = profile.mcpId if external else profile.assistantId
        if approved_grant is not None and approved_grant != grant_id:
            raise UnknownConnectionError()  # the user allowed reads for an earlier grant of this connection

        def check_grant() -> None:
            current = find_profile()
            current_grant = current.mcpId if external else current.assistantId
            if (current_grant != grant_id or current.id != profile.id or not current.same_endpoint(profile)
                    or current.for_grant(external=external).username != login.username):
                raise UnknownConnectionError()

        validate()
        token = token or CancelToken()
        self._acquire_slot(token)
        try:
            token.raise_if_cancelled()
            # Sharing, connection settings and credentials can all change while a call is queued.
            with self._store.mcp_lock:
                check_grant()
            if problem := sharing_problem(profile):
                raise McpToolError(problem)
            engine, plugin = self._engine_for(profile)
            token.raise_if_cancelled()
            try:
                password = (resolve_password(grant_id, login) if self._password_source is None
                            else self._password_source(grant_id))
            except PasswordBindingError as error:
                raise McpToolError(str(error)) from None
            with self._store.mcp_lock:
                check_grant()
            token.raise_if_cancelled()
            result = self._run_on_connection(tool, login, engine, plugin, password, token, operation, default_schema, grant_id, mcp_key)
            # A revoke can race even successful completion, including connection cleanup.
            check_grant()
            return result
        finally:
            self._slots.release()
            # A watchdog cancel can outlast the connection. Keep the external worker
            # occupied until it ends, without holding a shared database slot.
            if external and token.watchdog is not None:
                token.watchdog.join()

    def _acquire_slot(self, token: CancelToken) -> None:
        """Wait for a free database slot, at most one watchdog period: a burst of parallel calls queues instead of opening a
        session each. A call cancelled while it waits gives up at once."""
        deadline = time.monotonic() + self.limits.watchdog_seconds
        while not self._slots.acquire(timeout=SLOT_POLL_SECONDS):
            token.raise_if_cancelled()
            if time.monotonic() >= deadline:
                raise McpToolError("Too many database calls are running at once. Wait for them to finish and try again.")

    def _run_on_connection(self, tool: str, profile: ConnectionProfile, engine: McpEngine, plugin: ConnectorPlugin, password: str,
                           token: CancelToken, operation: Callable[[McpEngine, ConnectorPlugin, Any], dict[str, Any]],
                           default_schema: str | None, grant_id: str, mcp_key: str | None) -> dict[str, Any]:
        changed = self._store.grants_changed
        finished = False

        def stopped() -> bool:
            if finished:
                return True
            current = self._store.get(profile.id)
            return (current is None or grant_id not in (current.mcpId, current.assistantId)
                    or (mcp_key is not None and not current.accepts_mcp_key(mcp_key)))

        def watch() -> None:
            deadline = time.monotonic() + self.limits.watchdog_seconds
            with changed:
                revoked = changed.wait_for(stopped, deadline - time.monotonic())
                if finished:
                    return
            # Driver cancellation can block or fail. Keep it outside both locks and
            # retry at the original deadline if the revoked call is still running.
            if revoked:
                token.request("client")
                with changed:
                    if changed.wait_for(lambda: finished, deadline - time.monotonic()):
                        return
            token.request("timeout")

        watchdog = threading.Thread(target=watch, daemon=True)
        connection: Any = None
        try:
            watchdog.start()
            token.watchdog = watchdog
            connection = engine.connect(plugin, profile, password, self.limits)
            token.attach(engine.cancel_action(plugin, connection, profile, password))
            token.raise_if_cancelled()
            if default_schema is not None:
                engine.use_schema(connection, default_schema)
                token.raise_if_cancelled()
            result = operation(engine, plugin, connection)
            # A cancelled statement can still end normally (MySQL's SLEEP() returns 1 when killed); that result is not valid.
            if token.reason is not None:
                raise engine.translate_error(RuntimeError("cancelled"), token.reason, self.limits)
            return result
        except McpToolError:
            raise
        except Exception as error:
            # Class name only: driver messages quote the host, the user and the database.
            logger.warning("Assistant %s failed (%s).", tool, engine.log_label(error))
            raise engine.translate_error(error, token.reason, self.limits) from None
        finally:
            with changed:
                finished = True
                changed.notify_all()
            token.detach()
            if connection is not None:
                engine.finish(plugin, connection)

    def _engine_for(self, profile: ConnectionProfile) -> tuple[McpEngine, ConnectorPlugin]:
        engine = next((e for e in self._engines.values() if profile.type.lower() in e.connection_types), None)
        if engine is None:
            raise UnsupportedEngineError(profile.type)
        plugin = self._plugins.for_type(profile.type)
        if plugin is None:
            raise UnsupportedEngineError(profile.type)
        if plugin.availability() is not None:
            raise McpToolError(f"The {plugin.name} driver is not installed on this machine.")
        return engine, plugin
