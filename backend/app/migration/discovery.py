"""Read-only discovery for the migration wizard: server probes, schema lists and source introspection.

Everything here reads catalogs on a wizard-owned SQL session, under the session's lock, through the connector plugin.
Nothing writes to any database. Table definitions are the table designer's drafts, the representation Modeling uses.
"""

import logging
from collections.abc import Callable
from typing import Any, TypeVar

from app.database.session import SqlSession
from app.migration.jobs import JobControl
from app.models.responses import draft_to_json
from app.plugins.base import MetadataRequest, UnsupportedCapabilityError
from app.services.table_designer_service import DesignerUnavailable, run_locked, session_designer

log = logging.getLogger(__name__)
T = TypeVar("T")

#: Migration jobs wait this long for the session; only the wizard uses its sessions, so contention means a stuck read.
LOCK_TIMEOUT_SECONDS = 30.0
PAGE_SIZE = 500
MAX_LISTED = 50_000
#: Whether DDL can be rolled back as part of a transaction, by SQL dialect. MySQL commits implicitly around DDL.
TRANSACTIONAL_DDL = {"tsql": True, "mysql": False}
OBJECT_KINDS = ("tables", "views", "procedures", "functions")
NOT_READ = ("User-defined types, synonyms, events, partition functions and permissions are not read by the migration wizard.")


class ProbeFailed(Exception):
    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


def _locked(session: SqlSession, read: Callable[[], T]) -> T:
    return run_locked(session, read, LOCK_TIMEOUT_SECONDS)


def probe(session: SqlSession, role: str) -> dict[str, Any]:
    """Version, capabilities, identity and privilege checks of a session's server. Raises :class:`ProbeFailed`."""
    plugin = session.plugin
    if not plugin.migration_support():
        raise ProbeFailed("unsupported", f"{plugin.name} connections cannot take part in a migration yet.")
    try:
        designer, context = session_designer(session, LOCK_TIMEOUT_SECONDS)
        details = _locked(session, lambda: plugin.migration_probe(session.connection, role))
    except DesignerUnavailable as error:
        raise ProbeFailed(error.reason, str(error)) from error
    except UnsupportedCapabilityError as error:
        raise ProbeFailed("unsupported", str(error)) from error
    capabilities = designer.capabilities(context)
    dialect = plugin.sql_dialect or capabilities.dialect
    return {
        "engine": plugin.id, "engineName": plugin.name, "product": context.product, "version": context.version_text,
        "versionNumbers": list(context.version), "edition": context.edition, "dialect": dialect,
        "capabilities": {
            "schemaBrowser": plugin.schema_browser(),
            "tableDefinitions": True,
            "queryCancellation": bool(plugin.visualization_capabilities().get("queryCancellation")),
            "transactionalDdl": TRANSACTIONAL_DDL.get(dialect, False),
            "caseInsensitiveNames": capabilities.case_insensitive_names,
            "maxIdentifierLength": capabilities.max_identifier_length,
        },
        "warnings": list(context.warnings), **details,
    }


def _page_through(session: SqlSession, control: JobControl, kind: str, schema: str | None = None) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    while True:
        control.check_cancelled()
        request = MetadataRequest(kind=kind, schema=schema, offset=len(items), limit=PAGE_SIZE)
        page = _locked(session, lambda: session.plugin.metadata(session.connection, request))
        items.extend(page.items)
        if not page.has_more:
            return items
        if not page.items or len(items) >= MAX_LISTED:
            raise RuntimeError(f"The {kind} list of {schema or 'the server'} is too large to read.")


def _catalog(session: SqlSession) -> str | None:
    """The database that holds schemas on engines with database.schema namespaces (SQL Server), else ``None``."""
    if session.plugin.sql_dialect != "tsql":
        return None
    _, context = session_designer(session, LOCK_TIMEOUT_SECONDS)
    return context.details.get("database") or session.profile.database or None


def _schemas(session: SqlSession, control: JobControl, label: str) -> dict[str, Any]:
    system = {name.casefold() for name in session.plugin.migration_system_schemas()}
    control.log("info", f"Reading the schema list of the {label} ({session.profile.name}).")
    items = _page_through(session, control, "schemas")
    schemas = [{"name": item["name"], "system": item["name"].casefold() in system,
                **{key: item[key] for key in ("charset", "collation") if item.get(key)}} for item in items]
    control.log("info", f"The {label} has {len(schemas)} schemas ({sum(item['system'] for item in schemas)} owned by the server).")
    return {"engine": session.plugin.id, "catalog": _catalog(session), "schemas": schemas}


def list_schemas(source: SqlSession, target: SqlSession | None) -> Callable[[JobControl], dict[str, Any]]:
    """Job work: the schema lists of the source and, for collision checks, the target."""
    def work(control: JobControl) -> dict[str, Any]:
        control.progress(0, 2 if target else 1, "source")
        result = {"source": _wrapped(lambda: _schemas(source, control, "source"))}
        if target is not None:
            control.progress(1, 2, "target")
            result["target"] = _wrapped(lambda: _schemas(target, control, "target"))
        control.progress(2 if target else 1, None)
        return result
    return work


def _wrapped(read: Callable[[], T]) -> T:
    """Driver and lock failures stop the job with the server's message."""
    try:
        return read()
    except DesignerUnavailable as error:
        raise RuntimeError(str(error)) from error


