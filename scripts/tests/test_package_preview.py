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
import json
import os
import sys
import tarfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from zipfile import ZipFile


class PackagePreviewTests(unittest.TestCase):
    def setUp(self) -> None:
        scripts_dir = Path(__file__).resolve().parents[1]
        with patch.object(sys, "path", [str(scripts_dir), *sys.path]):
            self.package = run_path(str(scripts_dir / "package-preview.py"))

    def test_extracts_under_one_folder_named_after_the_archive(self) -> None:
        archive_preview = self.package["archive_preview"]

        for platform, extension in (("windows-x64", "zip"), ("macos-arm64", "tar.gz")):
            with self.subTest(extension=extension), TemporaryDirectory() as temp_dir:
                root = Path(temp_dir)
                directory = f"SQLStudio2-1.1.0-rc.1-{platform}-preview"
                archive = root / f"{directory}.{extension}"
                payload = root / "payload"
                payload.write_bytes(b"preview test data")
                names = ["BUILD-INFO.json", "VERSION", "web/dist/index.html"]
                extract_to = root / "extracted"
                extract_to.mkdir()

                with redirect_stdout(io.StringIO()) as listing:
                    archive_preview(archive, dict.fromkeys(names, payload))

                if extension == "zip":
                    with ZipFile(archive) as bundle:
                        bundle.extractall(extract_to)
                else:
                    with tarfile.open(archive, "r:gz") as bundle:
                        bundle.extractall(extract_to, filter="data")

                self.assertEqual(list(extract_to.iterdir()), [extract_to / directory])
                self.assertEqual(
                    listing.getvalue().splitlines(), [f"{directory}/{name}" for name in names]
                )
                for name in names:
                    self.assertEqual((extract_to / directory / name).read_bytes(), payload.read_bytes())

    def test_preview_records_build_kind_and_full_source_ref(self) -> None:
        main = self.package["main"]
        for kind, ref in (("test", "refs/heads/develop"), ("release", "refs/tags/v1.1.0")):
            with self.subTest(kind=kind), TemporaryDirectory() as temp_dir:
                root = Path(temp_dir)
                (root / "VERSION").write_text("1.1.0\n", encoding="utf-8")
                env = {
                    "BUILD_KIND": kind,
                    "GITHUB_REF": ref,
                    "GITHUB_REPOSITORY": "owner/repo",
                    "GITHUB_RUN_ID": "42",
                    "GITHUB_SERVER_URL": "https://github.com",
                    "RELEASE_SHA": "build-commit",
                    "RUNNER_ARCH": "X64",
                    "RUNNER_IMAGE": "windows-2025",
                    "RUNNER_OS": "Windows",
                    "WEB_NODE_VERSION": "v24.0.0",
                }
                with (
                    patch.dict(os.environ, env),
                    patch.dict(main.__globals__, {"ROOT": root, "preview_files": lambda _: {}}),
                    patch("subprocess.check_output", return_value="10.0.0"),
                    redirect_stdout(io.StringIO()),
                ):
                    main()

                name = "SQLStudio2-1.1.0-windows-x64-preview"
                with ZipFile(root / "release-assets" / f"{name}.zip") as bundle:
                    build_info = json.loads(bundle.read(f"{name}/BUILD-INFO.json"))
                self.assertEqual(build_info["build_kind"], kind)
                self.assertEqual(build_info["source_ref"], ref)


if __name__ == "__main__":
    unittest.main()
