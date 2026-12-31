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

import hashlib
import hmac
import json
import os
import re
import secrets
import time
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from threading import Condition, RLock
from typing import Any
from uuid import uuid4

from app.plugins.tls import VerifiedTLS
from app.user_data import user_data_dir
from app.plugins.base import ConnectorPlugin

STORE_VERSION = 1

#: Assistant access in saved profiles. Unknown levels are treated as "none".
MCP_ACCESS_LEVELS = ("none", "read", "write")
#: Levels the app can grant today; "write" comes with the write tools.
MCP_GRANTABLE_LEVELS = ("none", "read")
GRANT_USER_ENGINES = ("postgresql", "postgres", "mysql", "mariadb")
#: Copied client configurations that work at the same time per connection; the oldest gives way to a new one.
MAX_MCP_KEYS = 20


def mcp_key_hash(connection_id: str, key: str) -> str:
    """A plain hash is enough for a random 256-bit key. The ID makes it worthless in a copied entry."""
    return hashlib.sha256(f"SQLStudio2 MCP key v1\0{connection_id}\0{key}".encode()).hexdigest()


def valid_grant_username(value: object) -> bool:
    """Reject controls (including at the edges) and lone surrogates before trimming."""
    return (isinstance(value, str) and len(value) <= 128
            and not re.search(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]", value))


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
    #: Sharing policy for external MCP clients. Absent in older files, which means "none".
    mcpAccess: str = "none"
    #: Only this label is shown to external clients.
    mcpLabel: str = ""
    #: Random per-grant keychain id (16 hex chars), cleared with the grant.
    mcpId: str = ""
    #: Hashes of the keys in copied client configurations, oldest first. They end with the grant and never leave the file.
    mcpKeys: tuple[str, ...] = field(default=(), repr=False)
    assistantAccess: str = "none"
    assistantId: str = ""
    #: Whether a password was stored in the system keychain with the grant; nothing else about it is kept.
    #: Absent in older files, which means unknown and reads as False.
    mcpPasswordSaved: bool = False
    assistantPasswordSaved: bool = False
    assistantUsername: str = field(default="", repr=False)
    mcpUsername: str = field(default="", repr=False)

    def for_grant(self, *, external: bool, username: str | None = None) -> ConnectionProfile:
        """Login for a saved grant, or for a proposed grant when username is supplied."""
        if username is None:
            username = self.mcpUsername if external else self.assistantUsername
        return replace(self, username=username) if username else self

    def endpoint(self) -> tuple[str, str, int, str, str, VerifiedTLS | None, dict[str, str]]:
        """Fields that invalidate both assistant grants and their saved passwords when changed."""
        return self.type, self.host, self.port, self.username, self.database, self.tls, self.parameters

    def same_endpoint(self, other: ConnectionProfile) -> bool:
        return self.endpoint() == other.endpoint()

    def accepts_mcp_key(self, key: str) -> bool:
        digest = mcp_key_hash(self.id, key)
        return any([hmac.compare_digest(stored, digest) for stored in self.mcpKeys])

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
        engine = str(data.get("type") or "mysql").lower()

        def grant_readable(target: str) -> bool:
            # Only a missing field or an explicit empty string may select the connection's user.
            user = data.get(f"{target}Username", "")
            return (readable and valid_grant_username(user) and user == user.strip()
                    and (not user or engine in GRANT_USER_ENGINES))

        assistant = grant_readable("assistant")
        external = grant_readable("mcp")
        return cls(
            id=str(data.get("id") or uuid4()), name=str(data.get("name") or "Connection"),
            type=engine, host=str(data.get("host") or "127.0.0.1"),
            port=int(data.get("port") or 0), username=str(data.get("username") or ""),
            database=str(data.get("database") or ""), default=bool(data.get("default", False)),
            lastConnected=int(data["lastConnected"]) if data.get("lastConnected") else None,
            options={k: v for k, v in dict(data.get("options") or {}).items() if "password" not in k.lower()},
            tls=VerifiedTLS(**data["tls"]) if data.get("tls") is not None else None,
            parameters=data.get("parameters", {}),
            assistantAccess=_mcp_access(data.get("assistantAccess")) if assistant else "none",
            assistantId=_text_or_empty(data.get("assistantId")) if assistant else "",
            assistantUsername=data.get("assistantUsername", "") if assistant else "",
            mcpAccess=_mcp_access(data.get("mcpAccess")) if external else "none",
            mcpLabel=_text_or_empty(data.get("mcpLabel")) if external else "",
            mcpId=_text_or_empty(data.get("mcpId")) if external else "",
            mcpUsername=data.get("mcpUsername", "") if external else "",
            mcpKeys=_mcp_keys(data) if external else (),
            mcpPasswordSaved=external and _password_saved(data, "mcp"),
            assistantPasswordSaved=assistant and _password_saved(data, "assistant"),
        )

    def to_json(self) -> dict[str, Any]:
        """For API responses; only the file needs the key hashes."""
        data = asdict(self)
        del data["mcpKeys"]
        return data


def _mcp_access(value: Any) -> str:
    return value if value in MCP_ACCESS_LEVELS else "none"


def _mcp_keys(data: dict[str, Any]) -> tuple[str, ...]:
    """Only an active grant has keys; anything that is not a hash is dropped."""
    stored = data.get("mcpKeys")
    if _mcp_access(data.get("mcpAccess")) == "none" or not isinstance(stored, list):
        return ()
    return tuple(h for h in stored if isinstance(h, str) and re.fullmatch(r"[0-9a-f]{64}", h))[-MAX_MCP_KEYS:]


def _password_saved(data: dict[str, Any], target: str) -> bool:
    """Only an active grant with an id can have a saved password."""
    return (data.get(f"{target}PasswordSaved") is True and _mcp_access(data.get(f"{target}Access")) != "none"
            and bool(_text_or_empty(data.get(f"{target}Id"))))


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
    """Only original, non-empty UTF-8 ids and engine names may carry a grant."""
    return isinstance(entry, dict) and all(_text_or_empty(entry.get(key)) for key in ("id", "type"))


def default_connections_file() -> Path:
    override = os.getenv("ENDLESS_CONNECTIONS_FILE")
    return Path(override) if override else user_data_dir() / "connection.json"


class ConnectionStore:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = RLock()
        #: Serializes every operation that changes an assistant grant together with its keychain entry (grant, revoke,
        #: endpoint edit, delete). Held across keychain calls, so it is separate from the short-lived ``_lock``.
        self.mcp_lock = RLock()
        self.grants_changed = Condition(self._lock)
        self._connections: list[ConnectionProfile] = []
        self._loaded = False

    def exists(self) -> bool:
        return self.path.is_file()

    def load(self) -> list[ConnectionProfile]:
        """Read the saved profiles."""
        with self._lock:
            self._connections = []
            if self.path.is_file():
                data = json.loads(self.path.read_text(encoding="utf-8") or "{}")
                entries = data.get("connections", data if isinstance(data, list) else [])
                self._connections = [ConnectionProfile.from_json(entry) for entry in entries if isinstance(entry, dict)]
            self._loaded = True
            return list(self._connections)

    def save(self) -> None:
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            payload = {"version": STORE_VERSION, "connections": [asdict(c) for c in self._connections]}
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
                    if not updated.same_endpoint(current):
                        updated = replace(updated, mcpUsername="", assistantUsername="",
                                          mcpAccess="none", mcpLabel="", mcpId="", mcpKeys=(), mcpPasswordSaved=False,
                                          assistantAccess="none", assistantId="", assistantPasswordSaved=False)
                    if current.type != profile.type:
                        raise ValueError("The engine of an existing profile cannot be changed.")
                    self._connections[index] = updated
                    try:
                        self.save()
                    except OSError:
                        self._connections[index] = current
                        raise
                    self.grants_changed.notify_all()
                    return updated
            return None

    def set_mcp_access(self, connection_id: str, access: str, label: str = "",
                       mcp_id: str | None = None, *, password_saved: bool = False, username: str = "") -> ConnectionProfile | None:
        return self._set_access(connection_id, access, mcp_id, label=label, password_saved=password_saved, username=username)

    def set_assistant_access(self, connection_id: str, access: str, *, assistant_id: str | None = None,
                             password_saved: bool = False, username: str = "") -> ConnectionProfile | None:
        return self._set_access(connection_id, access, assistant_id, label=None, password_saved=password_saved, username=username)

    def _set_access(self, connection_id: str, access: str, grant_id: str | None, *, label: str | None,
                    password_saved: bool, username: str) -> ConnectionProfile | None:
        """Only external grants have a label. A blank label gets a neutral name, which must not count other connections."""
        if access not in MCP_GRANTABLE_LEVELS:
            raise ValueError(f"Assistant access '{access}' cannot be granted.")
        with self._lock:
            for index, current in enumerate(self.list()):
                if current.id != connection_id:
                    continue
                grant = "" if access == "none" else grant_id or secrets.token_hex(8)
                saved = bool(grant) and password_saved
                if label is None:
                    updated = replace(current, assistantAccess=access, assistantId=grant, assistantPasswordSaved=saved,
                                      assistantUsername=username if grant else "")
                else:
                    cleaned = label.strip()[:120].strip() if grant else ""
                    if grant and not cleaned:
                        cleaned = f"{current.type} connection"
                    updated = replace(current, mcpAccess=access, mcpId=grant, mcpLabel=cleaned, mcpPasswordSaved=saved,
                                      mcpUsername=username if grant else "", mcpKeys=current.mcpKeys if grant else ())
                self._connections[index] = updated
                try:
                    self.save()
                except OSError:
                    self._connections[index] = current
                    raise
                self.grants_changed.notify_all()
                return updated
            return None

    def add_mcp_key(self, connection_id: str) -> str | None:
        """Create the key of one client configuration and keep only its hash. None unless external access is on."""
        with self._lock:
            for index, current in enumerate(self.list()):
                if current.id != connection_id or current.mcpAccess == "none":
                    continue
                key = secrets.token_hex(32)
                keys = (*current.mcpKeys, mcp_key_hash(connection_id, key))[-MAX_MCP_KEYS:]
                self._connections[index] = replace(current, mcpKeys=keys)
                try:
                    self.save()
                except OSError:
                    self._connections[index] = current
                    raise
                self.grants_changed.notify_all()  # the oldest key may have given way
                return key
            return None

    def remove(self, connection_id: str) -> bool:
        with self._lock:
            previous = self.list()
            remaining = [c for c in previous if c.id != connection_id]
            if len(remaining) == len(previous):
                return False
            self._connections = remaining
            try:
                self.save()
            except OSError:
                self._connections = previous
                raise
            self.grants_changed.notify_all()
            return True

    def touch(self, connection_id: str) -> None:
        with self._lock:
            now = int(time.time())
            self._connections = [replace(c, lastConnected=now) if c.id == connection_id else c for c in self.list()]
            self.save()
