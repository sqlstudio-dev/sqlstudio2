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

"""Local stdio MCP server (``python -I backend/mcp_server.py``) that works without the desktop app.

stdout belongs to the MCP protocol; diagnostics go to stderr. Tools: ``list_connections``, and ``inspect_schema`` and
``run_query`` for PostgreSQL, MySQL, MariaDB, SQLite and DuckDB (read-only, bounded; see README, "MCP server").
"""

import json
import sys
from collections import Counter
from collections.abc import Callable
from pathlib import Path
from typing import Annotated, Any

# ``python -I`` leaves the script directory off sys.path, so add it for the ``app`` package.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from mcp.server.mcpserver import MCPServer  # noqa: E402
from mcp.server.mcpserver.exceptions import ToolError  # noqa: E402
from mcp.types import CallToolResult, TextContent  # noqa: E402

from app.database.connection_store import ConnectionStore, default_connections_file  # noqa: E402
from app.mcp_db.access import load_shared_profiles  # noqa: E402
from app.mcp_db.cancel import CancelToken, run_cancellable  # noqa: E402
from app.mcp_db.errors import McpToolError  # noqa: E402
from app.mcp_db.limits import DEFAULT_ROWS, MAX_ROWS  # noqa: E402
from app.mcp_db.service import McpDatabaseService  # noqa: E402


def shared_connections(store: ConnectionStore) -> list[dict[str, str]]:
    """Per-grant random id, label and engine of every shared connection; nothing else is ever exposed.

    The label is the user-approved ``mcpLabel``, else "<type> connection <n>"; the profile name is never returned
    because blank names default to "<engine> @ host".
    """
    profiles = load_shared_profiles(store)
    rows: list[dict[str, str]] = []
    counts: Counter[str] = Counter()
    for profile in profiles:
        counts[profile.type] += 1
        label = profile.mcpLabel or f"{profile.type} connection {counts[profile.type]}"
        rows.append({"id": profile.mcpId, "name": label, "type": profile.type})
    return rows


def tool_result(data: dict[str, Any]) -> CallToolResult:
    """Structured result plus a compact JSON text copy; the SDK's own text copy is indented and several times larger."""
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"), default=str)
    return CallToolResult(content=[TextContent(type="text", text=text)], structured_content=data)


async def database_result(call: Callable[[CancelToken], dict[str, Any]]) -> CallToolResult:
    try:
        return tool_result(await run_cancellable(call))
    except McpToolError as error:
        raise ToolError(str(error)) from None


READ_ONLY_NOTE = ("PostgreSQL: the database enforces read-only access, but a dedicated read-only database role is strongly recommended. "
                  "MySQL and MariaDB: the query is refused unless the connection's database user has read privileges only. "
                  "SQLite and DuckDB: the file is opened read-only and cannot reach other files.")


def create_server(store: ConnectionStore, service: McpDatabaseService | None = None) -> MCPServer:
    server = MCPServer("sqlstudio2-mcp")
    database = service or McpDatabaseService(store)

    @server.tool(description="List the database connections the user has shared with AI agents (id, name, connector type). "
                             "Pass an id as connection_id to the other tools.")
    def list_connections() -> dict[str, list[dict[str, str]]]:
        # Re-read on every call: the policy is checked per call, not cached at startup.
        return {"connections": shared_connections(store)}

    @server.tool(description="Inspect the schema of a shared connection (PostgreSQL, MySQL, MariaDB, SQLite, DuckDB; SQLite has one schema, main). Without schema and table: "
                             "the readable tables and views of every non-system schema (at most 500, with a truncated flag). "
                             "With schema only: that schema's tables. With schema and table: the columns (name, type, nullable, "
                             "default) and primary key.")
    async def inspect_schema(connection_id: str, schema: str | None = None, table: str | None = None) -> Annotated[CallToolResult, dict[str, Any]]:
        """connection_id: the id from list_connections. schema/table: exact names as stored (case-sensitive)."""
        return await database_result(lambda token: database.inspect_schema(connection_id, schema, table, token))

    @server.tool(description="Run one read-only SQL statement (SELECT, VALUES or WITH ... SELECT) on a shared connection "
                             "(PostgreSQL, MySQL, MariaDB, SQLite, DuckDB). " + READ_ONLY_NOTE + f" Results are bounded: at most {DEFAULT_ROWS} rows by "
                             f"default (max_rows up to {MAX_ROWS}), about 256 KB of data, long text cut at 4096 characters, 30 s per query. "
                             "Returns columns (name, type), rows, row_count and truncated (with truncated_reason 'rows' or 'bytes'); "
                             "refine the query (WHERE, LIMIT, fewer columns) when truncated; select left(col, 200) (substr in SQLite) or length(col) instead of huge "
                             "text, json or binary values. Inspect the schema first.")
    async def run_query(connection_id: str, sql: str, max_rows: int | None = None) -> Annotated[CallToolResult, dict[str, Any]]:
        """connection_id: the id from list_connections. sql: a single statement. max_rows: optional row cap."""
        return await database_result(lambda token: database.run_query(connection_id, sql, max_rows, token))

    return server


def main() -> None:
    create_server(ConnectionStore(default_connections_file())).run("stdio")


if __name__ == "__main__":
    main()
