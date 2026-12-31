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

"""What an engine must provide to serve the assistant database tools. One subclass per supported connector."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable
from functools import partial
from typing import Any

from app.database.connection_store import ConnectionProfile
from app.mcp_db.cancel import CancelToken
from app.mcp_db.errors import McpToolError
from app.mcp_db.limits import QueryLimits
from app.plugins.base import ConnectorPlugin


class McpEngine(ABC):
    engine_id: str
    connection_types: tuple[str, ...]

    @abstractmethod
    def connect(self, plugin: ConnectorPlugin, profile: ConnectionProfile, password: str, limits: QueryLimits) -> Any:
        """Open a connection whose session the database itself keeps read-only and time-limited."""

    def use_schema(self, connection: Any, schema: str) -> None:
        """Make unqualified names resolve in the tab's default schema, on engines where the tab can select one.

        The default does nothing. PostgreSQL tabs cannot select a schema (the tab reports its database name), and SQLite and
        DuckDB calls open the file fresh."""

    @abstractmethod
    def inspect_schema(self, connection: Any, schema: str | None, table: str | None) -> dict[str, Any]:
        """Bounded catalog data: tables of every (or one) schema, or the columns and primary key of one table."""

    @abstractmethod
    def run_query(self, plugin: ConnectorPlugin, connection: Any, sql: str, max_rows: int,
                  token: CancelToken | None = None) -> dict[str, Any]:
        """Run one read-only statement and return a bounded ``{columns, rows, row_count, truncated, ...}`` result."""

    @abstractmethod
    def translate_error(self, error: BaseException, cancel_reason: str | None, limits: QueryLimits) -> McpToolError:
        """A short message for a driver failure that leaves out everything about the endpoint and the login."""

    def cancel_action(self, plugin: ConnectorPlugin, connection: Any, profile: ConnectionProfile, password: str) -> Callable[[], object]:
        """What stops the statement running on ``connection``; called from another thread, possibly after the call ended."""
        return partial(plugin.cancel, connection, profile.host, profile.port, profile.username, password)

    def log_label(self, error: BaseException) -> str:
        """What the log says about a driver failure: class name and SQLSTATE, never the message."""
        return f"{type(error).__name__}, {getattr(error, 'sqlstate', None)}"

    def finish(self, plugin: ConnectorPlugin, connection: Any) -> None:
        """End the work: roll back what the session may still hold, then close it. Never raises."""
        plugin.close(connection)


class UnsupportedEngineError(McpToolError):
    def __init__(self, connection_type: str) -> None:
        super().__init__(f"Not supported yet for {connection_type[:40]} connections.")
