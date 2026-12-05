"""Steps 10-12 of the migration wizard: check the target, run an approved plan on it, and record every effect durably.

The backend is authoritative. An execution runs only a plan whose content matches the fingerprint the user approved; it
re-checks the target's identity and existing objects immediately before the first write; it never drops anything that
was not explicitly confirmed. Every statement is written to an append-only journal (``<id>.jsonl``) before and after it
runs, so a restart leaves an *interrupted* execution whose last statement is *uncertain* — it is reconciled against the
target, never replayed. Statements run one at a time in autocommit: each successful statement is committed (MySQL commits
DDL implicitly anyway), so cancelling stops further work and reports what was applied; nothing is rolled back.
"""

import json
import logging
import os
import re
import threading
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic
from typing import Any

from app.database.session import SqlSession
from app.migration import sqltext
from app.migration.conversion import plan_fingerprint
from app.migration.jobs import JobCancelled, JobControl
from app.plugins.base import MetadataRequest
from app.services.table_designer_service import DesignerUnavailable, run_locked

log = logging.getLogger(__name__)

LOCK_TIMEOUT_SECONDS = 30.0
EXISTING_POLICIES = ("fail", "skip", "drop")
ERROR_POLICIES = ("stop", "continue")
#: Plan phases that schema-and-data migrations finish after the rows are copied: keys and triggers would slow or reject the load.
DEFERRED_PHASES = ("foreign-keys", "triggers")
_ID = re.compile(r"[0-9a-f-]{36}")


class ExecutionRefused(Exception):
    """The execution was not started, or stopped before its first write, for a reason the user must resolve."""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


# -- the plan ----------------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Entry:
    """One plan item: an object's statements in one phase."""

    key: str
    phase: str
    label: str
    kind: str
    schema: str
    name: str
    statements: tuple[str, ...]
    manual: bool = False
    routine_kind: str | None = None
    depends_on: tuple[str, ...] = ()
    constraints: tuple[str, ...] = ()

    @property
    def id(self) -> str:
        """Unique within a plan: an object has items in several phases (its table, then its keys)."""
        return f"{self.phase}:{self.key}"


def plan_entries(phases: list[dict[str, Any]]) -> list[Entry]:
    entries = []
    for phase in phases:
        for item in phase.get("items", []):
            entries.append(Entry(key=str(item["key"]), phase=str(phase["id"]), label=str(item.get("label") or item["key"]),
                                 kind=str(item.get("kind") or "table"), schema=str(item.get("schema") or ""), name=str(item.get("name") or ""),
                                 statements=tuple(str(statement) for statement in item.get("statements", [])), manual=bool(item.get("manual")),
                                 routine_kind=item.get("routineKind"), depends_on=tuple(item.get("dependsOn") or ()),
                                 constraints=tuple(item.get("constraints") or ())))
    return entries


def statements_of(entry: Entry, dialect: str) -> list[str]:
    """What runs for ``entry``: generated statements as they are, manual SQL split the way the dialect's tools split it."""
    if not entry.manual:
        return list(entry.statements)
    statements: list[str] = []
    for script in entry.statements:
        statements.extend(sqltext.split_script(script, "tsql" if dialect == "tsql" else "mysql"))
    return statements


# -- the target's catalog ----------------------------------------------------------------------------------------------

_OBJECT_LISTS = {"table": "tables", "view": "views", "procedure": "procedures", "function": "functions"}


