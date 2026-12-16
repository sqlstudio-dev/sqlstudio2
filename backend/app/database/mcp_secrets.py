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

"""System keychain entries for connections shared with MCP clients (service ``SQLStudio2``, account = ``mcpId``).

Passwords never reach ``connection.json``, logs or API responses; error messages never include them.
"""

from __future__ import annotations

import logging

import keyring
from keyring.backends import fail
from keyring.errors import KeyringError, PasswordDeleteError

KEYCHAIN_SERVICE = "SQLStudio2"

logger = logging.getLogger(__name__)


class KeychainUnavailableError(RuntimeError):
    """The system keychain cannot be used (no backend, locked, or the write failed)."""


def _usable_backend() -> bool:
    try:
        return not isinstance(keyring.get_keyring(), fail.Keyring)
    except KeyringError:
        return False


def store_password(mcp_id: str, password: str) -> None:
    if not _usable_backend():
        raise KeychainUnavailableError("No usable system keychain was found on this machine.")
    try:
        keyring.set_password(KEYCHAIN_SERVICE, mcp_id, password)
    except KeyringError as error:
        raise KeychainUnavailableError("The system keychain refused to store the password.") from error


def delete_password(mcp_id: str) -> None:
    """Remove the entry for a grant that no longer exists; a missing entry or unusable keychain is not an error here."""
    if not mcp_id:
        return
    try:
        keyring.delete_password(KEYCHAIN_SERVICE, mcp_id)
    except PasswordDeleteError:
        pass  # no entry (password-less grant)
    except KeyringError as error:
        logger.warning("Could not delete the keychain entry of a revoked MCP grant (%s).", type(error).__name__)
