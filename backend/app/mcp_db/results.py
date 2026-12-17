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

"""Bounded, typed result building shared by every engine."""

from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from typing import Any

from app.mcp_db.errors import McpToolError
from app.mcp_db.limits import BYTE_BUDGET, CELL_CHARS, DEFAULT_ROWS, FETCH_BATCH, MAX_ROWS
from app.models.responses import cell_to_json


def resolve_max_rows(max_rows: int | None) -> int:
    if max_rows is None:
        return DEFAULT_ROWS
    if isinstance(max_rows, bool) or not isinstance(max_rows, int) or max_rows < 1:
        raise McpToolError("max_rows must be a positive integer.")
    return min(max_rows, MAX_ROWS)


def to_cell(value: Any) -> tuple[Any, bool]:
    """JSON value of one cell (the editor's conversion) and whether its text was cut."""
    if isinstance(value, (dict, list)):
        # JSON, JSONB and array columns arrive as Python containers; ``str()`` would give a Python repr.
        value = json.dumps(value, ensure_ascii=False, default=str)
    cell = cell_to_json(value)
    if isinstance(cell, str) and len(cell) > CELL_CHARS:
        return f"{cell[:CELL_CHARS]}… [truncated, {len(cell)} characters in total]", True
    return cell, False


def collect_rows(fetchmany: Callable[[int], Sequence[Sequence[Any]]], max_rows: int) -> dict[str, Any]:
    """Read rows until ``max_rows`` or the byte budget is reached, asking the source for one row more than allowed.

    Never reads more than needed: the source stays unread past the stop, so a huge result costs nothing extra.
    """
    rows: list[list[Any]] = []
    used = 0
    reason: str | None = None
    cells_cut = 0
    while reason is None:
        batch = fetchmany(min(FETCH_BATCH, max_rows + 1 - len(rows)))
        if not batch:
            break
        for raw in batch:
            if len(rows) >= max_rows:
                reason = "rows"
                break
            converted = [to_cell(value) for value in raw]
            row = [cell for cell, _ in converted]
            size = len(json.dumps(row, ensure_ascii=False).encode("utf-8")) + 1
            if used + size > BYTE_BUDGET:
                reason = "bytes"
                break
            used += size
            cells_cut += sum(cut for _, cut in converted)
            rows.append(row)
    result: dict[str, Any] = {"rows": rows, "row_count": len(rows), "truncated": reason is not None}
    if reason is not None:
        result["truncated_reason"] = reason
    if cells_cut:
        result["cells_truncated"] = cells_cut
    return result
