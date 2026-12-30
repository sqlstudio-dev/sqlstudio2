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

import hashlib
import json
import logging
import os
import sys
from dataclasses import asdict

import keyring
from keyring.backends import chainer, fail, null
from keyring.errors import KeyringError, PasswordDeleteError

from app.database.connection_store import ConnectionProfile

KEYCHAIN_SERVICE = "SQLStudio2"
WINDOWS_CREDENTIAL_BYTES = 2560  # CRED_MAX_CREDENTIAL_BLOB_SIZE, including the binding
#: Fallback for machines without a usable keychain: ``SQLSTUDIO_PASSWORD_<grant ID>`` in the backend environment.
PASSWORD_ENV_PREFIX = "SQLSTUDIO_PASSWORD_"

logger = logging.getLogger(__name__)


class KeychainUnavailableError(RuntimeError):
    """The system keychain cannot be used (no backend, locked, or the write failed)."""


class PasswordBindingError(ValueError):
    """A present entry must never fall back to another password source."""

    def __init__(self) -> None:
        super().__init__("The saved password cannot be used. Enter the password again in AI agent access.")


def _entry_prefix(grant_id: str, profile: ConnectionProfile) -> str:
    # Keep even very long paths and parameters out of the keychain. Ordering of parameter keys is immaterial.
    identity = json.dumps([grant_id, profile.id, profile.endpoint()], default=asdict, sort_keys=True, separators=(",", ":"))
    return "v1:" + hashlib.sha256(identity.encode("ascii")).hexdigest() + ":"


def _bound_password(entry: str | None, grant_id: str, profile: ConnectionProfile) -> str | None:
    if entry is None:
        return None
    prefix = _entry_prefix(grant_id, profile)
    if not isinstance(entry, str) or not entry.startswith(prefix) or len(entry) == len(prefix):
        raise PasswordBindingError()
    return entry[len(prefix):]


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


def store_password(mcp_id: str, profile: ConnectionProfile, password: str) -> None:
    entry = _entry_prefix(mcp_id, profile) + password
    if sys.platform == "win32" and len(entry.encode("utf-16-le")) > WINDOWS_CREDENTIAL_BYTES:
        raise KeychainUnavailableError("The password is too long for Windows Credential Manager.")
    if not usable_backend():
        raise KeychainUnavailableError("No usable system keychain was found on this machine.")
    try:
        keyring.set_password(KEYCHAIN_SERVICE, mcp_id, entry)
    except Exception:  # Backend failures can include the entire entry in the diagnostic.
        raise KeychainUnavailableError("The system keychain refused to store the password.") from None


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


def read_password(mcp_id: str, profile: ConnectionProfile) -> str | None:
    """Return a verified password, or None for a missing or unreadable keychain entry."""
    try:
        entry = keyring.get_password(KEYCHAIN_SERVICE, mcp_id)
    except Exception as error:  # noqa: BLE001 - a missing backend, a locked keychain and a refused prompt all mean "no entry"
        logger.warning("Could not read the keychain entry of an assistant grant (%s).", type(error).__name__)
        return None
    return _bound_password(entry, mcp_id, profile)


def load_password(mcp_id: str, profile: ConnectionProfile) -> str | None:
    """Like ``read_password``, but an unreadable keychain raises instead of looking like a missing entry."""
    if not usable_backend():
        raise KeychainUnavailableError("No usable system keychain was found on this machine.")
    try:
        entry = keyring.get_password(KEYCHAIN_SERVICE, mcp_id)
    except Exception:  # Backends raise arbitrary errors for a locked keychain or a refused prompt.
        raise KeychainUnavailableError("The saved password could not be read from the system keychain.") from None
    return _bound_password(entry, mcp_id, profile)


def resolve_password(mcp_id: str, profile: ConnectionProfile) -> str:
    """Password for a grant: keychain entry, else ``SQLSTUDIO_PASSWORD_<grant ID>``, else empty (password-less login)."""
    stored = read_password(mcp_id, profile)
    if stored is not None:
        return stored
    return os.environ.get(PASSWORD_ENV_PREFIX + mcp_id, "")
