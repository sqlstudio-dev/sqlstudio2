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

"""Errors that reach the assistant."""

UNKNOWN_CONNECTION = "Unknown or unshared connection."
READ_ONLY_USER_HINT = "Set a read-only database user in AI agent access."
UNVERIFIED_ACCOUNT_MESSAGE = f"Cannot verify that the database user is read-only. {READ_ONLY_USER_HINT}"


class McpToolError(Exception):
    """A failure whose message is safe to show to an agent.

    The text is fixed or built from the agent's own input and the database's SQL diagnostics. It never contains a host,
    port, user, database name, password or connection string.
    """


class UnknownConnectionError(McpToolError):
    """A missing, ambiguous or revoked grant."""

    def __init__(self) -> None:
        super().__init__(UNKNOWN_CONNECTION)
