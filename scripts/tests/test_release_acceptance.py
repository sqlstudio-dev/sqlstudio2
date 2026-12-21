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

import io
import os
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from scripts import release_acceptance as acceptance


class FailureDiagnosticsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.folder = Path(self.enterContext(TemporaryDirectory()))
        self.config = self.folder / "config.json"
        self.enterContext(patch.dict(os.environ, GITHUB_ACTIONS="true", GITHUB_WORKSPACE=str(self.folder)))
        self.http = self.enterContext(patch("http.client.HTTPConnection"))
        self.capture = self.enterContext(patch("subprocess.run"))

    def test_sanitized_evidence_survives_screenshot_failure(self) -> None:
        self.config.write_text('{"backend":{"port":8001},"token":"private"}', encoding="utf-8")
        (self.folder / "logs").mkdir()
        (self.folder / "logs/backend.log").write_text(
            "Bound 127.0.0.1:8001\nX-Endless-Credential: private\nStart-up failed (startup_failed): private",
            encoding="utf-8",
        )
        self.http.return_value.getresponse.return_value.__enter__.return_value.status = 401
        self.capture.side_effect = OSError("private")
        stderr = io.BytesIO(b"gio launch exit=0\nbwrap: Operation not permitted\nAuthorization: private")
        output = io.StringIO()
        with redirect_stdout(output), self.assertRaisesRegex(SystemExit, "original failure"):
            with acceptance.failure_diagnostics(self.config, self.folder, lambda: [12], lambda: [34], stderr):
                raise SystemExit("original failure")
        self.http.return_value.request.assert_called_once_with("GET", "/api/health")
        self.assertIn("HTTP 401", output.getvalue())
        host = (self.folder / "host.log").read_text(encoding="utf-8")
        backend = (self.folder / "backend.log").read_text(encoding="utf-8")
        self.assertIn("gio launch exit=0", host)
        self.assertIn("Operation not permitted", host)
        self.assertIn("startup_failed", backend)
        self.assertNotIn("private", host + backend + output.getvalue())

    def test_success_collects_nothing(self) -> None:
        with acceptance.failure_diagnostics(self.config, self.folder, list, list, io.BytesIO()):
            pass
        self.http.assert_not_called()
        self.capture.assert_not_called()
        self.assertEqual(list(self.folder.iterdir()), [])
