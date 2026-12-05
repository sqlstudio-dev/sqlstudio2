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

"""Table designer requests for a SQL session, using its plugin's designer.

Everything that reads the database runs on the session's own connection under its execution lock, and waits at most
``LOCK_TIMEOUT_SECONDS`` behind a running query before answering ``busy``: server discovery (once per session), table
definitions, DDL, and the columns of tables a plan's foreign keys reference. Nothing here executes DDL; the editor runs
the plan's statements through the normal execute endpoint after the user confirmed them.
"""

import logging
from collections.abc import Callable
from typing import Any, TypeVar

from app.database.session import SqlSession
from app.models.responses import draft_to_json
from app.plugins.base import MetadataRequest, UnsupportedCapabilityError
from app.plugins.table_designer import DesignerContext, Issue, TableDesigner, TableDraft

logger = logging.getLogger(__name__)

#: How long a request waits for a running query on the same session before reporting the session busy.
LOCK_TIMEOUT_SECONDS = 2.0
T = TypeVar("T")


class DesignerUnavailable(Exception):
    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


def _failure(reason: str, message: str) -> dict[str, Any]:
    return {"type": "error", "error": {"reason": reason, "message": message}}


def _designer(session: SqlSession) -> TableDesigner:
    designer = session.plugin.table_designer()
    if designer is None:
        raise DesignerUnavailable("unsupported", f"Designing tables is not available for {session.plugin.name} connections.")
    return designer


def _locked(session: SqlSession, lock_timeout: float, read: Callable[[], T]) -> T:
    """Runs ``read`` on the session's connection under its lock, translating driver errors."""
    if not session.lock.acquire(timeout=lock_timeout):
        raise DesignerUnavailable("busy", "The session is busy running a query. Try again when it finishes.")
    try:
        if session.closed:
            raise DesignerUnavailable("disconnected", "The database session is closed. Reconnect to design tables.")
        try:
            return read()
        except (DesignerUnavailable, UnsupportedCapabilityError):
            raise
        except LookupError as error:
            raise DesignerUnavailable("missing", str(error)) from error
        except Exception as error:
            details = session.plugin.error_details(error)
            if details is None:
                logger.exception("Table designer request failed")
                raise DesignerUnavailable("failed", "Reading from the server failed unexpectedly.") from error
            raise DesignerUnavailable(session.plugin.metadata_failure(error), str(details["message"])) from error
    finally:
        session.lock.release()


def _context(session: SqlSession, designer: TableDesigner, refresh: bool, lock_timeout: float) -> DesignerContext:
    context = session.designer_context
    if isinstance(context, DesignerContext) and not refresh:
        return context
    context = _locked(session, lock_timeout, lambda: designer.discover(session.connection))
    session.designer_context = context
    return context


def _respond(build: Callable[[], dict[str, Any]]) -> dict[str, Any]:
    try:
        return build()
    except DesignerUnavailable as error:
        return _failure(error.reason, str(error))
    except UnsupportedCapabilityError as error:
        return _failure("unsupported", str(error))


def designer_capabilities(session: SqlSession, refresh: bool = False, lock_timeout: float = LOCK_TIMEOUT_SECONDS) -> dict[str, Any]:
    """``{"type": "capabilities", "capabilities": {...}}`` or ``{"type": "error", "error": {"reason", "message"}}``."""
    def build() -> dict[str, Any]:
        designer = _designer(session)
        return {"type": "capabilities", "capabilities": designer.capabilities(_context(session, designer, refresh, lock_timeout)).to_json()}
    return _respond(build)


def _references(session: SqlSession, draft: TableDraft, lock_timeout: float) -> dict[tuple[str, str], list[dict[str, Any]]]:
    """Columns of the other tables the draft's foreign keys reference; tables that cannot be read are left out."""
    wanted = {(key.referenced_schema or draft.schema, key.referenced_table) for key in draft.foreign_keys if key.referenced_table}
    wanted.discard((draft.schema, draft.name))
    if not wanted or not session.plugin.schema_browser():
        return {}

    def read() -> dict[tuple[str, str], list[dict[str, Any]]]:
        found: dict[tuple[str, str], list[dict[str, Any]]] = {}
        for schema, table in wanted:
            try:
                page = session.plugin.metadata(session.connection, MetadataRequest(kind="columns", schema=schema, table=table, limit=1000))
            except Exception as error:  # an unreadable table is reported by the server when the key is created
                if session.plugin.error_details(error) is None:
                    raise
                continue
            if page.items:
                found[(schema, table)] = page.items
        return found
    return _locked(session, lock_timeout, read)


