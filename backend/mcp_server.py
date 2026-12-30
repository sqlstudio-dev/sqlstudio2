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

"""Isolated stdio MCP bridge to a running desktop app. No database or keychain access."""

import asyncio
import hmac
import http.client
import io
import json
import logging
import secrets
import sys
from pathlib import Path
from typing import Annotated, Any

from mcp.server.mcpserver import Context, MCPServer
from mcp.types import CallToolResult, TextContent

# -I excludes the script directory. These modules depend only on the standard library.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from app.mcp_channel import COPY_AGAIN, PROOF_PATH, SCOPE_ARGUMENT, channel_proof, is_scope, read_channel
from app.mcp_db.limits import DEFAULT_ROWS, MAX_ROWS

REQUEST_TIMEOUT_SECONDS = 200
NOT_RUNNING = "SQL Studio 2 is not running. Open the app and try again."


def failure(message: str) -> CallToolResult:
    return CallToolResult(is_error=True, content=[TextContent(type="text", text=message)])


async def read_response(reader: asyncio.StreamReader, media_type: str, limit: int) -> tuple[bytes, bytes]:
    """Both replies are fixed-length HTTP/1.1 messages."""
    status_line, _, raw = (await reader.readuntil(b"\r\n\r\n")).partition(b"\r\n")
    protocol, status, _ = status_line.split(b" ", 2)
    if not raw.isascii():
        raise ValueError("Invalid response headers.")
    headers = http.client.parse_headers(io.BytesIO(raw))
    if (protocol != b"HTTP/1.1" or headers.get_content_type() != media_type or "Transfer-Encoding" in headers
            or len(headers.get_all("Content-Length", [])) != 1):
        raise ValueError("Invalid response headers.")
    length = int(headers["Content-Length"])
    if not 0 <= length <= limit:
        raise ValueError("Invalid response length.")
    return status, await reader.readexactly(length)


