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

"""Reading what a MySQL or MariaDB account may do from ``SHOW GRANTS`` text.

MySQL has no database-enforced read-only account mode, so the MCP tools refuse ``run_query`` unless the account holds nothing
but harmless privileges. The check is an allowlist: a privilege this module does not know is treated as a write privilege.
The grant lines of MariaDB contain a password hash; nothing here ever puts a line into a message.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass

#: Privileges that cannot change data or schema. Everything else (INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, INDEX, TRIGGER,
#: EVENT, EXECUTE, ALTER/CREATE ROUTINE, FILE, SUPER, LOCK TABLES, CREATE TEMPORARY TABLES, ALL PRIVILEGES, PROXY, every
#: ``*_ADMIN`` and other dynamic privilege, ...) makes the account unfit for ``run_query``.
SAFE_PRIVILEGES = frozenset({
    "USAGE", "SELECT", "SHOW VIEW", "SHOW DATABASES", "PROCESS", "REFERENCES", "SHOW_ROUTINE",
    "REPLICATION CLIENT", "BINLOG MONITOR", "REPLICA MONITOR", "SLAVE MONITOR",
})
GRANT_OPTION = "GRANT OPTION"
MAX_ROLES = 50
_MASK = "\0"
_IDENTIFIER = re.compile(r"^\s*`((?:[^`]|``)*)`(?:@`((?:[^`]|``)*)`)?\s*$")


class UnreadableGrantError(ValueError):
    """A grant line this module cannot interpret; the caller must refuse (fail closed). Never carries the line."""


@dataclass(frozen=True)
class Role:
    name: str
    host: str | None = None

    def quoted(self) -> str:
        def quote(part: str) -> str:
            return "`" + part.replace("`", "``") + "`"

        return quote(self.name) + (f"@{quote(self.host)}" if self.host is not None else "")


@dataclass(frozen=True)
class GrantLine:
    privileges: tuple[str, ...] = ()
    roles: tuple[Role, ...] = ()
    grant_option: bool = False


def _mask(text: str) -> str:
    """Same-length copy with quoted text and parenthesised lists blanked, so keywords are found only at the top level."""
    out: list[str] = []
    quote = ""
    depth = 0
    i, n = 0, len(text)
    while i < n:
        char = text[i]
        if quote:
            out.append(_MASK)
            if quote != "`" and char == "\\" and i + 1 < n:
                out.append(_MASK)
                i += 2
                continue
            if char == quote:
                if i + 1 < n and text[i + 1] == quote:
                    out.append(_MASK)
                    i += 2
                    continue
                quote = ""
        elif char in "`'\"":
            quote = char
            out.append(_MASK)
        elif char == "(":
            depth += 1
            out.append(_MASK)
        elif char == ")":
            depth -= 1
            if depth < 0:
                raise UnreadableGrantError("unbalanced parentheses")
            out.append(_MASK)
        else:
            out.append(_MASK if depth else char)
        i += 1
    if quote or depth:
        raise UnreadableGrantError("unbalanced quotes or parentheses")
    return "".join(out)


def _split_commas(masked: str) -> list[tuple[int, int]]:
    spans, start = [], 0
    for index, char in enumerate(masked):
        if char == ",":
            spans.append((start, index))
            start = index + 1
    spans.append((start, len(masked)))
    return spans


def parse_role(text: str) -> Role:
    match = _IDENTIFIER.match(text)
    if match is None:
        raise UnreadableGrantError("unreadable role name")
    host = match.group(2)
    return Role(match.group(1).replace("``", "`"), host.replace("``", "`") if host is not None else None)


def parse_role_list(text: str) -> list[Role]:
    """Roles of ``@@mandatory_roles`` (``role@host`` or backtick-quoted, comma separated). An empty value means none."""
    if not text.strip():
        return []
    roles = []
    for start, end in _split_commas(_mask(text)):
        item = text[start:end].strip()
        if item.startswith("`"):
            roles.append(parse_role(item))
        elif "@" in item and item.split("@", 1)[0]:
            name, host = item.rsplit("@", 1)
            roles.append(Role(name.strip(), host.strip() or "%"))
        elif item:
            roles.append(Role(item))
        else:
            raise UnreadableGrantError("empty role name")
    return roles


def parse_grant(line: str) -> GrantLine | None:
    """One ``SHOW GRANTS`` line: its privileges or the roles it grants; ``None`` for lines that grant nothing.

    ``REVOKE`` lines (MySQL partial revokes) are ignored, which can only make the verdict stricter.
    """
    text = line.strip()
    head = text[:16].upper()
    if head.startswith("REVOKE ") or head.startswith("SET DEFAULT ROLE"):
        return None
    if not head.startswith("GRANT "):
        raise UnreadableGrantError("unknown statement")
    masked = _mask(text)
    on = re.search(r"\sON\s", masked)
    to = re.search(r"\sTO\s", masked[on.end():] if on else masked)
    if to is None:
        raise UnreadableGrantError("no grantee")
    to_start = (on.end() if on else 0) + to.start()
    if on is None:
        roles = [parse_role(text[6 + start:6 + end]) for start, end in _split_commas(masked[6:to_start])]
        if not roles or len(roles) > MAX_ROLES:
            raise UnreadableGrantError("role list")
        return GrantLine(roles=tuple(roles))
    names = []
    for start, end in _split_commas(masked[6:on.start()]):
        name = " ".join(masked[6 + start:6 + end].replace(_MASK, "").split()).upper()
        if not name:
            raise UnreadableGrantError("empty privilege")
        names.append(name)
    tail = " ".join(masked[to_start:].replace(_MASK, " ").split()).upper()
    return GrantLine(privileges=tuple(names), grant_option=GRANT_OPTION in tail)


def unsafe_privileges(lines: Iterable[GrantLine]) -> list[str]:
    """Sorted names of every privilege outside ``SAFE_PRIVILEGES`` (and GRANT OPTION) the lines carry."""
    found: set[str] = set()
    for line in lines:
        found.update(name for name in line.privileges if name not in SAFE_PRIVILEGES)
        if line.grant_option:
            found.add(GRANT_OPTION)
    return sorted(found)
