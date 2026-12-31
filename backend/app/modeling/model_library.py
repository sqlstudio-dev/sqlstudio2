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

"""Model files on disk: the default models folder, recently used models, saving with conflict detection, and recovery.

Recents and recovery copies live next to the other application state (``modeling.json`` and ``model-recovery/``).
Removing a model from the recents never touches its file; deleting a file is a separate, explicit operation.
"""

import json
import logging
import os
import re
import subprocess
import sys
from pathlib import Path
from threading import RLock
from typing import Any

from app.modeling.model_file import (EXTENSION, ModelFileError, check_path, new_id, now, read_model, summary, validate_document,
                                     write_model)
from app.user_data import user_data_dir

log = logging.getLogger(__name__)
MAX_RECENTS = 30


def default_state_file() -> Path:
    override = os.getenv("ENDLESS_MODELING_FILE")
    return Path(override) if override else user_data_dir() / "modeling.json"


def default_models_dir() -> Path:
    override = os.getenv("ENDLESS_MODELS_DIR")
    return Path(override) if override else Path.home() / "Documents" / "Endless Models"


def file_name(name: str) -> str:
    """A file name for a model name: characters that file systems refuse are replaced."""
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip(" .") or "model"
    return cleaned[:120] + EXTENSION


class ModelLibrary:
    def __init__(self, state_file: Path, models_dir: Path) -> None:
        self.state_file = state_file
        self.models_dir = models_dir
        self.recovery_dir = state_file.parent / "model-recovery"
        self._lock = RLock()

    # -- recents --------------------------------------------------------------------------------------------------

    def _recents(self) -> list[dict[str, str]]:
        try:
            data = json.loads(self.state_file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return []
        except (OSError, ValueError) as error:
            log.warning("Ignoring unreadable %s: %s", self.state_file, error)
            return []
        items = data.get("recents") if isinstance(data, dict) and data.get("version") == 1 else None
        return [item for item in items or [] if isinstance(item, dict) and isinstance(item.get("path"), str)][:MAX_RECENTS]

    def _save_recents(self, recents: list[dict[str, str]]) -> None:
        self.state_file.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.state_file.with_suffix(".json.tmp")
        temporary.write_text(json.dumps({"version": 1, "recents": recents[:MAX_RECENTS]}, indent=2), encoding="utf-8")
        os.replace(temporary, self.state_file)

    def _touch(self, path: Path) -> None:
        with self._lock:
            recents = [item for item in self._recents() if Path(item["path"]) != path]
            self._save_recents([{"path": str(path), "openedAt": now()}, *recents])

    def _forget(self, path: Path) -> None:
        with self._lock:
            self._save_recents([item for item in self._recents() if Path(item["path"]) != path])

    def recents(self) -> list[dict[str, Any]]:
        """Card data for each recent model; a model that cannot be read is listed with the reason, never dropped silently."""
        cards = []
        for item in self._recents():
            path = Path(item["path"])
            try:
                cards.append({**summary(path, read_model(path)), "openedAt": item.get("openedAt")})
            except ModelFileError as error:
                cards.append({"path": str(path), "name": path.stem, "openedAt": item.get("openedAt"), "error": {"reason": error.reason, "message": str(error)}})
        return cards

    def remove_recent(self, path: str) -> None:
        self._forget(check_path(path))

    def files(self) -> list[dict[str, Any]]:
        """Model files in the models folder, for the Open dialog."""
        if not self.models_dir.is_dir():
            return []
        found = []
        for path in sorted(self.models_dir.glob(f"*{EXTENSION}")):
            try:
                found.append(summary(path, read_model(path)))
            except ModelFileError as error:
                found.append({"path": str(path), "name": path.stem, "error": {"reason": error.reason, "message": str(error)}})
        return found

    # -- documents --------------------------------------------------------------------------------------------------

    def _target(self, directory: str | None, name: str) -> Path:
        folder = Path(directory).expanduser() if directory else self.models_dir
        if not folder.is_absolute():
            raise ModelFileError("path", "Give the folder's full path.")
        return check_path(folder / file_name(name))

    def create(self, document: dict[str, Any], directory: str | None = None) -> tuple[Path, dict[str, Any]]:
        target = self._target(directory, document["model"]["name"])
        if target.exists():
            raise ModelFileError("exists", f"{target} already exists; choose another name or folder.")
        write_model(target, document)
        self._touch(target)
        return target, document

    def open(self, path: str) -> tuple[Path, dict[str, Any], dict[str, Any] | None]:
        """The model, and a recovery copy newer than the file if the editor closed with unsaved changes."""
        target = check_path(path)
        document = read_model(target)
        self._touch(target)
        return target, document, self.recovery(document["model"]["id"], document["model"]["modifiedAt"])

    def read(self, path: str) -> dict[str, Any]:
        """The model without recording it as opened (export from a card)."""
        return read_model(check_path(path))

    def save(self, path: str, document: dict[str, Any], base_revision: int | None) -> dict[str, Any]:
        """Saves over the file the editor opened. Refused when the file changed since (another window saved it)."""
        target = check_path(path)
        document = validate_document(document)
        with self._lock:
            if target.exists() and base_revision is not None:
                on_disk = read_model(target)["model"]["revision"]
                if on_disk != base_revision:
                    raise ModelFileError("conflict", f"{target.name} was saved elsewhere since it was opened (revision {on_disk}, "
                                                     f"this window has {base_revision}). Save it under another name to keep both.")
            document["model"].update(revision=document["model"]["revision"] + 1, modifiedAt=now())
            write_model(target, document)
        self._touch(target)
        self.discard_recovery(document["model"]["id"])
        return document

    def save_as(self, path: str, document: dict[str, Any], overwrite: bool) -> tuple[Path, dict[str, Any]]:
        target = check_path(path)
        if target.exists() and not overwrite:
            raise ModelFileError("exists", f"{target} already exists.")
        document = validate_document(document)
        document["model"].update(revision=document["model"]["revision"] + 1, modifiedAt=now())
        write_model(target, document)
        self._touch(target)
        self.discard_recovery(document["model"]["id"])
        return target, document

    def rename(self, path: str, name: str, rename_file: bool) -> tuple[Path, dict[str, Any]]:
        source = check_path(path)
        document = read_model(source)
        document["model"].update(name=name, revision=document["model"]["revision"] + 1, modifiedAt=now())
        target = source.with_name(file_name(name)) if rename_file else source
        if target != source and target.exists():
            raise ModelFileError("exists", f"{target} already exists.")
        write_model(target, validate_document(document))
        if target != source:
            source.unlink()
            self._forget(source)
        self._touch(target)
        return target, document

    def duplicate(self, path: str) -> tuple[Path, dict[str, Any]]:
        """A copy with a new model id (two files must never claim the same model) and a free file name."""
        source = check_path(path)
        document = read_model(source)
        base = f"{document['model']['name']} copy"
        name, number = base, 2
        while source.with_name(file_name(name)).exists():
            name, number = f"{base} {number}", number + 1
        stamp = now()
        document["model"].update(id=new_id(), name=name, revision=0, createdAt=stamp, modifiedAt=stamp)
        target = source.with_name(file_name(name))
        write_model(target, validate_document(document))
        self._touch(target)
        return target, document

    def import_document(self, data: Any, directory: str | None = None) -> tuple[Path, dict[str, Any]]:
        """Saves an imported model as a new file in the folder; the id is replaced when another file already uses it."""
        document = validate_document(data)
        known = {card.get("id") for card in self.recents() + self.files()}
        if document["model"]["id"] in known:
            document["model"]["id"] = new_id()
        target = self._target(directory, document["model"]["name"])
        stem, number = target.stem, 2
        while target.exists():
            target = target.with_name(f"{stem} ({number}){EXTENSION}")
            number += 1
        write_model(target, document)
        self._touch(target)
        return target, document

    def delete(self, path: str) -> None:
        target = check_path(path)
        try:
            model_id = read_model(target)["model"]["id"]
        except ModelFileError:
            model_id = None
        # A file that is already gone only leaves the recents.
        target.unlink(missing_ok=True)
        self._forget(target)
        if model_id:
            self.discard_recovery(model_id)

    # -- recovery ---------------------------------------------------------------------------------------------------

    def _recovery_file(self, model_id: str) -> Path:
        if not re.fullmatch(r"[A-Za-z0-9-]{1,64}", model_id):
            raise ModelFileError("invalid", "Invalid model id.")
        return self.recovery_dir / f"{model_id}{EXTENSION}"

    def write_recovery(self, document: dict[str, Any]) -> None:
        """Autosave of unsaved changes, kept apart from the model file until the user saves or discards."""
        document = validate_document(document)
        envelope_path = self._recovery_file(document["model"]["id"])
        write_model(envelope_path, {**document, "model": {**document["model"], "modifiedAt": now()}})

    def recovery(self, model_id: str, saved_at: str) -> dict[str, Any] | None:
        target = self._recovery_file(model_id)
        if not target.exists():
            return None
        try:
            document = read_model(target)
        except ModelFileError:
            return None
        return {"document": document, "savedAt": document["model"]["modifiedAt"]} if document["model"]["modifiedAt"] > saved_at else None

    def discard_recovery(self, model_id: str) -> None:
        self._recovery_file(model_id).unlink(missing_ok=True)

    # -- file manager -----------------------------------------------------------------------------------------------

    def reveal(self, path: str) -> None:
        """Shows the file in the platform's file manager; arguments are passed as a list, never through a shell."""
        target = check_path(path)
        if not target.exists():
            raise ModelFileError("missing", f"{target} does not exist.")
        if sys.platform == "win32":
            command = ["explorer", f"/select,{target}"]
        elif sys.platform == "darwin":
            command = ["open", "-R", str(target)]
        else:
            command = ["xdg-open", str(target.parent)]
        # The launchers hand the request to the file manager and return; explorer's exit code is 1 even on success.
        subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15, check=False)
