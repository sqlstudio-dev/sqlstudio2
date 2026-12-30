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

"""Per-launch rendezvous for the desktop backend and the isolated stdio process."""

import hashlib
import hmac
import json
import logging
import os
import re
import tempfile
from pathlib import Path

from app.user_data import user_data_dir

logger = logging.getLogger(__name__)
PROOF_PATH = "/api/mcp/proof"
SCOPE_ARGUMENT = "--connection"
COPY_AGAIN = "Copy the client configuration again from the connection's AI agent access dialog in SQL Studio 2."


def connection_scope(connection_id: str) -> str:
    """Name one saved connection in a client configuration, for as long as the connection exists.

    A digest, because the ID of an imported connection can contain its host."""
    return hashlib.sha256(b"SQLStudio2 MCP scope v1\0" + connection_id.encode("utf-8")).hexdigest()[:32]


def is_scope(value: str) -> bool:
    return re.fullmatch(r"[0-9a-f]{32}", value) is not None


def channel_proof(token: bytes, nonce: bytes) -> bytes:
    """Bind the desktop's proof to this bridge challenge and protocol."""
    return hmac.digest(token, b"SQLStudio2 MCP backend v1\0" + nonce, "sha256")


def channel_file() -> Path:
    return user_data_dir() / "mcp-channel.json"


def publish_channel(port: int, token: str) -> None:
    path = channel_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    # mkstemp creates a private file before any secret is written.
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=".mcp-")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            json.dump({"version": 1, "port": port, "token": token}, stream)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def read_channel() -> tuple[int, str]:
    with channel_file().open(encoding="utf-8") as stream:
        data = json.loads(stream.read(1025))
    if not isinstance(data, dict) or type(data.get("version")) is not int or data["version"] != 1:
        raise ValueError("Invalid channel.")
    port, token = data.get("port"), data.get("token")
    if (type(port) is not int or not 1 <= port <= 65535
            or not isinstance(token, str) or not re.fullmatch(r"[0-9a-f]{64}", token)):
        raise ValueError("Invalid channel.")
    return port, token


def remove_channel(token: str) -> None:
    """Called while the desktop backend still has the exclusive data directory lock."""
    try:
        if read_channel()[1] == token:
            channel_file().unlink(missing_ok=True)
    except FileNotFoundError:
        pass
    except (OSError, ValueError, RecursionError):
        logger.warning("Could not clean up the MCP channel.")
