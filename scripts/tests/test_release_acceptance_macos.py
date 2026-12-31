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

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from scripts.release_acceptance_macos import app_processes, query_page, saved_port, temporary_config


class MacAcceptanceTests(unittest.TestCase):
    def test_config_restored_even_on_failure(self) -> None:
        with TemporaryDirectory() as directory:
            config = Path(directory) / "config.json"
            original = b'{"backend":{"port":8012},"theme":"dark"}\n'
            config.write_bytes(original)
            with self.assertRaises(RuntimeError), temporary_config(config):
                self.assertFalse(config.exists())
                config.write_bytes(b'{"backend":{"port":8001}}')
                raise RuntimeError("launch failed")
            self.assertEqual(config.read_bytes(), original)
            self.assertEqual(list(config.parent.iterdir()), [config])

    def test_config_created_by_acceptance_is_removed(self) -> None:
        with TemporaryDirectory() as directory:
            config = Path(directory) / "config.json"
            with temporary_config(config):
                config.write_bytes(b"{}")
            self.assertFalse(config.exists())

    def test_fallback_requires_a_valid_nondefault_port(self) -> None:
        self.assertEqual(saved_port({"backend": {"port": 8001}}), 8001)
        for port in (None, True, 0, 8000, 65536, "8001", 8001.5):
            with self.subTest(port=port), self.assertRaises(ValueError):
                saved_port({"backend": {"port": port}})

    def test_match_only_this_copy_including_an_orphan_backend(self) -> None:
        app = Path("/tmp/acceptance test/SQLStudio2.app")
        listing = f"""
            21 {app}/Contents/MacOS/endless-control-mac
            23 {app}/Contents/Resources/runtime/bin/python3 -I {app}/Contents/Resources/backend/desktop_backend.py --config /a b
            25 /usr/bin/python3 -I /tmp/other/backend/desktop_backend.py --config /c
            27 /Applications/SQLStudio2.app/Contents/MacOS/endless-control-mac
            28 {app}/Contents/Resources/runtime/bin/python3 scripts/release_acceptance_macos.py {app}
        """
        self.assertEqual(app_processes(app, listing), ([21], [23]))
        self.assertEqual(app_processes(app, "\n".join(listing.splitlines()[2:])), ([], [23]))

    def test_probe_escapes_paths_and_preserves_page(self) -> None:
        with TemporaryDirectory() as directory:
            web = Path(directory)
            page = web / "index.html"
            page.write_text("<html></html>", encoding="utf-8")
            query_page(web, Path('test"</script>.duckdb'), 12345)
            contents = page.read_text(encoding="utf-8")
            self.assertTrue(contents.startswith("<html></html>"))
            self.assertEqual(contents.count("</script>"), 1)
            self.assertIn("http://127.0.0.1:12345/", contents)
