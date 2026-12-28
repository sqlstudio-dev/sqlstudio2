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

"""Resolve sharing grants from the app's live profiles or the standalone server's file."""

from __future__ import annotations

import re
import sys

from app.database.connection_store import ConnectionProfile, ConnectionStore
from app.mcp_db.errors import UnknownConnectionError

_MCP_ID = re.compile(r"[0-9a-f]{16}")


def load_shared_profiles(store: ConnectionStore) -> list[ConnectionProfile]:
    """Profiles the user shared and that carry a valid per-grant id; anything else is ignored (fail closed)."""
    try:
        profiles = store.load(skip_invalid=True)
    except (OSError, ValueError, TypeError, AttributeError, OverflowError) as error:
        # Name only the error class: the message of a JSON error quotes file contents.
        print(f"sqlstudio2-mcp: cannot read the connection file ({type(error).__name__}); listing nothing.", file=sys.stderr)
        return []
    return [profile for profile in profiles if profile.mcpAccess != "none" and _MCP_ID.fullmatch(profile.mcpId)]


def find_shared_profile(store: ConnectionStore, connection_id: str) -> ConnectionProfile:
    """The profile granted under ``connection_id`` (the per-grant ``mcpId``).

    A missing, unshared, malformed or ambiguous id all give the same error, so a caller learns nothing about which it was.
    """
    if isinstance(connection_id, str) and _MCP_ID.fullmatch(connection_id):
        matches = [profile for profile in load_shared_profiles(store) if profile.mcpId == connection_id]
        if len(matches) == 1:
            return matches[0]
    raise UnknownConnectionError()


def find_live_shared_profile(store: ConnectionStore, connection_id: str) -> ConnectionProfile:
    """Resolve the page's saved id and check its grant against one snapshot of the live store."""
    profiles = store.list()
    matches = [profile for profile in profiles if profile.id == connection_id]
    if len(matches) != 1:
        raise UnknownConnectionError()
    profile = matches[0]
    if profile.mcpAccess not in ("read", "write") or not _MCP_ID.fullmatch(profile.mcpId):
        raise UnknownConnectionError()
    if sum(other.mcpId == profile.mcpId for other in profiles) != 1:
        raise UnknownConnectionError()
    return profile
