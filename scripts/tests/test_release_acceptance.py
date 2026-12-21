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
    flag = "--remote-debugging-port=9339"
    variable = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"

    def setUp(self) -> None:
        user, machine = 1, 2
        # Per root: key path -> values (value, kind).
        self.roots: dict[int, dict[str, dict[str, tuple[str, int]]]] = {
            user: {"Software": {}, "Environment": {}}, machine: {"Software": {}}}
        self.user, self.machine = user, machine
        self.writable = {user: True, machine: True}
        self.broadcasts: list[tuple[object, ...]] = []
        self.environ = self.enterContext(patch.dict(os.environ, APPDATA="fake"))
        os.environ.pop(self.variable, None)
        registry = Mock(HKEY_CURRENT_USER=user, HKEY_LOCAL_MACHINE=machine, KEY_QUERY_VALUE=1, KEY_SET_VALUE=2, REG_SZ=1)

        def open_key(root: int, path: str, *args: int) -> nullcontext[tuple[int, str]]:
            if path not in self.roots[root]:
                raise FileNotFoundError
            return nullcontext((root, path))

        def create_key(root: int, path: str) -> nullcontext[tuple[int, str]]:
            if not self.writable[root]:
                raise PermissionError
            self.roots[root][path] = {}
            return open_key(root, path)

        def query_value(key: tuple[int, str], name: str) -> tuple[str, int]:
            if name not in self.roots[key[0]][key[1]]:
                raise FileNotFoundError
            return self.roots[key[0]][key[1]][name]

        def set_value(key: tuple[int, str], name: str, reserved: int, kind: int, value: str) -> None:
            if not self.writable[key[0]]:
                raise PermissionError
            self.roots[key[0]][key[1]][name] = (value, kind)

        self.registry = registry
        registry.OpenKey = open_key
        registry.CreateKey = create_key
        registry.QueryValueEx = query_value
        registry.SetValueEx = set_value
        registry.DeleteValue = lambda key, name: self.roots[key[0]][key[1]].pop(name)
        registry.QueryInfoKey = lambda key: (sum(k.startswith(key[1] + "\\") for k in self.roots[key[0]]),
                                             len(self.roots[key[0]][key[1]]), 0)
        registry.DeleteKey = lambda root, path: self.roots[root].pop(path)
        ctypes = Mock()
        ctypes.windll.user32.SendMessageTimeoutW = lambda *args: self.broadcasts.append(args)
        modules = {"winreg": registry, "ctypes": ctypes, "websockets": Mock(), "release_acceptance": acceptance}
        script = Path(acceptance.__file__).with_name("release_acceptance_windows.py")
        with patch.dict(sys.modules, modules):
            self.module = runpy.run_path(str(script))
        self.debug_port_policy = self.module["debug_port_policy"]

    def test_applies_all_mechanisms_and_removes_new_keys_after_failure(self) -> None:
        with self.assertRaises(SystemExit), self.debug_port_policy():
            self.assertEqual(self.roots[self.user]["Environment"], {self.variable: (self.flag, 1)})
            self.assertEqual(os.environ[self.variable], self.flag)
            self.assertEqual(self.roots[self.user][self.policy], {"WindowsHost.exe": (self.flag, 1)})
            self.assertEqual(self.roots[self.machine][self.policy], {"WindowsHost.exe": (self.flag, 1)})
            self.assertEqual(len(self.broadcasts), 1)
            self.assertEqual(self.broadcasts[0][3], "Environment")
            self.assertEqual(self.module["APPLIED"], ["user environment variable", "HKCU policy", "HKLM policy"])
            raise SystemExit("launch failed")
        self.assertEqual(self.roots[self.user], {"Software": {}, "Environment": {}})
        self.assertEqual(self.roots[self.machine], {"Software": {}})
        self.assertNotIn(self.variable, os.environ)
        self.assertEqual(len(self.broadcasts), 2)

    def test_restores_prior_values_and_types(self) -> None:
        prior = ("--previous", 2)
        self.roots[self.user]["Environment"][self.variable] = ("--user-env", 2)
        os.environ[self.variable] = "--process-env"
        for root in (self.user, self.machine):
            self.roots[root][self.policy] = {"WindowsHost.exe": prior}
        with self.debug_port_policy():
            for root in (self.user, self.machine):
                self.assertEqual(self.roots[root][self.policy]["WindowsHost.exe"], (self.flag, 1))
        self.assertEqual(self.roots[self.user]["Environment"], {self.variable: ("--user-env", 2)})
        self.assertEqual(os.environ[self.variable], "--process-env")
        for root in (self.user, self.machine):
            self.assertEqual(self.roots[root][self.policy], {"WindowsHost.exe": prior})
        self.assertEqual(len(self.broadcasts), 2)

    def test_keeps_other_policy_added_during_run(self) -> None:
        with self.debug_port_policy():
            self.roots[self.user][self.policy]["other.exe"] = ("--other", 1)
        self.assertEqual(self.roots[self.user][self.policy], {"other.exe": ("--other", 1)})
        self.assertEqual(self.roots[self.machine], {"Software": {}})

    def test_continues_when_machine_policy_is_not_writable(self) -> None:
        self.writable[self.machine] = False
        stdout = io.StringIO()
        with redirect_stdout(stdout), self.debug_port_policy():
            self.assertEqual(self.module["APPLIED"], ["user environment variable", "HKCU policy"])
            self.assertEqual(self.roots[self.user][self.policy], {"WindowsHost.exe": (self.flag, 1)})
        self.assertIn("HKLM policy not applied: PermissionError", stdout.getvalue())
        self.assertEqual(self.roots[self.user], {"Software": {}, "Environment": {}})
        self.assertEqual(self.roots[self.machine], {"Software": {}})

    def test_partially_created_machine_keys_are_removed_when_the_value_cannot_be_set(self) -> None:
        set_value = self.registry.SetValueEx

        def refuse_machine(key: tuple[int, str], name: str, reserved: int, kind: int, value: str) -> None:
            if key[0] == self.machine:
                raise PermissionError
            set_value(key, name, reserved, kind, value)

        self.registry.SetValueEx = refuse_machine
        with redirect_stdout(io.StringIO()), self.debug_port_policy():
            pass
        self.assertEqual(self.roots[self.machine], {"Software": {}})
        self.assertEqual(self.roots[self.user], {"Software": {}, "Environment": {}})

    def test_user_policy_failure_restores_the_environment_variable(self) -> None:
        create_key = self.registry.CreateKey

        def refuse_user(root: int, path: str) -> nullcontext[tuple[int, str]]:
            if root == self.user:
                raise PermissionError
            return create_key(root, path)

        self.registry.CreateKey = refuse_user
        with self.assertRaises(PermissionError), self.debug_port_policy():
            self.fail("the policy must not be applied")
        self.assertEqual(self.roots[self.user], {"Software": {}, "Environment": {}})
        self.assertNotIn(self.variable, os.environ)
        self.assertEqual(len(self.broadcasts), 2)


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
