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

"""Persisted connection profiles (``connection.json``). Passwords are never stored."""

from __future__ import annotations

import json
import os
import secrets
import sys
import time
from dataclasses import asdict, dataclass, field, replace
from itertools import count
from pathlib import Path
from threading import RLock
from typing import Any
from uuid import uuid4

from app.plugins.tls import VerifiedTLS
from app.user_data import user_data_dir
from app.plugins.base import ConnectorPlugin

STORE_VERSION = 1

#: How far an external MCP client may use a connection; anything unknown is treated as "none".
MCP_ACCESS_LEVELS = ("none", "read", "write")
#: Levels the app can grant today; "write" comes with the write tools.
MCP_GRANTABLE_LEVELS = ("none", "read")
MCP_LABEL_MAX_LENGTH = 120


@dataclass(frozen=True)
class ConnectionProfile:
    id: str
    name: str
    type: str
    host: str
    port: int
    username: str = ""
    database: str = ""
    default: bool = False
    lastConnected: int | None = None
    options: dict[str, Any] = field(default_factory=dict)
    tls: VerifiedTLS | None = None
    parameters: dict[str, str] = field(default_factory=dict)
    #: Sharing policy for the stdio MCP server. Absent in older files, which means "none".
    mcpAccess: str = "none"
    #: Neutral label the user approved for agents; the profile name is never shown unless it equals this.
    mcpLabel: str = ""
    #: Random per-grant id (16 hex chars) the MCP server returns instead of ``id``; cleared with the grant.
    mcpId: str = ""

    def transport_kwargs(self, plugin: ConnectorPlugin) -> dict[str, Any]:
        kwargs: dict[str, Any] = plugin.driver_options(self.parameters) if self.parameters else {}
        if self.tls is not None:
            kwargs["tls"] = self.tls
        return kwargs

    @classmethod
    def from_json(cls, data: dict[str, Any]) -> "ConnectionProfile":
        # Ids and types keep their historical str() form; only an entry whose raw id and type are both non-empty
        # UTF-8 strings may carry a sharing grant.
        readable = _is_readable_entry(data)
        return cls(
            id=str(data.get("id") or uuid4()), name=str(data.get("name") or "Connection"),
            type=str(data.get("type") or "mysql").lower(), host=str(data.get("host") or "127.0.0.1"),
            port=int(data.get("port") or 0), username=str(data.get("username") or ""),
            database=str(data.get("database") or ""), default=bool(data.get("default", False)),
            lastConnected=int(data["lastConnected"]) if data.get("lastConnected") else None,
            options={k: v for k, v in dict(data.get("options") or {}).items() if "password" not in k.lower()},
            tls=VerifiedTLS(**data["tls"]) if data.get("tls") is not None else None,
            parameters=data.get("parameters", {}),
            mcpAccess=_mcp_access(data.get("mcpAccess")) if readable else "none",
            mcpLabel=_text_or_empty(data.get("mcpLabel")) if readable else "",
            mcpId=_text_or_empty(data.get("mcpId")) if readable else "",
        )

    def to_json(self) -> dict[str, Any]:
        return asdict(self)


def _mcp_access(value: Any) -> str:
    return value if value in MCP_ACCESS_LEVELS else "none"


def _text_or_empty(value: Any) -> str:
    """A str that survives UTF-8 encoding (no lone surrogates); anything else becomes ""."""
    if not isinstance(value, str):
        return ""
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return ""
    return value


def _is_readable_entry(entry: Any) -> bool:
    """Raw fields the MCP output derives from must already be non-empty UTF-8 strings; nothing is stringified."""
    return isinstance(entry, dict) and all(_text_or_empty(entry.get(key)) for key in ("id", "type"))


def default_connections_file() -> Path:
    override = os.getenv("ENDLESS_CONNECTIONS_FILE")
    return Path(override) if override else user_data_dir() / "connection.json"


