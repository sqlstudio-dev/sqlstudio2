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
from app.mcp_channel import COPY_AGAIN, is_client_key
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


def configured_profile(store: ConnectionStore, key: str) -> ConnectionProfile:
    """The connection whose client configuration holds this key, while it is shared.

    Every other key gets the same answer, so it says nothing about any connection."""
    if is_client_key(key):
        for profile in shared_profiles(store, external=True):
            if profile.accepts_mcp_key(key):
                return profile
    raise McpToolError(COPY_AGAIN)


def find_configured_profile(store: ConnectionStore, key: str, grant_id: str) -> ConnectionProfile:
    """Another connection's grant is refused exactly like an unknown one."""
    profile = configured_profile(store, key)
    if profile.mcpId != grant_id:
        raise UnknownConnectionError()
    return profile


def configured_connection(store: ConnectionStore, key: str) -> dict[str, list[dict[str, str]]]:
    """Only a user-approved label or a neutral name may leave the app."""
    profile = configured_profile(store, key)
    return {"connections": [{"id": profile.mcpId, "name": profile.mcpLabel or f"{profile.type} connection", "type": profile.type}]}
