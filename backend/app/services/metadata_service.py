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

"""Schema browser metadata, read on a SQL session's own connection under its execution lock."""

import logging
from typing import Any

from app.database.session import SqlSession
from app.plugins.base import MetadataRequest, UnsupportedCapabilityError

logger = logging.getLogger(__name__)

#: How long a metadata request waits for a running query on the same session before reporting the session busy.
LOCK_TIMEOUT_SECONDS = 2.0


def _failure(reason: str, message: str) -> dict[str, Any]:
    return {"type": "error", "error": {"reason": reason, "message": message}}


def fetch_metadata(session: SqlSession, request: MetadataRequest, lock_timeout: float = LOCK_TIMEOUT_SECONDS) -> dict[str, Any]:
    """Return ``{"type": "metadata", "items", "hasMore"}`` or ``{"type": "error", "error": {"reason", "message"}}``."""
    plugin = session.plugin
    if not plugin.schema_browser():
        return _failure("unsupported", f"{plugin.name} connections do not support schema browsing.")
    # Never wait behind a long user query: the browser shows the session as busy and can retry.
    if not session.lock.acquire(timeout=lock_timeout):
        return _failure("busy", "The session is busy running a query. Try again when it finishes.")
    try:
        if session.closed:
            return _failure("disconnected", "The database session is closed. Reconnect to browse schemas.")
        page = plugin.metadata(session.connection, request)
    except UnsupportedCapabilityError as error:
        return _failure("unsupported", str(error))
    except Exception as error:
        details = plugin.error_details(error)
        if details is None:
            logger.exception("Schema metadata request failed (%s)", request.kind)
            return _failure("failed", "Reading schema metadata failed unexpectedly.")
        return _failure(plugin.metadata_failure(error), str(details["message"]))
    finally:
        session.lock.release()
    return {"type": "metadata", "items": page.items, "hasMore": page.has_more}