class ConnectionStore:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = RLock()
        #: Serializes every operation that changes an MCP grant together with its keychain entry (grant, revoke,
        #: endpoint edit, delete). Held across keychain calls, so it is separate from the short-lived ``_lock``.
        self.mcp_lock = RLock()
        self._connections: list[ConnectionProfile] = []
        self._loaded = False

    def exists(self) -> bool:
        return self.path.is_file()

    def load(self, *, skip_invalid: bool = False) -> list[ConnectionProfile]:
        """Read the file. ``skip_invalid`` drops entries that do not parse (read-only consumers such as the MCP server)."""
        with self._lock:
            self._connections = []
            if self.path.is_file():
                data = json.loads(self.path.read_text(encoding="utf-8") or "{}")
                entries = data.get("connections", data if isinstance(data, list) else [])
                if skip_invalid:
                    self._connections = []
                    for entry in entries:
                        if not _is_readable_entry(entry):
                            print("connection store: skipped an unreadable profile.", file=sys.stderr)
                            continue
                        try:
                            self._connections.append(ConnectionProfile.from_json(entry))
                        except (ValueError, TypeError, AttributeError, OverflowError):
                            print("connection store: skipped an unreadable profile.", file=sys.stderr)
                else:
                    self._connections = [ConnectionProfile.from_json(entry) for entry in entries if isinstance(entry, dict)]
            self._loaded = True
            return list(self._connections)

    def save(self) -> None:
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            payload = {"version": STORE_VERSION, "connections": [c.to_json() for c in self._connections]}
            temporary = self.path.with_suffix(self.path.suffix + ".tmp")
            temporary.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
            os.replace(temporary, self.path)

    def list(self) -> list[ConnectionProfile]:
        with self._lock:
            if not self._loaded:
                self.load()
            return list(self._connections)

    def get(self, connection_id: str) -> ConnectionProfile | None:
        return next((c for c in self.list() if c.id == connection_id), None)

    def add(self, profile: ConnectionProfile) -> ConnectionProfile:
        with self._lock:
            self.list()
            if any(c.id == profile.id for c in self._connections):
                raise ValueError(f"Connection {profile.id} already exists")
            self._connections.append(profile)
            self.save()
            return profile

    def add_many(self, profiles: list[ConnectionProfile]) -> list[ConnectionProfile]:
        """Add profiles whose id is not yet stored; returns the newly added ones."""
        with self._lock:
            known = {c.id for c in self.list()}
            added: list[ConnectionProfile] = []
            for profile in profiles:
                if profile.id not in known:
                    known.add(profile.id)
                    added.append(profile)
            if added:
                self._connections.extend(added)
                self.save()
            return added

    def update(self, profile: ConnectionProfile, *, update_tls: bool = True,
               update_parameters: bool = True) -> ConnectionProfile | None:
        """Replace editable fields while preserving identity, options and usage history."""
        with self._lock:
            for index, current in enumerate(self.list()):
                if current.id == profile.id:
                    updated = replace(current, name=profile.name, host=profile.host, port=profile.port,
                                      username=profile.username, database=profile.database,
                                      tls=profile.tls if update_tls else current.tls,
                                      parameters=profile.parameters if update_parameters else current.parameters)
                    # mcpAccess is deliberately not editable here: sharing is changed by its own explicit action.
                    # A grant never follows a connection to a different endpoint or identity.
                    if (updated.host, updated.port, updated.username, updated.database, updated.tls, updated.parameters) != \
                            (current.host, current.port, current.username, current.database, current.tls, current.parameters):
                        updated = replace(updated, mcpAccess="none", mcpLabel="", mcpId="")
                    if current.type != profile.type:
                        raise ValueError("The engine of an existing profile cannot be changed.")
                    self._connections[index] = updated
                    try:
                        self.save()
                    except OSError:
                        self._connections[index] = current
                        raise
                    return updated
            return None

    def set_mcp_access(self, connection_id: str, access: str, label: str = "",
                       mcp_id: str | None = None) -> ConnectionProfile | None:
        """Grant or revoke sharing with MCP clients; None if the id is unknown.

        Every grant gets a random ``mcpId`` (the caller may supply the one it already used for the keychain entry).
        """
        if access not in MCP_GRANTABLE_LEVELS:
            raise ValueError(f"MCP access '{access}' cannot be granted.")
        with self._lock:
            for index, current in enumerate(self.list()):
                if current.id != connection_id:
                    continue
                if access == "none":
                    updated = replace(current, mcpAccess="none", mcpLabel="", mcpId="")
                else:
                    cleaned = label.strip()[:MCP_LABEL_MAX_LENGTH].strip()
                    taken = {c.mcpLabel for c in self._connections if c.mcpAccess != "none" and c.id != current.id}
                    number = next(n for n in count(1) if f"{current.type} connection {n}" not in taken)
                    updated = replace(current, mcpAccess=access, mcpId=mcp_id or secrets.token_hex(8),
                                      mcpLabel=cleaned or f"{current.type} connection {number}")
                self._connections[index] = updated
                try:
                    self.save()
                except OSError:
                    self._connections[index] = current
                    raise
                return updated
            return None

    def remove(self, connection_id: str) -> bool:
        with self._lock:
            before = len(self.list())
            self._connections = [c for c in self._connections if c.id != connection_id]
            if len(self._connections) != before:
                self.save()
                return True
            return False

    def touch(self, connection_id: str) -> None:
        with self._lock:
            now = int(time.time())
            self._connections = [replace(c, lastConnected=now) if c.id == connection_id else c for c in self.list()]
            self.save()
