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

MySQL has no database-enforced read-only account mode, so the assistant tools refuse ``run_query`` unless the account holds nothing
but harmless privileges. The check is an allowlist: a privilege this module does not know is refused.
The grant lines of MariaDB contain a password hash; nothing here ever puts a line into a message.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass

#: Privileges that cannot change data or schema. Everything else (INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, INDEX, TRIGGER,
#: EVENT, EXECUTE, ALTER/CREATE ROUTINE, FILE, SUPER, LOCK TABLES, CREATE TEMPORARY TABLES, ALL PRIVILEGES, PROXY, every
#: ``*_ADMIN`` and other dynamic privilege, ...) makes the account unfit for ``run_query``. ``PROCESS`` is left out on purpose:
#: it shows the SQL text of other sessions.
SAFE_PRIVILEGES = frozenset({
    "USAGE", "SELECT", "SHOW VIEW", "SHOW DATABASES", "REFERENCES", "SHOW_ROUTINE",
    "REPLICATION CLIENT", "BINLOG MONITOR", "REPLICA MONITOR", "SLAVE MONITOR",
})
#: Safe privileges that read object contents. They are unsafe on every database (``*.*``) and on the schemas below: ``mysql``
#: holds the password hashes of all accounts, ``performance_schema`` and ``sys`` show the SQL text of other sessions.
OBJECT_READ_PRIVILEGES = frozenset({"SELECT", "SHOW VIEW"})
PROTECTED_SCHEMAS = ("mysql", "performance_schema", "sys")
GRANT_OPTION = "GRANT OPTION"
MAX_ROLES = 50
_MASK = "\0"
_IDENTIFIER = re.compile(r"^\s*`((?:[^`]|``)*)`(?:@`((?:[^`]|``)*)`)?\s*$")
_TARGET = re.compile(r"^(?:(?:TABLE|PROCEDURE|FUNCTION)\s+)?(\*|`(?:[^`]|``)*`)\.(\*|`(?:[^`]|``)*`)$", re.IGNORECASE)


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
class Target:
    """The ``ON`` part of a grant: ``schema`` is ``None`` for ``*.*``; ``table`` is ``None`` for a whole schema."""

    schema: str | None
    table: str | None = None

    def reaches_protected(self) -> str | None:
        """Only database-level grants interpret % and _ as wildcards in the schema name."""
        if self.schema is None:
            return "*.*"
        if self.table is not None:
            name = self.schema.lower()
            return f"the {name} schema" if name in PROTECTED_SCHEMAS else None
        pattern = _schema_pattern(self.schema)
        return next((f"the {name} schema" for name in PROTECTED_SCHEMAS if pattern.fullmatch(name)), None)


@dataclass(frozen=True)
class GrantLine:
    privileges: tuple[str, ...] = ()
    roles: tuple[Role, ...] = ()
    grant_option: bool = False
    target: Target | None = None  #: only read for lines that carry an object-read privilege; ``None`` otherwise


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


def _schema_pattern(name: str) -> re.Pattern[str]:
    """A schema grant is a pattern: ``%`` and ``_`` are wildcards unless escaped with a backslash. Case is ignored (fail closed)."""
    parts: list[str] = []
    i = 0
    while i < len(name):
        char = name[i]
        if char == "\\" and i + 1 < len(name):
            parts.append(re.escape(name[i + 1]))
            i += 2
            continue
        parts.append(".*" if char == "%" else "." if char == "_" else re.escape(char))
        i += 1
    return re.compile("".join(parts), re.IGNORECASE | re.DOTALL)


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


def parse_target(text: str) -> Target:
    """``*.*``, ``db.*``, ``db.tbl`` (quoted with backticks, as ``SHOW GRANTS`` prints them), optionally after TABLE/PROCEDURE/FUNCTION."""
    match = _TARGET.match(text.strip())
    if match is None:
        raise UnreadableGrantError("unreadable grant target")

    def name(part: str) -> str | None:
        return None if part == "*" else part[1:-1].replace("``", "`")

    return Target(name(match.group(1)), name(match.group(2)))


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
    target = parse_target(text[on.end():to_start]) if OBJECT_READ_PRIVILEGES.intersection(names) else None
    return GrantLine(privileges=tuple(names), grant_option=GRANT_OPTION in tail, target=target)


def unsafe_privileges(lines: Iterable[GrantLine]) -> list[str]:
    """Sorted names of every privilege outside ``SAFE_PRIVILEGES`` (and GRANT OPTION) the lines carry, plus ``SELECT ON *.*`` style
    entries for a read privilege on every database or on a protected schema. Raw privilege names come from the server and must be filtered before logging."""
    found: set[str] = set()
    for line in lines:
        found.update(name for name in line.privileges if name not in SAFE_PRIVILEGES)
        where = line.target.reaches_protected() if line.target is not None else None
        if where is not None:
            found.update(f"{name} ON {where}" for name in line.privileges if name in OBJECT_READ_PRIVILEGES)
        if line.grant_option:
            found.add(GRANT_OPTION)
    return sorted(found)
