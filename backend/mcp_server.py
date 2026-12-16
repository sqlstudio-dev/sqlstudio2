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

"""Spike: local stdio MCP server (``python -I backend/mcp_server.py``) that works without the desktop app.

stdout belongs to the MCP protocol; diagnostics go to stderr. Only ``list_connections`` exists so far.
"""

import sys
from pathlib import Path

# ``python -I`` leaves the script directory off sys.path, so add it for the ``app`` package.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from mcp.server.mcpserver import MCPServer  # noqa: E402

from app.database.connection_store import ConnectionStore, default_connections_file  # noqa: E402


def shared_connections(store: ConnectionStore) -> list[dict[str, str]]:
    """Id, name and engine of every connection whose policy is not "none"; nothing else is ever exposed."""
    try:
        profiles = store.load()
    except (OSError, ValueError, TypeError, AttributeError) as error:
        # Name only the error class: the message of a JSON error quotes file contents.
        print(f"sqlstudio2-mcp: cannot read the connection file ({type(error).__name__}); listing nothing.", file=sys.stderr)
        return []
    return [{"id": profile.id, "name": profile.name, "type": profile.type}
            for profile in profiles if profile.mcpAccess != "none"]


def create_server(store: ConnectionStore) -> MCPServer:
    server = MCPServer("sqlstudio2-mcp")

    @server.tool(description="List the database connections the user has shared with AI agents (id, name, connector type).")
    def list_connections() -> dict[str, list[dict[str, str]]]:
        # Re-read on every call: the policy is checked per call, not cached at startup.
        return {"connections": shared_connections(store)}

    return server


def main() -> None:
    create_server(ConnectionStore(default_connections_file())).run("stdio")


if __name__ == "__main__":
    main()
