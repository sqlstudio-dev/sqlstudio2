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

"""Where the backend keeps writable state, and the one-time move of state that older versions kept in ``backend/``.

Writable state (connection profiles, modeling recents and recovery copies, migration projects) lives in a per-user
folder, never beside the code: an installed app's folder is read-only and shared by every user of the computer.

Older versions wrote that state into the ``backend`` folder, and earlier builds named the per-user folder
``EndlessControl`` (``endless-control`` on Linux). :func:`migrate_legacy_state` copies such state into the per-user
folder once. It never deletes or changes the originals, and it never replaces a file that already exists in the
per-user folder, since that file is the newer one.
"""

import json
import logging
import os
import shutil
import sys
import tempfile
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

log = logging.getLogger(__name__)

#: The per-user state an older version kept in ``backend/``, by name in both folders.
LEGACY_ITEMS = ("connection.json", "modeling.json", "model-recovery", "migration-projects")
#: Written into the per-user folder once older state was looked at, so it is copied only once: a project deleted
#: later must not come back from the old folder.
MIGRATION_MARKER = "legacy-migration.json"
#: The same, for the per-user folder of earlier builds.
PREVIOUS_FOLDER_MARKER = "previous-folder-migration.json"


def _folder_name(platform: str, previous: bool = False) -> str:
    if platform in ("win32", "darwin"):
        return "EndlessControl" if previous else "SQLStudio2"
    return "endless-control" if previous else "sqlstudio2"


def _xdg(environ: Mapping[str, str], variable: str, fallback: Path) -> Path:
    # XDG requires an absolute path; a relative one is ignored.
    value = environ.get(variable)
    return Path(value) if value and PurePosixPath(value).is_absolute() else fallback


def _data_base(environ: Mapping[str, str], platform: str, home: Path) -> Path:
    if platform == "win32":
        appdata = environ.get("APPDATA")
        return Path(appdata) if appdata else home / "AppData" / "Roaming"
    if platform == "darwin":
        return home / "Library" / "Application Support"
    return _xdg(environ, "XDG_DATA_HOME", home / ".local" / "share")


def user_data_dir(environ: Mapping[str, str] = os.environ, platform: str = sys.platform, home: Path | None = None) -> Path:
    """The per-user state folder: ``ENDLESS_DATA_DIR`` when set, otherwise ``SQLStudio2`` in the platform's application
    data folder (``sqlstudio2`` in ``$XDG_DATA_HOME`` on Linux).

    The Windows and macOS folders are the ones that hold the desktop host's ``workspace.json`` and ``config.json``.
    """
    override = environ.get("ENDLESS_DATA_DIR")
    if override:
        return Path(override)
    return _data_base(environ, platform, home or Path.home()) / _folder_name(platform)


def previous_user_data_dir(environ: Mapping[str, str] = os.environ, platform: str = sys.platform, home: Path | None = None) -> Path:
    """Where earlier builds kept the per-user state: ``EndlessControl`` (``endless-control`` on Linux)."""
    return _data_base(environ, platform, home or Path.home()) / _folder_name(platform, previous=True)


def previous_config_dir(environ: Mapping[str, str] = os.environ, platform: str = sys.platform, home: Path | None = None) -> Path:
    """Where earlier builds kept the host's ``config.json``: the previous data folder, or on Linux
    ``$XDG_CONFIG_HOME/endless-control``."""
    home = home or Path.home()
    if platform in ("win32", "darwin"):
        return previous_user_data_dir(environ, platform, home)
    return _xdg(environ, "XDG_CONFIG_HOME", home / ".config") / _folder_name(platform, previous=True)


#: Locked for the life of the backend process that uses the per-user folder.
LOCK_FILE = "backend.lock"


class DataDirInUse(RuntimeError):
    """Another backend process already uses the per-user folder."""