async def request(tool: str, body: dict[str, object]) -> CallToolResult:
    """Prove the app owns the channel before sending any credentials or arguments on this socket."""
    port, token = await asyncio.to_thread(read_channel)
    host = f"127.0.0.1:{port}"
    payload = json.dumps(body).encode()
    reader, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port), timeout=3)
    try:
        async with asyncio.timeout(3):
            nonce = secrets.token_hex(32).encode("ascii")
            challenge = f"POST {PROOF_PATH} HTTP/1.1\r\nHost: {host}\r\nContent-Length: {len(nonce)}\r\n\r\n"
            writer.write(challenge.encode("ascii") + nonce)
            await writer.drain()
            status, proof = await read_response(reader, "application/octet-stream", 32)
            if status != b"200" or not hmac.compare_digest(proof, channel_proof(token.encode("ascii"), nonce)):
                return failure(NOT_RUNNING)

        headers = (f"POST /api/mcp/agent/{tool} HTTP/1.1\r\nHost: {host}\r\nX-Endless-Credential: {token}\r\n"
                   f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\nConnection: close\r\n\r\n")
        writer.write(headers.encode("ascii") + payload)
        await writer.drain()
        status, content = await read_response(reader, "application/json", 32 * 1024 * 1024)
        if status not in (b"200", b"403", b"422", b"500"):
            return failure(NOT_RUNNING)
        text = content.decode("utf-8")
        data = json.loads(text)
        if not isinstance(data, dict):
            return failure(NOT_RUNNING)
        if status != b"200":
            detail = data.get("detail")
            return failure(detail if isinstance(detail, str) else "Invalid database tool arguments.")
        return CallToolResult(content=[TextContent(type="text", text=text)], structured_content=data)
    finally:
        # Even cancellation while blocked in readexactly must immediately reach the backend.
        writer.close()
        await writer.wait_closed()


async def call(tool: str, body: dict[str, object]) -> CallToolResult:
    # Consent, a queued slot and the statement each have their own shorter deadline.
    deadline = asyncio.timeout(REQUEST_TIMEOUT_SECONDS)
    try:
        async with deadline:
            return await request(tool, body)
    except TimeoutError:
        # A shorter connection timeout means the app was unreachable.
        return failure("The request took too long. Try again." if deadline.expired() else NOT_RUNNING)
    except (OSError, ValueError, EOFError, RecursionError, asyncio.LimitOverrunError, http.client.HTTPException):
        return failure(NOT_RUNNING)


READ_ONLY_NOTE = ("PostgreSQL: the database enforces read-only access, but a dedicated read-only database role is strongly recommended. "
                  "MySQL and MariaDB: the query is refused unless the connection's database user has read privileges only. "
                  "SQLite and DuckDB: the file is opened read-only and cannot reach other files.")


def configured_scope(arguments: list[str]) -> str:
    """The connection this configuration was copied from, or "" so that the server still starts and can explain."""
    if len(arguments) == 2 and arguments[0] == SCOPE_ARGUMENT and is_scope(arguments[1]):
        return arguments[1]
    return ""


def create_server(scope: str) -> MCPServer:
    server = MCPServer("sqlstudio2-mcp")
    session = secrets.token_hex(16)

    async def scoped_call(tool: str, body: dict[str, object]) -> CallToolResult:
        # The backend enforces the scope; without one there is nothing to ask it.
        return await call(tool, {**body, "scope": scope}) if scope else failure(COPY_AGAIN)

    def identity(ctx: Context) -> dict[str, str]:
        params = ctx.request_context.session.client_params
        client = params.client_info.name if params else ""
        return {"session": session, "client": client[:119] + "…" if len(client) > 120 else client}

    @server.tool(description="List the one database connection this server was configured for (id, name, connector type). "
                             "The list is empty while the user does not share it. Pass its id as connection_id to the other tools; "
                             "the id changes when the user shares the connection again.")
    async def list_connections() -> Annotated[CallToolResult, dict[str, list[dict[str, str]]]]:
        return await scoped_call("list_connections", {})

    @server.tool(description="Inspect the schema of the shared connection (PostgreSQL, MySQL, MariaDB, SQLite, DuckDB; SQLite has one schema, main). Without schema and table: "
                             "the readable tables and views of every non-system schema (at most 500, with a truncated flag). "
                             "With schema only: that schema's tables. With schema and table: the columns (name, type, nullable, "
                             "default) and primary key.")
    async def inspect_schema(ctx: Context, connection_id: str, schema: str | None = None, table: str | None = None) -> Annotated[CallToolResult, dict[str, Any]]:
        """connection_id: the id from list_connections. schema/table: exact names as stored (case-sensitive)."""
        return await scoped_call("inspect_schema", {**identity(ctx), "connection_id": connection_id, "schema": schema, "table": table})

    @server.tool(description="Run one read-only SQL statement (SELECT, VALUES or WITH ... SELECT) on the shared connection "
                             "(PostgreSQL, MySQL, MariaDB, SQLite, DuckDB). " + READ_ONLY_NOTE + f" Results are bounded: at most {DEFAULT_ROWS} rows by "
                             f"default (max_rows up to {MAX_ROWS}), about 256 KB of data, long text cut at 4096 characters, 30 s per query. "
                             "Returns columns (name, type), rows, row_count and truncated (with truncated_reason 'rows' or 'bytes'); "
                             "refine the query (WHERE, LIMIT, fewer columns) when truncated; select left(col, 200) (substr in SQLite) or length(col) instead of huge "
                             "text, json or binary values. Inspect the schema first.")
    async def run_query(ctx: Context, connection_id: str, sql: str, max_rows: int | None = None) -> Annotated[CallToolResult, dict[str, Any]]:
        """connection_id: the id from list_connections. sql: a single statement. max_rows: optional row cap."""
        return await scoped_call("run_query", {**identity(ctx), "connection_id": connection_id, "sql": sql, "max_rows": max_rows})

    return server


if __name__ == "__main__":
    # SDK diagnostics can quote invalid input, including a complete SQL statement.
    logging.disable(logging.CRITICAL)
    create_server(configured_scope(sys.argv[1:])).run("stdio")
