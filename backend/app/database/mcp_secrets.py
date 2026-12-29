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

"""System keychain entries for AI grants (service ``SQLStudio2``, account = ``mcpId`` or ``assistantId``).

Passwords never reach ``connection.json``, logs or API responses; error messages never include them.
"""

from __future__ import annotations

import logging
import os

import keyring
from keyring.backends import chainer, fail, null
from keyring.errors import KeyringError, PasswordDeleteError

KEYCHAIN_SERVICE = "SQLStudio2"
#: Fallback for machines without a usable keychain: ``SQLSTUDIO_PASSWORD_<grant ID>`` in the backend environment.
PASSWORD_ENV_PREFIX = "SQLSTUDIO_PASSWORD_"

logger = logging.getLogger(__name__)


class KeychainUnavailableError(RuntimeError):
    """The system keychain cannot be used (no backend, locked, or the write failed)."""


def usable_backend() -> bool:
    try:
        backend = keyring.get_keyring()
    except KeyringError:
        return False
    if isinstance(backend, (fail.Keyring, null.Keyring)):
        return False
    if isinstance(backend, chainer.ChainerBackend):
        return any(not isinstance(b, (fail.Keyring, null.Keyring)) for b in backend.backends)
    return True


def store_password(mcp_id: str, password: str) -> None:
    if not usable_backend():
        raise KeychainUnavailableError("No usable system keychain was found on this machine.")
    try:
        keyring.set_password(KEYCHAIN_SERVICE, mcp_id, password)
    except (KeyringError, OSError) as error:
        raise KeychainUnavailableError("The system keychain refused to store the password.") from error


def delete_password(mcp_id: str) -> None:
    """Remove the entry of a grant that no longer exists.

    A missing entry is not an error; any other failure is logged (class name only) and never raised.
    """
    if not mcp_id:
        return
    try:
        keyring.delete_password(KEYCHAIN_SERVICE, mcp_id)
    except PasswordDeleteError as error:
        # Missing entry (password-less grant) or a refused delete: only now read to tell them apart.
        try:
            missing = keyring.get_password(KEYCHAIN_SERVICE, mcp_id) is None
        except Exception:  # noqa: BLE001 - a failing read is itself a failed cleanup
            missing = False
        if not missing:
            logger.warning("Could not delete the keychain entry of an assistant grant (%s).", type(error).__name__)
    except Exception as error:  # noqa: BLE001 - backends raise arbitrary errors; the caller must not fail on cleanup
        logger.warning("Could not delete the keychain entry of an assistant grant (%s).", type(error).__name__)


def read_password(mcp_id: str) -> str | None:
    """The keychain entry of a grant, or None when there is none or the keychain cannot be read (class name logged only)."""
    try:
        return keyring.get_password(KEYCHAIN_SERVICE, mcp_id)
    except Exception as error:  # noqa: BLE001 - a missing backend, a locked keychain and a refused prompt all mean "no entry"
        logger.warning("Could not read the keychain entry of an assistant grant (%s).", type(error).__name__)
        return None


def load_password(mcp_id: str) -> str | None:
    """Like ``read_password``, but an unreadable keychain raises instead of looking like a missing entry."""
    if not usable_backend():
        raise KeychainUnavailableError("No usable system keychain was found on this machine.")
    try:
        return keyring.get_password(KEYCHAIN_SERVICE, mcp_id)
    except Exception as error:  # noqa: BLE001 - backends raise arbitrary errors for a locked keychain or a refused prompt
        raise KeychainUnavailableError("The saved password could not be read from the system keychain.") from error


def resolve_password(mcp_id: str) -> str:
    """Password for a grant: keychain entry, else ``SQLSTUDIO_PASSWORD_<grant ID>``, else empty (password-less login)."""
    stored = read_password(mcp_id)
    if stored is not None:
        return stored
    return os.environ.get(PASSWORD_ENV_PREFIX + mcp_id, "")
