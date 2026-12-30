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

"""Resolve assistant access from the app's live profiles."""

from __future__ import annotations

import re
from collections import Counter

from app.database.connection_store import ConnectionProfile, ConnectionStore
from app.mcp_channel import COPY_AGAIN, connection_scope, is_scope
from app.mcp_db.errors import McpToolError, UnknownConnectionError

_MCP_ID = re.compile(r"[0-9a-f]{16}")


def sharing_problem(profile: ConnectionProfile) -> str | None:
    """Require a named PostgreSQL database before granting or using access."""
    if profile.type.lower() in ("postgresql", "postgres") and not profile.database.strip():
        return "Set the database in the PostgreSQL connection before sharing it with the assistant."
    return None


def shared_profiles(store: ConnectionStore, *, external: bool) -> list[ConnectionProfile]:
    """Fail closed on ambiguous profile or keychain IDs, even across grant types."""
    profiles = store.list()
    ids = Counter(p.id for p in profiles)
    grants = Counter(grant for p in profiles for grant in (p.mcpId, p.assistantId))
    shared = []
    for profile in profiles:
        access, grant = ((profile.mcpAccess, profile.mcpId) if external
                         else (profile.assistantAccess, profile.assistantId))
        if (access in ("read", "write") and _MCP_ID.fullmatch(grant)
                and ids[profile.id] == grants[grant] == 1):
            shared.append(profile)
    return shared


def find_live_shared_profile(store: ConnectionStore, connection_id: str, *, external: bool = False) -> ConnectionProfile:
    """The page uses its saved profile ID. External clients only know the random grant ID."""
    for profile in shared_profiles(store, external=external):
        if (profile.mcpId if external else profile.id) == connection_id:
            return profile
    raise UnknownConnectionError()


def scoped_profiles(store: ConnectionStore, scope: str) -> list[ConnectionProfile]:
    """What one client configuration reaches: the connection it was copied from while that is shared, otherwise nothing."""
    if not is_scope(scope):
        raise McpToolError(COPY_AGAIN)
    return [p for p in shared_profiles(store, external=True) if connection_scope(p.id) == scope]


def find_scoped_profile(store: ConnectionStore, scope: str, grant_id: str) -> ConnectionProfile:
    """Another connection's grant is refused exactly like an unknown one."""
    for profile in scoped_profiles(store, scope):
        if profile.mcpId == grant_id:
            return profile
    raise UnknownConnectionError()


def shared_connections(store: ConnectionStore, scope: str) -> dict[str, list[dict[str, str]]]:
    """Only user-approved labels or neutral names may leave the app."""
    return {"connections": [{"id": p.mcpId, "name": p.mcpLabel or f"{p.type} connection", "type": p.type}
                            for p in scoped_profiles(store, scope)]}
