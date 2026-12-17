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

import sys
import threading
from collections.abc import Callable, Mapping
from functools import partial
from typing import Any

from app.database.connection_store import ConnectionProfile, ConnectionStore
from app.database.mcp_secrets import resolve_password
from app.mcp_db.access import find_shared_profile
from app.mcp_db.cancel import CancelToken
from app.mcp_db.engine import McpEngine, UnsupportedEngineError
from app.mcp_db.errors import McpToolError
from app.mcp_db.limits import MAX_SQL_CHARS, QueryLimits
from app.mcp_db.postgres import PostgresEngine
from app.mcp_db.results import resolve_max_rows
from app.plugins.base import ConnectorPlugin
from app.plugins.loader import PluginRegistry, load_plugins


def default_engines() -> dict[str, McpEngine]:
    """Engines by connector plugin id. Add MySQL, SQLite or DuckDB here when their engine exists."""
    return {engine.engine_id: engine for engine in (PostgresEngine(),)}


class McpDatabaseService:
    def __init__(self, store: ConnectionStore, *, limits: QueryLimits | None = None, engines: Mapping[str, McpEngine] | None = None,
                 plugins: PluginRegistry | None = None, password_source: Callable[[str], str] = resolve_password) -> None:
        self._store = store
        self.limits = limits or QueryLimits()
        self._engines = dict(engines if engines is not None else default_engines())
        self._plugins = plugins
        self._loaded: dict[str, PluginRegistry] = {}
        self._password_source = password_source

    def inspect_schema(self, connection_id: str, schema: str | None = None, table: str | None = None,
                       token: CancelToken | None = None) -> dict[str, Any]:
        def operation(engine: McpEngine, plugin: ConnectorPlugin, connection: Any) -> dict[str, Any]:
            return engine.inspect_schema(connection, schema, table)

        return self._execute("inspect_schema", connection_id, token, operation, lambda: self._check_names(schema, table))

    def run_query(self, connection_id: str, sql: str, max_rows: int | None = None, token: CancelToken | None = None) -> dict[str, Any]:
        limit = 0

        def validate() -> None:
            nonlocal limit
            if not isinstance(sql, str) or not sql.strip():
                raise McpToolError("sql must not be empty.")
            if len(sql) > MAX_SQL_CHARS:
                raise McpToolError(f"sql is longer than {MAX_SQL_CHARS} characters.")
            limit = resolve_max_rows(max_rows)

        def operation(engine: McpEngine, plugin: ConnectorPlugin, connection: Any) -> dict[str, Any]:
            return engine.run_query(plugin, connection, sql, limit)

        return self._execute("run_query", connection_id, token, operation, validate)

    @staticmethod
    def _check_names(schema: str | None, table: str | None) -> None:
        for value in (schema, table):
            if value is not None and (not isinstance(value, str) or not value or len(value) > 256):
                raise McpToolError("schema and table must be non-empty names.")

    def _execute(self, tool: str, connection_id: str, token: CancelToken | None, operation: Callable[[McpEngine, ConnectorPlugin, Any], dict[str, Any]],
                 validate: Callable[[], None]) -> dict[str, Any]:
        # The grant is checked before anything else, so every refusal of an unusable id looks the same.
        profile = find_shared_profile(self._store, connection_id)
        validate()
        engine, plugin = self._engine_for(profile)
        token = token or CancelToken()
        password = self._password_source(profile.mcpId)
        watchdog = threading.Timer(self.limits.watchdog_seconds, token.request, args=("timeout",))
        watchdog.daemon = True
        connection: Any = None
        try:
            watchdog.start()
            connection = engine.connect(plugin, profile, password, self.limits)
            token.attach(partial(plugin.cancel, connection, profile.host, profile.port, profile.username, password))
            token.raise_if_cancelled()
            return operation(engine, plugin, connection)
        except McpToolError:
            raise
        except Exception as error:
            # Class name only: driver messages quote the host, the user and the database.
            print(f"sqlstudio2-mcp: {tool} failed ({type(error).__name__}, {getattr(error, 'sqlstate', None)}).", file=sys.stderr)
            raise engine.translate_error(error, token.reason, self.limits) from None
        finally:
            watchdog.cancel()
            token.detach()
            if connection is not None:
                engine.finish(plugin, connection)

    def _engine_for(self, profile: ConnectionProfile) -> tuple[McpEngine, ConnectorPlugin]:
        engine = next((e for e in self._engines.values() if profile.type.lower() in e.connection_types), None)
        if engine is None:
            raise UnsupportedEngineError(profile.type)
        registry = self._plugins or self._loaded.get(engine.engine_id)
        if registry is None:
            registry = self._loaded[engine.engine_id] = load_plugins(only={engine.plugin_file})
        plugin = registry.for_type(profile.type)
        if plugin is None:
            raise UnsupportedEngineError(profile.type)
        if plugin.availability() is not None:
            raise McpToolError(f"The {plugin.name} driver is not installed on this machine.")
        return engine, plugin
