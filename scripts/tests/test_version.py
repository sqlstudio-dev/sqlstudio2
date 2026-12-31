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
# This program is distributed in the hope that it will be useful, but
# WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
# the GNU General Public License, version 2.0, for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program; if not, write to the Free Software Foundation, Inc.,
# 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA

import io
import os
import unittest
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from scripts import version


class VersionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.errors = self.enterContext(redirect_stderr(io.StringIO()))
        self.files = {
            "VERSION": b"1.0.0\r\n",
            "web/package.json": b'{\r\n  "version": "1.0.0",\r\n  "private": true\r\n}\r\n',
            "web/package-lock.json": (
                b'{\n  "version": "1.0.0",\n  "packages": {\n'
                b'    "": {\n      "name": "web",\n      "version": "1.0.0"\n    },\n'
                b'    "node_modules/example": {\n      "version": "1.0.0"\n    }\n  }\n}\n'
            ),
            "hosts/macos/Info.plist": (
                b'<plist version="1.0"><dict>\n'
                b"<key>CFBundleShortVersionString</key>\n<string>1.0.0</string>\n"
                b"<key>CFBundleVersion</key><string>21</string>\n</dict></plist>\n"
            ),
            "hosts/linux/meson.build": b"project('endless-control', 'c', version: '1.0.0')\n",
            "backend/app/main.py": (
                b'# Historical version "1.0.0"\n'
                b'app = FastAPI(title="API", version="1.0.0", lifespan=lifespan)\n'
            ),
        }
        for filename, contents in self.files.items():
            path = self.root / filename
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(contents)

    def run_command(self, *args: str) -> int:
        return version.main(list(args), root=self.root)

    def assert_original_files(self) -> None:
        files = {
            path.relative_to(self.root).as_posix()
            for path in self.root.rglob("*")
            if path.is_file()
        }
        self.assertEqual(files, set(self.files))
        for filename, original in self.files.items():
            self.assertEqual((self.root / filename).read_bytes(), original)

    def test_set_preserves_other_values_and_formatting(self) -> None:
        self.assertEqual(self.run_command("check"), 0)
        self.assertEqual(self.run_command("set", "1.1.0-rc.1+build.007"), 0)
        self.assertEqual(self.run_command("check"), 0)

        updated = b"1.1.0-rc.1+build.007"
        for filename, original in self.files.items():
            with self.subTest(filename=filename):
                if filename.endswith("Info.plist"):
                    expected = original.replace(b"<string>1.0.0", b"<string>1.1.0")
                elif filename.endswith("package-lock.json"):
                    expected = original.replace(b"1.0.0", updated, 2)
                elif filename.endswith("main.py"):
                    expected = original.replace(b'version="1.0.0"', b'version="' + updated + b'"')
                else:
                    expected = original.replace(b"1.0.0", updated)
                self.assertEqual((self.root / filename).read_bytes(), expected)

    def test_check_reports_all_mismatched_declarations(self) -> None:
        for filename in ("web/package-lock.json", "hosts/macos/Info.plist", "backend/app/main.py"):
            (self.root / filename).write_bytes(self.files[filename].replace(b"1.0.0", b"2.0.0"))

        self.assertEqual(self.run_command("check"), 1)
        for field in ('packages[""].version', "CFBundleShortVersionString", "FastAPI version"):
            self.assertIn(f"{field} is '2.0.0'; expected '1.0.0'", self.errors.getvalue())

    def test_fastapi_version_uses_the_keyword_literal_and_preserves_comments(self) -> None:
        app = self.root / "backend/app/main.py"
        original = (
            'app = FastAPI(title="Café", version="2.0.0",  # version="1.0.0"\r\n'
            "              lifespan=lifespan)\r\n"
        ).encode("utf-8")
        app.write_bytes(original)

        self.assertEqual(self.run_command("check"), 1)
        self.assertIn("FastAPI version is '2.0.0'; expected '1.0.0'", self.errors.getvalue())
        self.assertEqual(self.run_command("set", "3.0.0"), 0)
        self.assertEqual(app.read_bytes(), original.replace(b'version="2.0.0"', b'version="3.0.0"'))
        self.assertEqual(self.run_command("check"), 0)

    def test_fastapi_version_ignores_other_applications(self) -> None:
        app = self.root / "backend/app/main.py"
        helper = b'def create_app():\r\n    return FastAPI(version="1.0.0")\r\n'
        original = b"app = FastAPI()\r\n" + helper
        app.write_bytes(original)
        self.assertEqual(self.run_command("check"), 1)
        self.assertEqual(self.run_command("set", "2.0.0"), 1)
        self.assertEqual(app.read_bytes(), original)

        other_applications = b'other = FastAPI(version="1.0.0")\r\n' + helper
        app.write_bytes(b'app: FastAPI = FastAPI(version="1.0.0")\r\n' + other_applications)
        self.assertEqual(self.run_command("check"), 0)
        self.assertEqual(self.run_command("set", "2.0.0"), 0)
        self.assertEqual(
            app.read_bytes(), b'app: FastAPI = FastAPI(version="2.0.0")\r\n' + other_applications
        )

    def test_set_rejects_invalid_semver_before_writing(self) -> None:
        for invalid in ("v1.0.0", "1.0", "01.0.0", "1.0.0-rc.01", "1.0.0+", "1.0.0+build..1"):
            with self.subTest(version=invalid):
                self.assertEqual(self.run_command("set", invalid), 1)
        self.assert_original_files()

    def test_windows_assembly_limit_applies_to_set_and_check(self) -> None:
        for invalid in ("65535.0.0", "1.65535.0", "1.0.65535-rc.1"):
            with self.subTest(version=invalid):
                self.assertEqual(self.run_command("set", invalid), 1)
                self.assertIn(
                    "Windows assembly version components must be at most 65534",
                    self.errors.getvalue(),
                )
        self.assert_original_files()

        version_file = self.root / "VERSION"
        version_file.write_text("65535.0.0\n", encoding="utf-8")
        self.errors.truncate(0)
        self.errors.seek(0)
        self.assertEqual(self.run_command("check"), 1)
        self.assertIn(
            "Windows assembly version components must be at most 65534", self.errors.getvalue()
        )

        self.assertEqual(self.run_command("set", "65534.65534.65534-rc.1+build.65535"), 0)
        self.assertEqual(self.run_command("check"), 0)

    def test_failed_staging_leaves_all_files_untouched(self) -> None:
        stage_contents = version.stage_contents

        def fail_staging(path: Path, contents: str, mode: int, temporary: set[Path]) -> Path:
            if path.name == "main.py":
                raise PermissionError("test staging failure")
            return stage_contents(path, contents, mode, temporary)

        with patch.object(version, "stage_contents", side_effect=fail_staging):
            self.assertEqual(self.run_command("set", "2.0.0"), 1)
        self.assertIn("test staging failure", self.errors.getvalue())
        self.assert_original_files()

    def test_failed_replace_restores_earlier_replacements(self) -> None:
        replace = os.replace
        app = self.root / "backend/app/main.py"

        def fail_replace(source: Path, destination: Path) -> None:
            self.assertEqual(source.parent, destination.parent)
            if destination.name == "VERSION":
                self.assertIn(b'version="2.0.0"', app.read_bytes())
                raise PermissionError("test replace failure")
            replace(source, destination)

        with patch.object(os, "replace", side_effect=fail_replace):
            self.assertEqual(self.run_command("set", "2.0.0"), 1)
        self.assertIn("test replace failure", self.errors.getvalue())
        self.assert_original_files()

    def test_cleanup_failure_reports_outcome_and_keeps_cleaning(self) -> None:
        unlink = Path.unlink
        for update_fails in (True, False):
            with self.subTest(update_fails=update_fails):
                leftovers: list[Path] = []

                def fail_first_cleanup(path: Path, missing_ok: bool = False) -> None:
                    if not leftovers and path.suffix == ".tmp" and path.exists():
                        leftovers.append(path)
                        raise OSError("test cleanup failure")
                    unlink(path, missing_ok=missing_ok)

                replace_override = (
                    patch.object(os, "replace", side_effect=OSError("test write failure"))
                    if update_fails
                    else nullcontext()
                )
                self.errors.seek(0)
                self.errors.truncate()
                with patch.object(Path, "unlink", fail_first_cleanup), replace_override:
                    self.assertEqual(self.run_command("set", "2.0.0"), int(update_fails))

                self.assertEqual(len(leftovers), 1)
                self.assertEqual(list(self.root.rglob("*.tmp")), leftovers)
                self.assertIn(str(leftovers[0]), self.errors.getvalue())
                self.assertIn("test cleanup failure", self.errors.getvalue())
                leftovers[0].unlink()
                if update_fails:
                    self.assertIn("test write failure", self.errors.getvalue())
                    self.assertIn(
                        "Temporary files remain after the failed version update",
                        self.errors.getvalue(),
                    )
                    self.assert_original_files()
                else:
                    self.assertIn(
                        "Version updated with leftover temporary files", self.errors.getvalue()
                    )
                    self.assertEqual((self.root / "VERSION").read_bytes(), b"2.0.0\r\n")
                    self.assertEqual(self.run_command("check"), 0)

    def test_missing_declaration_prevents_edits(self) -> None:
        filename = "backend/app/main.py"
        original = b'app = FastAPI(title="API")\n'
        (self.root / filename).write_bytes(original)
        self.assertEqual(self.run_command("check"), 1)
        self.assertEqual(self.run_command("set", "2.0.0"), 1)
        self.assertIn(
            f"{filename}: expected exactly one FastAPI version declaration", self.errors.getvalue()
        )
        self.assertEqual((self.root / filename).read_bytes(), original)
        for path, contents in self.files.items():
            if path != filename:
                self.assertEqual((self.root / path).read_bytes(), contents)

    def test_tag_matches_exact_version(self) -> None:
        self.assertEqual(self.run_command("set", "1.1.0-rc.1"), 0)
        self.assertEqual(self.run_command("tag-check", "v1.1.0-rc.1"), 0)
        for tag in ("v1.1.0", "1.1.0-rc.1", "v1.1.0-rc.1+build"):
            with self.subTest(tag=tag):
                self.assertEqual(self.run_command("tag-check", tag), 1)

    def test_release_and_hotfix_branches_match_version(self) -> None:
        for branch in ("release/1.0.0", "hotfix/1.0.0"):
            with self.subTest(branch=branch):
                self.assertEqual(self.run_command("branch-check", branch), 0)

    def test_branch_version_mismatch_suggests_version_update(self) -> None:
        self.assertEqual(self.run_command("branch-check", "release/1.2.0"), 1)
        self.assertIn("VERSION is '1.0.0'", self.errors.getvalue())
        self.assertIn("branch 'release/1.2.0' requires '1.2.0'", self.errors.getvalue())
        self.assertIn("python scripts/version.py set 1.2.0", self.errors.getvalue())

    def test_other_branches_skip_version_check(self) -> None:
        (self.root / "VERSION").unlink()
        with redirect_stdout(io.StringIO()) as output:
            self.assertEqual(self.run_command("branch-check", "develop"), 0)
        self.assertIn("No version check applies to branch 'develop'", output.getvalue())

    def test_malformed_release_branch_names_skip_version_check(self) -> None:
        for branch in ("release/01.0.0", "release/1.0.0-rc.1", "release/1.0.0+build"):
            with self.subTest(branch=branch), redirect_stdout(io.StringIO()) as output:
                self.assertEqual(self.run_command("branch-check", branch), 0)
                self.assertIn(f"No version check applies to branch {branch!r}", output.getvalue())


if __name__ == "__main__":
    unittest.main()
