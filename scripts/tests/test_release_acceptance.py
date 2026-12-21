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
import runpy
import sys
import unittest
from contextlib import nullcontext, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from scripts import release_acceptance as acceptance


class WindowsPolicyTests(unittest.TestCase):
    policy = r"Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments"

    def setUp(self) -> None:
        self.keys: dict[str, dict[str, tuple[str, int]]] = {"Software": {}}
        registry = Mock(HKEY_CURRENT_USER=1, KEY_QUERY_VALUE=1, KEY_SET_VALUE=2, REG_SZ=1)

        def open_key(user: int, path: str, *args: int) -> nullcontext[str]:
            self.assertEqual(user, registry.HKEY_CURRENT_USER)
            if path not in self.keys:
                raise FileNotFoundError
            return nullcontext(path)

        def create_key(user: int, path: str) -> nullcontext[str]:
            self.keys[path] = {}
            return open_key(user, path)

        def query_value(path: str, name: str) -> tuple[str, int]:
            if name not in self.keys[path]:
                raise FileNotFoundError
            return self.keys[path][name]

        def set_value(path: str, name: str, reserved: int, kind: int, value: str) -> None:
            self.keys[path][name] = (value, kind)

        registry.OpenKey = open_key
        registry.CreateKey = create_key
        registry.QueryValueEx = query_value
        registry.SetValueEx = set_value
        registry.DeleteValue = lambda path, name: self.keys[path].pop(name)
        registry.QueryInfoKey = lambda path: (sum(k.startswith(path + "\\") for k in self.keys), len(self.keys[path]), 0)
        registry.DeleteKey = lambda user, path: self.keys.pop(path)
        modules = {"winreg": registry, "websockets": Mock(), "release_acceptance": acceptance}
        script = Path(acceptance.__file__).with_name("release_acceptance_windows.py")
        with patch.dict(sys.modules, modules), patch.dict(os.environ, APPDATA="fake"):
            self.debug_port_policy = runpy.run_path(str(script))["debug_port_policy"]

    def test_only_host_gets_debugging_and_new_keys_are_removed_after_failure(self) -> None:
        with self.assertRaises(SystemExit), self.debug_port_policy():
            self.assertEqual(self.keys[self.policy], {"WindowsHost.exe": ("--remote-debugging-port=9339", 1)})
            raise SystemExit("launch failed")
        self.assertEqual(self.keys, {"Software": {}})

    def test_restores_prior_value_and_type(self) -> None:
        prior = ("--previous", 2)
        self.keys[self.policy] = {"WindowsHost.exe": prior}
        with self.debug_port_policy():
            self.assertEqual(self.keys[self.policy]["WindowsHost.exe"], ("--remote-debugging-port=9339", 1))
        self.assertEqual(self.keys[self.policy], {"WindowsHost.exe": prior})

    def test_keeps_other_policy_added_during_run(self) -> None:
        with self.debug_port_policy():
            self.keys[self.policy]["other.exe"] = ("--other", 1)
        self.assertEqual(self.keys[self.policy], {"other.exe": ("--other", 1)})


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
