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

"""Bounds of the database tools. Fixed constants, not settings: one agent-facing contract."""

from dataclasses import dataclass

DEFAULT_ROWS = 200
MAX_ROWS = 1000
#: Serialized size of all returned rows (UTF-8 JSON); the next row that would not fit ends the result.
BYTE_BUDGET = 256 * 1024
#: Longer text cells are cut and end with a marker.
CELL_CHARS = 4096
MAX_SQL_CHARS = 100_000
STATEMENT_TIMEOUT_SECONDS = 30.0
#: The client watchdog fires this long after the server's own timeout, so the server normally reports it first.
WATCHDOG_GRACE_SECONDS = 5.0
#: ``inspect_schema`` returns at most this many tables and views, or columns of one table.
SCHEMA_OBJECTS = 500
TABLE_COLUMNS = 1000
#: Rows per fetch never exceed this; the first fetch asks for ``FIRST_FETCH`` rows, later ones are sized from what was seen.
FETCH_BATCH = 256
FIRST_FETCH = 4
#: One fetch is sized so that its rows, as received from the database, take about this much memory (one oversized row can exceed it).
FETCH_BYTES = BYTE_BUDGET
#: At most this many database calls run at the same time in one server process.
MAX_CONCURRENT_CALLS = 4


@dataclass(frozen=True)
class QueryLimits:
    """The time bounds of one tool call; tests shorten them."""

    statement_timeout_seconds: float = STATEMENT_TIMEOUT_SECONDS
    watchdog_seconds: float = STATEMENT_TIMEOUT_SECONDS + WATCHDOG_GRACE_SECONDS
