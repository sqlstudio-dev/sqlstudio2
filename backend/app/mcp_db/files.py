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

"""Finding the database file of a SQLite or DuckDB connection."""

from __future__ import annotations

from pathlib import Path

from app.database.connection_store import ConnectionProfile
from app.mcp_db.errors import McpToolError

FILE_NOT_FOUND = "The database file was not found."
NOT_A_FILE_DATABASE = "Only database files can be shared; an in-memory database cannot."


def database_file(profile: ConnectionProfile) -> Path:
    """The existing regular file named by the profile. A missing file is never created: both engines open read-only."""
    name = profile.database
    if not name or name.startswith(":memory:") or name.startswith("file:"):
        raise McpToolError(NOT_A_FILE_DATABASE)
    path = Path(name).resolve()
    if not path.is_file():
        raise McpToolError(FILE_NOT_FOUND)
    return path