class Catalog:
    """Which objects exist on the target, read per schema on demand under the session's lock."""

    def __init__(self, session: SqlSession) -> None:
        self.session = session
        self._names: dict[tuple[str, str], set[str]] = {}
        self._schemas: set[str] | None = None

    def _fold(self, name: str) -> str:
        return name.casefold()

    def _list(self, kind: str, schema: str | None) -> set[str]:
        plugin, names, offset = self.session.plugin, set(), 0
        while True:
            request = MetadataRequest(kind=kind, schema=schema, offset=offset, limit=500)
            page = run_locked(self.session, lambda: plugin.metadata(self.session.connection, request), LOCK_TIMEOUT_SECONDS)
            names.update(self._fold(str(item["name"])) for item in page.items)
            offset += len(page.items)
            if not page.has_more or not page.items:
                return names

    def schemas(self) -> set[str]:
        if self._schemas is None:
            self._schemas = self._list("schemas", None)
        return self._schemas

    def names(self, kind: str, schema: str) -> set[str]:
        key = (kind, self._fold(schema))
        if key not in self._names:
            if self._fold(schema) not in self.schemas():
                self._names[key] = set()
            elif kind == "sequence":
                rows = run_locked(self.session, lambda: self.session.plugin.migration_sequences(self.session.connection, schema), LOCK_TIMEOUT_SECONDS)
                self._names[key] = {self._fold(str(row["name"])) for row in rows}
            else:
                self._names[key] = self._list(_OBJECT_LISTS[kind], schema)
        return self._names[key]

    def forget(self) -> None:
        self._names.clear()
        self._schemas = None

    def exists(self, entry: Entry) -> bool | None:
        """Whether the object of ``entry`` exists; ``None`` when the catalog cannot tell (a trigger written by hand)."""
        if entry.kind == "schema":
            return self._fold(entry.name) in self.schemas()
        kind = entry.routine_kind if entry.kind == "routine" else entry.kind
        if kind not in (*_OBJECT_LISTS, "sequence"):
            return None
        return self._fold(entry.name) in self.names(kind, entry.schema)

    def foreign_keys(self, schema: str, table: str) -> set[str]:
        page = run_locked(self.session, lambda: self.session.plugin.metadata(self.session.connection, MetadataRequest(
            kind="foreignKeys", schema=schema, table=table, limit=10_000)), LOCK_TIMEOUT_SECONDS)
        return {self._fold(str(item["name"])) for item in page.items}


def _creates(entry: Entry) -> bool:
    """Whether the entry creates its object (rather than adding keys or triggers to a table created earlier)."""
    return entry.phase not in DEFERRED_PHASES


def check_target(session: SqlSession, expected: dict[str, Any], entries: list[Entry]) -> dict[str, Any]:
    """Identity, privileges and existing objects of the target, compared with what the plan expects. Reads catalogs only."""
    probe = run_locked(session, lambda: session.plugin.migration_probe(session.connection, "target"), LOCK_TIMEOUT_SECONDS)
    identity = probe["identity"]
    problems = []
    if str(identity.get("instance", "")).casefold() != str(expected.get("instance", "")).casefold():
        problems.append(f"The session is connected to {identity.get('instance')}, not to the target that was tested ({expected.get('instance')}).")
    if expected.get("database") is not None and str(identity.get("database") or "").casefold() != str(expected.get("database") or "").casefold():
        problems.append(f"The session uses database {identity.get('database')}, not {expected.get('database')}.")
    missing = [check["label"] for check in probe["checks"] if check["required"] and check["status"] == "missing"]
    if missing:
        problems.append("The target login lacks: " + ", ".join(missing) + ".")
    catalog = Catalog(session)
    existing, unknown = [], []
    for entry in entries:
        if entry.kind == "schema" or not _creates(entry):
            continue
        found = catalog.exists(entry)
        if found is None:
            unknown.append(entry.key)
        elif found:
            existing.append(entry.key)
    return {"identity": identity, "problems": problems, "checks": probe["checks"], "existing": sorted(set(existing)),
            "unknown": sorted(set(unknown)), "checkedAt": now()}


# -- the journal -------------------------------------------------------------------------------------------------------


