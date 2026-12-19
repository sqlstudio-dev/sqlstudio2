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

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app.database.connection_store import default_connections_file
from app.migration.projects import default_projects_dir
from app.modeling.model_library import default_state_file
from app.user_data import (MIGRATION_MARKER, PREVIOUS_FOLDER_MARKER, migrate_legacy_state, previous_config_dir,
                           previous_user_data_dir, user_data_dir)


class UserDataDirTests(unittest.TestCase):
    def test_platform_folders(self) -> None:
        home = Path("/home/ada")
        self.assertEqual(user_data_dir({"APPDATA": "C:/Users/ada/AppData/Roaming"}, "win32", home),
                         Path("C:/Users/ada/AppData/Roaming") / "SQLStudio2")
        self.assertEqual(user_data_dir({}, "darwin", home), home / "Library" / "Application Support" / "SQLStudio2")
        self.assertEqual(user_data_dir({}, "linux", home), home / ".local" / "share" / "sqlstudio2")
        self.assertEqual(user_data_dir({"XDG_DATA_HOME": "/data"}, "linux", home), Path("/data") / "sqlstudio2")
        self.assertEqual(user_data_dir({"XDG_DATA_HOME": "relative"}, "linux", home), home / ".local" / "share" / "sqlstudio2",
                         "A relative XDG_DATA_HOME is ignored, as the XDG specification requires.")
        self.assertEqual(user_data_dir({"ENDLESS_DATA_DIR": "/elsewhere", "APPDATA": "C:/x"}, "win32", home), Path("/elsewhere"))

    def test_folders_of_earlier_builds(self) -> None:
        home = Path("/home/ada")
        self.assertEqual(previous_user_data_dir({"APPDATA": "C:/Roaming"}, "win32", home), Path("C:/Roaming") / "EndlessControl")
        self.assertEqual(previous_user_data_dir({}, "darwin", home), home / "Library" / "Application Support" / "EndlessControl")
        self.assertEqual(previous_user_data_dir({"ENDLESS_DATA_DIR": "/x"}, "linux", home), home / ".local" / "share" / "endless-control")
        self.assertEqual(previous_config_dir({}, "darwin", home), home / "Library" / "Application Support" / "EndlessControl")
        self.assertEqual(previous_config_dir({}, "linux", home), home / ".config" / "endless-control")
        self.assertEqual(previous_config_dir({"XDG_CONFIG_HOME": "/cfg"}, "linux", home), Path("/cfg") / "endless-control")

    def test_defaults_follow_the_data_folder_and_overrides_win(self) -> None:
        with patch.dict("os.environ", {"ENDLESS_DATA_DIR": "/state"}) as environ:
            for variable in ("ENDLESS_CONNECTIONS_FILE", "ENDLESS_MODELING_FILE", "ENDLESS_MIGRATIONS_DIR"):
                environ.pop(variable, None)
            self.assertEqual(default_connections_file(), Path("/state") / "connection.json")
            self.assertEqual(default_state_file(), Path("/state") / "modeling.json")
            self.assertEqual(default_projects_dir(), Path("/state") / "migration-projects")
            environ["ENDLESS_CONNECTIONS_FILE"] = "/custom/c.json"
            self.assertEqual(default_connections_file(), Path("/custom/c.json"))


class LegacyMigrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="endless user data ")  # a space, like many real home folders
        root = Path(self.temp.name)
        self.legacy = root / "install dir" / "backend"
        self.data = root / "per user"
        self.legacy.mkdir(parents=True)

    def tearDown(self) -> None:
        self.temp.cleanup()

    def write(self, path: Path, text: str) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def legacy_snapshot(self) -> dict[str, str]:
        return {p.relative_to(self.legacy).as_posix(): p.read_text(encoding="utf-8") for p in self.legacy.rglob("*") if p.is_file()}

    def test_copies_everything_once_and_keeps_originals(self) -> None:
        self.write(self.legacy / "connection.json", '{"version": 1, "connections": []}')
        self.write(self.legacy / "modeling.json", '{"version": 1, "recents": []}')
        self.write(self.legacy / "model-recovery" / "m1.endless-model", "recovery")
        self.write(self.legacy / "migration-projects" / "index.json", "{}")
        self.write(self.legacy / "migration-projects" / "executions" / "e1.jsonl", '{"type": "start"}\n')
        before = self.legacy_snapshot()

        report = migrate_legacy_state(self.legacy, self.data)

        self.assertEqual(sorted(report.copied), sorted(before))
        self.assertEqual(report.kept, [])
        for relative, text in before.items():
            self.assertEqual((self.data / relative).read_text(encoding="utf-8"), text)
        self.assertEqual(self.legacy_snapshot(), before, "The originals are left untouched.")
        marker = json.loads((self.data / MIGRATION_MARKER).read_text(encoding="utf-8"))
        self.assertEqual(marker["source"], str(self.legacy))
        self.assertFalse(list(self.data.rglob("*.migrating")), "No temporary copies are left behind.")

        # A project deleted in the per-user folder later must not come back from the old folder.
        (self.data / "migration-projects" / "executions" / "e1.jsonl").unlink()
        self.assertTrue(migrate_legacy_state(self.legacy, self.data).skipped)
        self.assertFalse((self.data / "migration-projects" / "executions" / "e1.jsonl").exists())

    def test_newer_destination_files_are_kept_and_folders_merged(self) -> None:
        self.write(self.legacy / "connection.json", "old connections")
        self.write(self.legacy / "migration-projects" / "a.json", "old a")
        self.write(self.legacy / "migration-projects" / "b.json", "old b")
        self.write(self.data / "connection.json", "new connections")
        self.write(self.data / "migration-projects" / "a.json", "new a")

        report = migrate_legacy_state(self.legacy, self.data)

        self.assertEqual(sorted(report.kept), ["connection.json", "migration-projects/a.json"])
        self.assertEqual(report.copied, ["migration-projects/b.json"])
        self.assertEqual((self.data / "connection.json").read_text(encoding="utf-8"), "new connections")
        self.assertEqual((self.data / "migration-projects" / "a.json").read_text(encoding="utf-8"), "new a")
        self.assertEqual((self.data / "migration-projects" / "b.json").read_text(encoding="utf-8"), "old b")
        self.assertEqual((self.legacy / "connection.json").read_text(encoding="utf-8"), "old connections")

    def test_only_named_items_and_nothing_to_do(self) -> None:
        self.assertTrue(migrate_legacy_state(self.legacy, self.data).skipped, "An empty old folder needs no marker.")
        self.assertFalse(self.data.exists())
        self.write(self.legacy / "connection.json", "c")
        self.write(self.legacy / "modeling.json", "m")
        report = migrate_legacy_state(self.legacy, self.data, ["modeling.json"])
        self.assertEqual(report.copied, ["modeling.json"])
        self.assertFalse((self.data / "connection.json").exists(), "An item moved elsewhere by an override is not copied.")

    def test_same_folder_is_not_migrated(self) -> None:
        self.write(self.legacy / "connection.json", "c")
        self.assertTrue(migrate_legacy_state(self.legacy, self.legacy).skipped)
        self.assertFalse((self.legacy / MIGRATION_MARKER).exists())

    def test_failed_copy_is_retried_on_the_next_start(self) -> None:
        self.write(self.legacy / "connection.json", "c")
        self.write(self.legacy / "modeling.json", "m")
        real_copy = __import__("shutil").copy2

        def flaky(source, destination):
            if Path(source).name == "modeling.json":
                raise PermissionError("locked")
            return real_copy(source, destination)

        with patch("app.user_data.shutil.copy2", side_effect=flaky):
            report = migrate_legacy_state(self.legacy, self.data)
        self.assertEqual(report.failed, ["modeling.json"])
        self.assertFalse((self.data / MIGRATION_MARKER).exists())

        report = migrate_legacy_state(self.legacy, self.data)
        self.assertEqual((report.copied, report.kept), (["modeling.json"], ["connection.json"]))
        self.assertTrue((self.data / MIGRATION_MARKER).exists())



class PreviousFolderTests(unittest.TestCase):
    """State of builds that named the per-user folder EndlessControl moves into SQLStudio2, as app.main does it."""

    def test_state_and_marker_come_over_once_and_newer_files_stay(self) -> None:
        with tempfile.TemporaryDirectory(prefix="endless previous ") as temp:
            previous, current = Path(temp) / "EndlessControl", Path(temp) / "SQLStudio2"
            for name, text in (("connection.json", "old connections"), ("migration-projects/a.json", "{}"),
                               (MIGRATION_MARKER, "{}"), ("backend.lock", ""), ("logs/backend.log", "old log")):
                (previous / name).parent.mkdir(parents=True, exist_ok=True)
                (previous / name).write_text(text, encoding="utf-8")
            (current / "modeling.json").parent.mkdir(parents=True)
            (current / "modeling.json").write_text("newer", encoding="utf-8")
            (previous / "modeling.json").write_text("older", encoding="utf-8")

            names = ["connection.json", "modeling.json", "model-recovery", "migration-projects", MIGRATION_MARKER]
            report = migrate_legacy_state(previous, current, names, PREVIOUS_FOLDER_MARKER)

            self.assertEqual(sorted(report.copied), ["connection.json", MIGRATION_MARKER, "migration-projects/a.json"])
            self.assertEqual((current / "modeling.json").read_text(encoding="utf-8"), "newer")
            self.assertFalse((current / "backend.lock").exists() or (current / "logs").exists(), "only state comes over")
            self.assertTrue((current / PREVIOUS_FOLDER_MARKER).is_file())
            self.assertTrue((previous / "connection.json").is_file(), "the earlier folder is left as it was")
            (current / "connection.json").unlink()
            self.assertTrue(migrate_legacy_state(previous, current, names, PREVIOUS_FOLDER_MARKER).skipped, "once only")
            self.assertTrue(migrate_legacy_state(Path(temp) / "backend", current).skipped is True)


if __name__ == "__main__":
    unittest.main()
