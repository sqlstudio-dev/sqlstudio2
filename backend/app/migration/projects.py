"""Migration projects on disk: one versioned JSON document per project, plus when each was last opened.

Layout (version 1)::

    {"format": "endless.migration", "version": 1,
     "project": {"id", "name", "createdAt", "modifiedAt", "revision"},
     ... wizard state owned by the frontend: mode, current step, step statuses, connection references, selections,
     metadata snapshots, backend job references and execution records ...}

Credentials are never stored: a document with a password, secret or token field is refused. Saving checks the revision
the editor loaded, so two windows cannot silently overwrite each other.
"""

from __future__ import annotations

import json
import logging
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock
from typing import Any
from uuid import uuid4

from app.user_data import user_data_dir

log = logging.getLogger(__name__)

FORMAT = "endless.migration"
FORMAT_VERSION = 1
MAX_DOCUMENT_BYTES = 64 * 1024 * 1024
_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_SECRET_KEY = re.compile(r"pass(word|wd)?|secret|token|credential|api[-_]?key", re.I)


class ProjectError(Exception):
    """``reason``: missing, conflict, invalid or corrupt."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


def default_projects_dir() -> Path:
    override = os.getenv("ENDLESS_MIGRATIONS_DIR")
    return Path(override) if override else user_data_dir() / "migration-projects"


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _secret_path(value: Any, path: str = "") -> str | None:
    """The path of the first key that looks like a credential, if any."""
    if isinstance(value, dict):
        for key, item in value.items():
            here = f"{path}.{key}" if path else str(key)
            if _SECRET_KEY.fullmatch(str(key)) and item not in (None, ""):
                return here
            if found := _secret_path(item, here):
                return found
    elif isinstance(value, list):
        for index, item in enumerate(value):
            if found := _secret_path(item, f"{path}[{index}]"):
                return found
    return None


def validate(document: Any) -> dict[str, Any]:
    if not isinstance(document, dict) or document.get("format") != FORMAT:
        raise ProjectError("invalid", "This is not a migration project.")
    if document.get("version") != FORMAT_VERSION:
        raise ProjectError("invalid", f"Migration project version {document.get('version')!r} is not supported by this version.")
    project = document.get("project")
    if not isinstance(project, dict) or not isinstance(project.get("id"), str) or not _ID.fullmatch(project["id"]):
        raise ProjectError("invalid", "The project has no valid id.")
    name = project.get("name")
    if not isinstance(name, str) or not name.strip() or len(name) > 200:
        raise ProjectError("invalid", "Give the project a name of at most 200 characters.")
    if not isinstance(project.get("revision"), int) or project["revision"] < 0:
        raise ProjectError("invalid", "The project revision is invalid.")
    if found := _secret_path(document):
        raise ProjectError("invalid", f"Migration projects must not contain credentials ({found}).")
    return document


def summary(document: dict[str, Any], opened_at: str | None) -> dict[str, Any]:
    """Card data: names and engines of the endpoints, the current step and how many executions are recorded."""
    project = document["project"]

    def endpoint(key: str) -> dict[str, Any] | None:
        value = document.get(key)
        if not isinstance(value, dict):
            return None
        return {"name": value.get("connectionName"), "engine": value.get("engine")}

    executions = document.get("executions")
    return {"id": project["id"], "name": project["name"], "createdAt": project.get("createdAt"), "modifiedAt": project.get("modifiedAt"),
            "openedAt": opened_at, "revision": project["revision"], "mode": document.get("mode"), "currentStep": document.get("currentStep"),
            "source": endpoint("source"), "target": endpoint("target"),
            "executionCount": len(executions) if isinstance(executions, list) else 0}


class ProjectStore:
    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self._index = directory / "index.json"
        self._lock = RLock()

    # -- files ---------------------------------------------------------------------------------------------------------

    def _path(self, project_id: str) -> Path:
        if not _ID.fullmatch(project_id):
            raise ProjectError("missing", "Unknown migration project.")
        return self.directory / f"{project_id}.json"

    def _read(self, project_id: str) -> dict[str, Any]:
        path = self._path(project_id)
        try:
            if path.stat().st_size > MAX_DOCUMENT_BYTES:
                raise ProjectError("corrupt", f"{path.name} is larger than a migration project can be.")
            document = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError as error:
            raise ProjectError("missing", "The migration project no longer exists.") from error
        except ValueError as error:
            raise ProjectError("corrupt", f"{path.name} is not valid JSON: {error}.") from error
        try:
            return validate(document)
        except ProjectError as error:
            raise ProjectError("corrupt", f"{path.name}: {error}") from error

    def _write(self, document: dict[str, Any]) -> None:
        text = json.dumps(document, ensure_ascii=False, separators=(",", ":"))
        if len(text.encode("utf-8")) > MAX_DOCUMENT_BYTES:
            raise ProjectError("invalid", "The project is too large to save.")
        path = self._path(document["project"]["id"])
        self.directory.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(".json.tmp")
        temporary.write_text(text, encoding="utf-8")
        os.replace(temporary, path)

    def _opened(self) -> dict[str, str]:
        try:
            data = json.loads(self._index.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as error:
            log.warning("Ignoring unreadable %s: %s", self._index, error)
            return {}
        opened = data.get("opened") if isinstance(data, dict) and data.get("version") == 1 else None
        return {key: value for key, value in (opened or {}).items() if isinstance(key, str) and isinstance(value, str)}

    def _set_opened(self, project_id: str, stamp: str | None) -> None:
        with self._lock:
            opened = self._opened()
            if stamp is None:
                opened.pop(project_id, None)
            else:
                opened[project_id] = stamp
            self.directory.mkdir(parents=True, exist_ok=True)
            temporary = self._index.with_suffix(".json.tmp")
            temporary.write_text(json.dumps({"version": 1, "opened": opened}, indent=2), encoding="utf-8")
            os.replace(temporary, self._index)

    # -- operations ----------------------------------------------------------------------------------------------------

    def list(self) -> list[dict[str, Any]]:
        """Every project, most recently opened or modified first; unreadable files are listed with the reason."""
        if not self.directory.is_dir():
            return []
        opened = self._opened()
        cards = []
        for path in self.directory.glob("*.json"):
            if path == self._index or not _ID.fullmatch(path.stem):
                continue
            try:
                cards.append(summary(self._read(path.stem), opened.get(path.stem)))
            except ProjectError as error:
                cards.append({"id": path.stem, "name": path.stem, "error": {"reason": error.reason, "message": str(error)}})
        return sorted(cards, key=lambda card: card.get("openedAt") or card.get("modifiedAt") or "", reverse=True)

    def create(self, name: str) -> dict[str, Any]:
        stamp = now()
        document = {"format": FORMAT, "version": FORMAT_VERSION,
                    "project": {"id": str(uuid4()), "name": name, "createdAt": stamp, "modifiedAt": stamp, "revision": 0}}
        with self._lock:
            self._write(validate(document))
        self._set_opened(document["project"]["id"], stamp)
        return document

    def open(self, project_id: str) -> dict[str, Any]:
        document = self._read(project_id)
        self._set_opened(project_id, now())
        return document

    def save(self, project_id: str, document: dict[str, Any], base_revision: int) -> dict[str, Any]:
        document = validate(document)
        if document["project"]["id"] != project_id:
            raise ProjectError("invalid", "The document belongs to another project.")
        with self._lock:
            current = self._read(project_id)["project"]["revision"]
            if current != base_revision:
                raise ProjectError("conflict", f"The project was saved elsewhere since it was opened (revision {current}, this window has "
                                               f"{base_revision}). Reopen it to continue from the saved state.")
            document["project"].update(revision=current + 1, modifiedAt=now())
            self._write(document)
        return document

    def rename(self, project_id: str, name: str) -> dict[str, Any]:
        with self._lock:
            document = self._read(project_id)
            document["project"].update(name=name, revision=document["project"]["revision"] + 1, modifiedAt=now())
            self._write(validate(document))
        return document

    def duplicate(self, project_id: str) -> dict[str, Any]:
        """A copy with a new id that keeps the configuration but none of the executions or backend job references."""
        with self._lock:
            document = self._read(project_id)
            names = {card.get("name") for card in self.list()}
            base = f"{document['project']['name']} copy"
            name, number = base, 2
            while name in names:
                name, number = f"{base} {number}", number + 1
            stamp = now()
            document["project"] = {**document["project"], "id": str(uuid4()), "name": name[:200], "createdAt": stamp, "modifiedAt": stamp,
                                   "revision": 0}
            document["executions"] = []
            document.pop("jobs", None)
            self._write(validate(document))
        self._set_opened(document["project"]["id"], stamp)
        return document

    def delete(self, project_id: str) -> None:
        with self._lock:
            self._path(project_id).unlink(missing_ok=True)
        self._set_opened(project_id, None)

    def history(self) -> list[dict[str, Any]]:
        """Execution records of every project, newest first, for the Migration sidebar."""
        records = []
        for card in self.list():
            if card.get("error") or not card.get("executionCount"):
                continue
            for execution in self._read(card["id"]).get("executions") or []:
                if isinstance(execution, dict):
                    records.append({**execution, "projectId": card["id"], "projectName": card["name"]})
        return sorted(records, key=lambda record: str(record.get("startedAt") or ""), reverse=True)