class ExecutionStore:
    """Append-only journals of executions; one JSON line per event, flushed to disk before the next statement runs."""

    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self._lock = threading.Lock()

    def path(self, execution_id: str) -> Path:
        if not _ID.fullmatch(execution_id):
            raise KeyError(execution_id)
        return self.directory / f"{execution_id}.jsonl"

    def append(self, execution_id: str, record: dict[str, Any]) -> None:
        line = json.dumps({"at": now(), **record}, ensure_ascii=False) + "\n"
        with self._lock:
            self.directory.mkdir(parents=True, exist_ok=True)
            with open(self.path(execution_id), "a", encoding="utf-8") as journal:
                journal.write(line)
                journal.flush()
                os.fsync(journal.fileno())

    def read(self, execution_id: str) -> list[dict[str, Any]]:
        try:
            lines = self.path(execution_id).read_text(encoding="utf-8").splitlines()
        except FileNotFoundError as error:
            raise KeyError(execution_id) from error
        records = []
        for line in lines:
            try:
                records.append(json.loads(line))
            except ValueError:
                log.warning("Ignoring a torn line in the journal of %s", execution_id)  # a crash while writing the last line
        return records

    def recover(self) -> list[str]:
        """Marks executions that have no end record (the backend stopped while they ran) as interrupted."""
        recovered = []
        if not self.directory.is_dir():
            return recovered
        for path in self.directory.glob("*.jsonl"):
            records = self.read(path.stem)
            if records and records[-1].get("type") != "end":
                self.append(path.stem, {"type": "end", "status": "interrupted",
                                        "error": "The backend stopped while the execution was running."})
                recovered.append(path.stem)
        return recovered


def summarize(records: list[dict[str, Any]], live_status: str | None = None) -> dict[str, Any]:
    """The state of an execution, replayed from its journal: per item, per statement, verification and the outcome."""
    if not records or records[0].get("type") != "start":
        raise ValueError("The journal has no start record.")
    start = records[0]
    items: dict[str, dict[str, Any]] = {}
    for item in start["items"]:
        items[item["id"]] = {**item, "status": "pending", "results": [], "verification": None, "reason": None}
    end: dict[str, Any] | None = None
    for record in records[1:]:
        kind = record.get("type")
        item_id = record.get("item", "")
        if item_id.startswith("drop:") and item_id not in items:
            # Drops are decided when the target is checked, so they first appear in the journal while running.
            items[item_id] = {"id": item_id, "key": item_id[5:], "phase": "drop", "label": f"Drop {item_id[5:]}", "kind": "drop", "manual": False,
                              "statements": [], "status": "pending", "results": [], "verification": None, "reason": None}
        item = items.get(item_id)
        if kind == "statement" and item is not None:
            if record["status"] == "started":
                item["results"].append({"index": record["index"], "sql": record["sql"], "status": "running", "startedAt": record["at"]})
                item["status"] = "running"
                if item["phase"] == "drop":
                    item["statements"] = [record["sql"]]
            else:
                result = next((entry for entry in reversed(item["results"]) if entry["index"] == record["index"]), None)
                if result is not None:
                    result.update(status=record["status"], durationMs=record.get("durationMs"), error=record.get("error"))
        elif kind == "item" and item is not None:
            item["status"] = record["status"]
            item["reason"] = record.get("reason")
        elif kind == "verify" and item is not None:
            item["verification"] = {"status": record["status"], "detail": record.get("detail")}
        elif kind == "end":
            end = record
    uncertain = []
    for item in items.values():
        for result in item["results"]:
            if result["status"] == "running" and end is not None:
                # Started but never reported: the backend stopped while it ran, so whether it took effect is unknown.
                result["status"] = "uncertain"
                item["status"] = "uncertain"
                uncertain.append(item["id"])
        if item["status"] in ("pending", "running") and end is not None:
            item["status"] = "not-run"
    status = live_status if end is None and live_status else (end or {}).get("status", "running" if end is None else "failed")
    counts: dict[str, int] = {}
    for item in items.values():
        counts[item["status"]] = counts.get(item["status"], 0) + 1
    return {"id": start["executionId"], "projectId": start["projectId"], "fingerprint": start["fingerprint"], "status": status,
            "startedAt": start["at"], "finishedAt": end["at"] if end else None, "options": start["options"], "target": start["target"],
            "retryOf": start.get("retryOf"), "drops": start.get("drops", []), "error": (end or {}).get("error"), "uncertain": uncertain,
            "counts": counts, "items": list(items.values()), "verification": (end or {}).get("verification")}


# -- running -----------------------------------------------------------------------------------------------------------


