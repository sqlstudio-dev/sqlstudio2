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
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from tempfile import TemporaryDirectory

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

    def test_set_rejects_invalid_semver_before_writing(self) -> None:
        for invalid in ("v1.0.0", "1.0", "01.0.0", "1.0.0-rc.01", "1.0.0+", "1.0.0+build..1"):
            with self.subTest(version=invalid):
                self.assertEqual(self.run_command("set", invalid), 1)
        for filename, original in self.files.items():
            self.assertEqual((self.root / filename).read_bytes(), original)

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


if __name__ == "__main__":
    unittest.main()