class DataDirLock:
    """An exclusive claim on a per-user folder, held until :meth:`close` or until the process ends.

    The operating system releases the lock when the process exits, however it exits, so a crash never leaves a stale
    claim behind.
    """

    def __init__(self, directory: Path) -> None:
        directory.mkdir(parents=True, exist_ok=True)
        self.path = directory / LOCK_FILE
        self._handle = open(self.path, "a+b")  # noqa: SIM115 - held open for the life of the claim
        try:
            if sys.platform == "win32":
                import msvcrt

                self._handle.seek(0)
                msvcrt.locking(self._handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(self._handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            self._handle.close()
            raise DataDirInUse(f"Another SQLStudio2 backend is already using {directory}.") from error

    def close(self) -> None:
        self._handle.close()


def claim_data_dir(directory: Path) -> DataDirLock:
    """Claims ``directory`` for this process, or raises :class:`DataDirInUse` when another backend holds it.

    Two backends must never share the folder: each marks the other's running migration executions as interrupted at
    start-up, and both would write the same connection, modeling and migration files.
    """
    return DataDirLock(directory)


def legacy_data_dir() -> Path:
    """The ``backend`` folder, where versions before the per-user folder kept their state."""
    return Path(__file__).resolve().parents[1]


@dataclass
class MigrationReport:
    """What :func:`migrate_legacy_state` did, as paths relative to the folders."""

    copied: list[str] = field(default_factory=list)
    #: Present in both folders: the per-user copy was kept and the old one left unused.
    kept: list[str] = field(default_factory=list)
    failed: list[str] = field(default_factory=list)
    skipped: bool = False


def copy_new_file(source: Path, destination: Path) -> bool:
    """Copies ``source`` to ``destination`` unless that exists. A crash never leaves a partial file at ``destination``."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(prefix=destination.name + ".", suffix=".migrating", dir=destination.parent)
    os.close(handle)
    try:
        shutil.copy2(source, temporary)
        try:
            # A hard link creates the name only when it does not exist yet, so a file written meanwhile is never replaced.
            os.link(temporary, destination)
        except FileExistsError:
            return False
        except OSError:
            # File systems without hard links: check, then rename. Only a concurrent writer can slip in between.
            if destination.exists():
                return False
            os.replace(temporary, destination)
        return True
    finally:
        Path(temporary).unlink(missing_ok=True)


def _files(item: Path) -> Iterable[Path]:
    if item.is_file():
        yield item
    elif item.is_dir():
        yield from sorted(path for path in item.rglob("*") if path.is_file() and not path.name.endswith((".tmp", ".migrating")))


def migrate_legacy_state(source: Path, destination: Path, names: Iterable[str] = LEGACY_ITEMS,
                         marker_name: str = MIGRATION_MARKER) -> MigrationReport:
    """Copies older state from ``source`` into ``destination`` once, file by file.

    Files that already exist in ``destination`` are kept. Folders are merged: their missing files are copied. After a
    complete pass a marker is written, so later starts copy nothing; a pass with failures is retried on the next start.
    """
    report = MigrationReport()
    names = [name for name in names if (source / name).exists()]
    marker = destination / marker_name
    try:
        same_folder = source.resolve() == destination.resolve()
    except OSError:
        same_folder = False
    if not names or same_folder or marker.exists():
        report.skipped = True
        return report

    for name in names:
        for path in _files(source / name):
            relative = path.relative_to(source)
            try:
                copied = copy_new_file(path, destination / relative)
            except OSError as error:
                log.warning("Could not copy %s into %s: %s", path, destination, error)
                report.failed.append(relative.as_posix())
                continue
            (report.copied if copied else report.kept).append(relative.as_posix())

    for relative in report.kept:
        log.warning("Kept %s in %s; the older copy in %s was not used", relative, destination, source)
    if report.copied:
        log.info("Copied %d file(s) of earlier state from %s to %s", len(report.copied), source, destination)
    if not report.failed:
        record = {"version": 1, "source": str(source), "migratedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                  "copied": report.copied, "kept": report.kept}
        temporary = marker.with_name(marker.name + ".tmp")
        destination.mkdir(parents=True, exist_ok=True)
        temporary.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
        os.replace(temporary, marker)
    return report