@dataclass
class Execution:
    execution_id: str
    project_id: str
    session: SqlSession
    store: ExecutionStore
    entries: list[Entry]
    fingerprint: str
    expected: dict[str, Any]
    mode: str
    existing_policy: str = "fail"
    error_policy: str = "stop"
    verify: bool = True
    confirmed_drops: frozenset[str] = frozenset()
    only: frozenset[str] | None = None
    retry_of: str | None = None
    #: Set while a statement runs, so a cancel request can interrupt it on the server.
    running: threading.Event = field(default_factory=threading.Event)
    #: Statements that took effect (committed), drops included.
    applied: int = 0
    _succeeded: list[str] = field(default_factory=list)

    @property
    def dialect(self) -> str:
        return self.session.plugin.sql_dialect or "mysql"

    def journal(self, record: dict[str, Any]) -> None:
        self.store.append(self.execution_id, record)

    def drop_statement(self, entry: Entry) -> str:
        quote = self.session.plugin.table_designer().quote_identifier  # type: ignore[union-attr]
        name = f"{quote(entry.schema)}.{quote(entry.name)}"
        kind = {"table": "TABLE", "view": "VIEW", "sequence": "SEQUENCE"}.get(entry.kind) or (entry.routine_kind or "").upper()
        if kind not in ("TABLE", "VIEW", "SEQUENCE", "PROCEDURE", "FUNCTION"):
            raise ExecutionRefused(f"{entry.label} cannot be dropped automatically; drop it yourself or choose another policy.")
        return f"DROP {kind} {name}"

    def inner_keys(self, tables: list[Entry]) -> list[tuple[str, str]]:
        """DROP statements for the foreign keys among ``tables`` (existing tables about to be dropped)."""
        quote = self.session.plugin.table_designer().quote_identifier  # type: ignore[union-attr]
        dropped = {(entry.schema.casefold(), entry.name.casefold()) for entry in tables}
        statements = []
        for entry in tables:
            page = run_locked(self.session, lambda entry=entry: self.session.plugin.metadata(self.session.connection, MetadataRequest(
                kind="foreignKeys", schema=entry.schema, table=entry.name, limit=10_000)), LOCK_TIMEOUT_SECONDS)
            for key in page.items:
                referenced = (str(key.get("referencedSchema") or entry.schema).casefold(), str(key["referencedTable"]).casefold())
                if referenced in dropped:
                    verb = "DROP FOREIGN KEY" if self.dialect == "mysql" else "DROP CONSTRAINT"
                    statements.append((f"{entry.schema}.{entry.name}.{key['name']}",
                                       f"ALTER TABLE {quote(entry.schema)}.{quote(entry.name)} {verb} {quote(str(key['name']))}"))
        return statements

    def run_statement(self, control: JobControl, item_id: str, index: int, sql: str) -> str | None:
        """Runs one statement in autocommit and journals it; returns the error message, or ``None`` on success."""
        control.check_cancelled()
        self.journal({"type": "statement", "item": item_id, "index": index, "sql": sql, "status": "started"})
        started = monotonic()
        error: str | None = None
        status = "succeeded"

        def execute() -> None:
            cursor = self.session.connection.cursor()
            try:
                # No parameters: drivers then send the text as written instead of %-formatting it.
                cursor.execute(sql)
                while True:  # drain every result (a streaming cursor, a batch with several statements)
                    if cursor.description:
                        cursor.fetchall()
                    if not cursor.nextset():
                        break
            finally:
                cursor.close()

        self.running.set()
        try:
            run_locked(self.session, execute, LOCK_TIMEOUT_SECONDS)
        except DesignerUnavailable as failure:
            error = str(failure)
            status = "cancelled" if control.cancelled else "failed"
        except Exception as failure:  # noqa: BLE001 - every statement failure is recorded with the server's message
            details = self.session.plugin.error_details(failure)
            error = str(details["message"]) if details else f"{type(failure).__name__}: {failure}"
            status = "cancelled" if control.cancelled else "failed"
        finally:
            self.running.clear()
        self.journal({"type": "statement", "item": item_id, "index": index, "status": status,
                      "durationMs": round((monotonic() - started) * 1000), "error": error})
        if status == "succeeded":
            self.applied += 1
        if status == "cancelled":
            raise JobCancelled()
        return error

    def __call__(self, control: JobControl) -> dict[str, Any]:
        selected = [entry for entry in self.entries if self.only is None or entry.id in self.only]
        deferred = {entry.id for entry in selected if self.mode == "schema-and-data" and entry.phase in DEFERRED_PHASES}
        items = [{"id": entry.id, "key": entry.key, "phase": entry.phase, "label": entry.label, "kind": entry.kind, "manual": entry.manual,
                  "statements": statements_of(entry, self.dialect)} for entry in selected]
        self.journal({"type": "start", "executionId": self.execution_id, "projectId": self.project_id, "fingerprint": self.fingerprint,
                      "target": {"instance": self.expected.get("instance"), "database": self.expected.get("database"),
                                 "engine": self.session.plugin.id},
                      "options": {"existing": self.existing_policy, "errors": self.error_policy, "verify": self.verify, "mode": self.mode},
                      "retryOf": self.retry_of, "drops": sorted(self.confirmed_drops), "items": items})
        try:
            status, error, verification = self.execute(control, selected, deferred, items)
        except JobCancelled:
            self.journal({"type": "end", "status": "partially-applied" if self.applied else "cancelled",
                          "error": "Cancelled. Statements that completed before the cancel stay applied; nothing is rolled back."})
            raise
        except ExecutionRefused as refused:
            self.journal({"type": "end", "status": "partially-applied" if self.applied else "failed", "error": str(refused)})
            raise
        self.journal({"type": "end", "status": status, "error": error, "verification": verification})
        return {"executionId": self.execution_id, "status": status}

    def execute(self, control: JobControl, selected: list[Entry], deferred: set[str], items: list[dict[str, Any]]
                ) -> tuple[str, str | None, dict[str, Any] | None]:
        statements = {item["id"]: item["statements"] for item in items}
        total = sum(len(statements[entry.id]) for entry in selected if entry.id not in deferred)
        control.progress(0, total, "Checking the target")
        control.log("info", "Checking the target's identity, privileges and existing objects before the first write.")
        try:
            report = check_target(self.session, self.expected, selected)
        except DesignerUnavailable as failure:
            raise ExecutionRefused(f"The target could not be checked: {failure}") from failure
        if report["problems"]:
            raise ExecutionRefused(" ".join(report["problems"]))
        existing = set(report["existing"])
        if existing and self.existing_policy == "fail":
            raise ExecutionRefused(f"{len(existing)} planned object(s) already exist on the target. Choose to skip them, or to drop and "
                                   "recreate them, and approve again.")
        if self.existing_policy == "drop" and existing - self.confirmed_drops:
            raise ExecutionRefused("The target has existing objects that were not confirmed for dropping: "
                                   + ", ".join(sorted(existing - self.confirmed_drops)) + ". Check the target again and confirm.")

        done = 0
        if self.existing_policy == "drop" and existing:
            drop_entries = [entry for entry in reversed(selected) if entry.key in existing and _creates(entry)]
            # Views and routines first, then tables in reverse creation order.
            drop_entries.sort(key=lambda entry: entry.kind == "table")
            # Keys between tables that are all dropped go first, so cycles do not block the drops. Keys from tables that stay
            # are left alone: their table's drop then fails and nothing is created.
            for constraint, statement in self.inner_keys([entry for entry in drop_entries if entry.kind == "table"]):
                item_id = f"drop:{constraint}"
                self.journal({"type": "item", "item": item_id, "status": "running"})
                if self.run_statement(control, item_id, 0, statement) is not None:
                    raise ExecutionRefused(f"The foreign key {constraint} could not be dropped, so nothing was created.")
                self.journal({"type": "item", "item": item_id, "status": "succeeded"})
            for entry in drop_entries:
                item_id = f"drop:{entry.key}"
                control.log("warning", f"Dropping {entry.label} (confirmed).")
                self.journal({"type": "item", "item": item_id, "status": "running"})
                if self.run_statement(control, item_id, 0, self.drop_statement(entry)) is not None:
                    raise ExecutionRefused(f"{entry.label} could not be dropped, so nothing was created. See the statement result.")
                self.journal({"type": "item", "item": item_id, "status": "succeeded"})

        failed: set[str] = set()
        skipped_keys: set[str] = set()
        stopped = False
        for entry in selected:
            control.check_cancelled()
            if stopped:
                break
            if entry.id in deferred:
                self.journal({"type": "item", "item": entry.id, "status": "deferred",
                              "reason": "Created after the data transfer (step 14), so it does not slow down or reject the load."})
                continue
            if self.existing_policy == "skip" and (entry.key in existing or entry.key in skipped_keys) and entry.kind != "schema":
                skipped_keys.add(entry.key)
                self.journal({"type": "item", "item": entry.id, "status": "skipped", "reason": "The object already exists on the target."})
                continue
            blocked = [dependency for dependency in entry.depends_on if dependency in failed] + ([entry.key] if entry.key in failed else [])
            if blocked:
                self.journal({"type": "item", "item": entry.id, "status": "skipped",
                              "reason": "Depends on objects that failed: " + ", ".join(sorted(set(blocked))) + "."})
                failed.add(entry.key)
                continue
            control.log("info", f"{entry.phase}: {entry.label}")
            item_error = None
            for index, sql in enumerate(statements[entry.id]):
                control.progress(done, total, entry.label)
                item_error = self.run_statement(control, entry.id, index, sql)
                done += 1
                if item_error is not None:
                    break
            if item_error is None:
                self._succeeded.append(entry.id)
                self.journal({"type": "item", "item": entry.id, "status": "succeeded"})
            else:
                failed.add(entry.key)
                control.log("error", f"{entry.label}: {item_error}")
                self.journal({"type": "item", "item": entry.id, "status": "failed", "reason": item_error})
                if self.error_policy == "stop":
                    stopped = True
        control.progress(done, total, None)
        verification = self.verify_created(control, selected) if self.verify and self._succeeded else None
        verification_failed = bool(verification and verification["failed"])
        if failed or stopped:
            status = "partially-applied" if self._succeeded else "failed"
            return status, f"{len(failed)} object(s) failed." + (" Execution stopped at the first failure." if stopped else ""), verification
        skipped = self.existing_policy == "skip" and any(entry.key in existing for entry in selected if entry.kind != "schema")
        if deferred or verification_failed or skipped:
            return "completed-with-warnings", None, verification
        return "completed", None, verification

    def verify_created(self, control: JobControl, selected: list[Entry]) -> dict[str, Any]:
        """Checks in the target's catalog that every object reported as created exists, and that its keys are there."""
        control.log("info", "Verifying the created objects in the target's catalog.")
        catalog = Catalog(self.session)
        counts = {"passed": 0, "failed": 0, "unavailable": 0}
        succeeded = set(self._succeeded)
        for entry in selected:
            if entry.id not in succeeded:
                continue
            try:
                if entry.phase == "foreign-keys":
                    names = catalog.foreign_keys(entry.schema, entry.name)
                    missing = [name for name in entry.constraints if name.casefold() not in names]
                    status, detail = ("failed", "Missing: " + ", ".join(missing)) if missing else ("passed", None)
                elif entry.phase == "triggers":
                    status, detail = "unavailable", "Triggers are not verified."
                else:
                    found = catalog.exists(entry)
                    status, detail = ("unavailable", "The catalog cannot list this object.") if found is None else \
                        ("passed", None) if found else ("failed", "Not found in the target's catalog.")
            except DesignerUnavailable as failure:
                status, detail = "unavailable", str(failure)
            counts[status] += 1
            self.journal({"type": "verify", "item": entry.id, "status": status, "detail": detail})
        return counts


def prepare(phases: list[dict[str, Any]], approved_fingerprint: str) -> list[Entry]:
    """The plan's entries, refused unless its content is exactly the approved plan."""
    if plan_fingerprint(phases) != approved_fingerprint:
        raise ExecutionRefused("The plan differs from the approved plan. Review and approve it again.")
    return plan_entries(phases)