def _plan_json(plan) -> dict[str, Any]:
    return {"type": "plan", "issues": [issue.to_json() for issue in plan.issues], "statements": plan.statements,
            "warnings": [warning.to_json() for warning in plan.warnings], "script": plan.script}


def designer_plan(session: SqlSession, draft: TableDraft, original: TableDraft | None = None,
                  lock_timeout: float = LOCK_TIMEOUT_SECONDS) -> dict[str, Any]:
    """``{"type": "plan", "issues", "statements", "warnings", "script"}``: CREATE for a new draft, or ALTER from ``original``."""
    def build() -> dict[str, Any]:
        designer = _designer(session)
        context = _context(session, designer, False, lock_timeout)
        references = _references(session, draft, lock_timeout) if draft.foreign_keys else None
        return _plan_json(designer.plan(context, draft, original, references))
    return _respond(build)


def designer_definition(session: SqlSession, schema: str, table: str, lock_timeout: float = LOCK_TIMEOUT_SECONDS) -> dict[str, Any]:
    """``{"type": "definition", "definition": <draft JSON>}``: an existing table as the designer edits it."""
    def build() -> dict[str, Any]:
        designer = _designer(session)
        context = _context(session, designer, False, lock_timeout)
        draft = _locked(session, lock_timeout, lambda: designer.read_table(session.connection, context, schema, table))
        return {"type": "definition", "definition": draft_to_json(draft)}
    return _respond(build)


def designer_ddl(session: SqlSession, schema: str, table: str, lock_timeout: float = LOCK_TIMEOUT_SECONDS) -> dict[str, Any]:
    """``{"type": "ddl", "script": ...}``: the statements that would create the existing table."""
    def build() -> dict[str, Any]:
        designer = _designer(session)
        context = _context(session, designer, False, lock_timeout)
        return {"type": "ddl", "script": _locked(session, lock_timeout, lambda: designer.table_ddl(session.connection, context, schema, table))}
    return _respond(build)


def designer_rename(session: SqlSession, schema: str, table: str, new_name: str, lock_timeout: float = LOCK_TIMEOUT_SECONDS) -> dict[str, Any]:
    """A plan that renames a table; validated like a draft's table name. Runs nothing."""
    def build() -> dict[str, Any]:
        designer = _designer(session)
        context = _context(session, designer, False, lock_timeout)
        capabilities = designer.capabilities(context)
        problem = designer.identifier_problem(new_name, capabilities, "table") or (
            "Enter a different name." if new_name == table else None)
        if problem:
            return {"type": "plan", "issues": [Issue("name", problem).to_json()], "statements": [], "warnings": [], "script": ""}
        statements = designer.rename_table(context, schema, table, new_name)
        return {"type": "plan", "issues": [], "statements": statements, "script": designer.script(statements),
                "warnings": [{"severity": "caution", "message": f"Code and views that use {table} must be updated to the new name."}]}
    return _respond(build)


def session_designer(session: SqlSession, lock_timeout: float = LOCK_TIMEOUT_SECONDS) -> tuple[TableDesigner, DesignerContext]:
    """The session's table designer and its discovered server context; raises :class:`DesignerUnavailable`."""
    designer = _designer(session)
    return designer, _context(session, designer, False, lock_timeout)


def run_locked(session: SqlSession, read: Callable[[], T], lock_timeout: float = LOCK_TIMEOUT_SECONDS) -> T:
    """Runs ``read`` on the session's connection under its lock; driver errors become :class:`DesignerUnavailable`."""
    return _locked(session, lock_timeout, read)