def _object_failure(session: SqlSession, error: Exception) -> tuple[str, str]:
    """(reason, message) for an object that could not be read; connection loss stops the job instead."""
    if isinstance(error, DesignerUnavailable):
        if error.reason in ("disconnected", "busy"):
            raise RuntimeError(str(error)) from error
        return error.reason, str(error)
    if isinstance(error, UnsupportedCapabilityError):
        return "unsupported", str(error)
    details = session.plugin.error_details(error)
    if details is None:
        raise error
    return session.plugin.metadata_failure(error), str(details["message"])


def introspect(source: SqlSession, schemas: list[str]) -> Callable[[JobControl], dict[str, Any]]:
    """Job work: every supported object of ``schemas`` with full definitions. Objects that fail are reported, not dropped."""
    def work(control: JobControl) -> dict[str, Any]:
        plugin = source.plugin
        designer, context = _wrapped(lambda: session_designer(source, LOCK_TIMEOUT_SECONDS))
        catalog = _wrapped(lambda: _catalog(source))
        listings: list[tuple[str, dict[str, list[dict[str, Any]]]]] = []
        for schema in schemas:
            control.log("info", f"Listing the objects of {schema}.")
            listing = {kind: _wrapped(lambda kind=kind: _page_through(source, control, kind, schema)) for kind in OBJECT_KINDS}
            listings.append((schema, listing))
        total = sum(len(items) for _, listing in listings for items in listing.values())
        control.log("info", f"Reading {total} objects from {len(schemas)} schemas.")
        done = 0
        result_schemas = []
        for schema, listing in listings:
            tables, views, routines = [], [], []
            for item in listing["tables"]:
                control.check_cancelled()
                control.progress(done, total, f"{schema}.{item['name']}")
                tables.append(_table(source, control, designer, context, schema, item))
                done += 1
            for kind, collection in (("view", views), ("procedure", routines), ("function", routines)):
                for item in listing["views" if kind == "view" else kind + "s"]:
                    control.check_cancelled()
                    control.progress(done, total, f"{schema}.{item['name']}")
                    collection.append(_module(source, control, kind, schema, item))
                    done += 1
            try:
                sequences = _locked(source, lambda: plugin.migration_sequences(source.connection, schema))
            except Exception as error:  # noqa: BLE001 - classified like any other object failure
                reason, message = _object_failure(source, error)
                control.log("warning", f"The sequences of {schema} could not be read ({reason}): {message}")
                sequences = []
            result_schemas.append({"name": schema, "tables": tables, "views": views, "routines": routines, "sequences": sequences})
            control.log("info", f"{schema}: {len(tables)} tables, {len(views)} views, {len(routines)} routines, {len(sequences)} sequences.")
        control.progress(done, total, None)
        return {"engine": plugin.id, "catalog": catalog, "product": context.product, "version": context.version_text,
                "schemas": result_schemas, "notes": [NOT_READ]}
    return work


def _table(session: SqlSession, control: JobControl, designer: Any, context: Any, schema: str, item: dict[str, Any]) -> dict[str, Any]:
    entry: dict[str, Any] = {"name": item["name"], "estimatedRows": item.get("estimatedRows"), "comment": item.get("comment") or ""}
    label = f"{schema}.{item['name']}"
    try:
        draft = _locked(session, lambda: designer.read_table(session.connection, context, schema, item["name"]))
        checks = _locked(session, lambda: session.plugin.migration_check_constraints(session.connection, schema, item["name"]))
    except Exception as error:  # noqa: BLE001 - one unreadable table must not end the introspection
        reason, message = _object_failure(session, error)
        control.log("error", f"{label} could not be read ({reason}): {message}")
        return {**entry, "status": "failed", "error": message}
    definition = draft_to_json(draft)
    notes = [note for note in definition.get("origin", {}).get("notes", []) if isinstance(note, str)]
    # Computed columns take their type from the expression, so they have none to map.
    unmapped = [column["name"] for column in definition["columns"] if not column.get("typeId") and not column.get("computed")]
    if unmapped:
        notes.append("Columns with types the plugin could not map: " + ", ".join(unmapped) + ".")
    for note in notes:
        control.log("warning", f"{label}: {note}")
    return {**entry, "status": "warning" if notes else "ok", "definition": definition, "checks": checks, "notes": notes}


def _module(session: SqlSession, control: JobControl, kind: str, schema: str, item: dict[str, Any]) -> dict[str, Any]:
    entry: dict[str, Any] = {"name": item["name"], "kind": kind, "comment": item.get("comment") or ""}
    if item.get("returns"):
        entry["returns"] = item["returns"]
    label = f"{kind} {schema}.{item['name']}"
    try:
        definition = _locked(session, lambda: session.plugin.migration_object_definition(session.connection, schema, kind, item["name"]))
    except Exception as error:  # noqa: BLE001 - reported per object
        reason, message = _object_failure(session, error)
        control.log("error", f"The {label} could not be read ({reason}): {message}")
        return {**entry, "status": "failed", "error": message}
    if definition is None:
        note = "The login may not read its definition (encrypted, or missing VIEW DEFINITION / SHOW VIEW / SHOW_ROUTINE)."
        control.log("warning", f"The {label}: {note}")
        return {**entry, "status": "warning", "definition": None, "notes": [note]}
    return {**entry, "status": "ok", "definition": definition}
