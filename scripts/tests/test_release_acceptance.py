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
import json
import os
import runpy
import subprocess
import sys
import unittest
from contextlib import nullcontext, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from scripts import release_acceptance as acceptance


class WindowsScriptCase(unittest.TestCase):
    policy = r"Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments"
    flag = "--remote-debugging-port=9339"

    def setUp(self) -> None:
        machine = 2
        # Key path -> values (value, kind).
        self.machine = machine
        self.keys: dict[str, dict[str, tuple[str, int]]] = {"Software": {}}
        self.writable = True
        self.enterContext(patch.dict(os.environ, APPDATA="fake"))
        registry = Mock(HKEY_CURRENT_USER=1, HKEY_LOCAL_MACHINE=machine, KEY_QUERY_VALUE=1, KEY_SET_VALUE=2, REG_SZ=1)

        def open_key(root: int, path: str, *args: int) -> nullcontext[str]:
            assert root == machine, "only the machine hive may be touched"
            if path not in self.keys:
                raise FileNotFoundError
            return nullcontext(path)

        def create_key(root: int, path: str) -> nullcontext[str]:
            assert root == machine, "only the machine hive may be touched"
            if not self.writable:
                raise PermissionError
            self.keys[path] = {}
            return open_key(root, path)

        def query_value(key: str, name: str) -> tuple[str, int]:
            if name not in self.keys[key]:
                raise FileNotFoundError
            return self.keys[key][name]

        def set_value(key: str, name: str, reserved: int, kind: int, value: str) -> None:
            if not self.writable:
                raise PermissionError
            self.keys[key][name] = (value, kind)

        self.registry = registry
        registry.OpenKey = open_key
        registry.CreateKey = create_key
        registry.QueryValueEx = query_value
        registry.SetValueEx = set_value
        registry.DeleteValue = lambda key, name: self.keys[key].pop(name)
        registry.QueryInfoKey = lambda key: (sum(k.startswith(key + "\\") for k in self.keys), len(self.keys[key]), 0)
        registry.DeleteKey = lambda root, path: self.keys.pop(path)
        modules = {"winreg": registry, "websockets": Mock(), "release_acceptance": acceptance}
        script = Path(acceptance.__file__).with_name("release_acceptance_windows.py")
        with patch.dict(sys.modules, modules):
            self.module = runpy.run_path(str(script))
        self.debug_port_policy = self.module["debug_port_policy"]


class WindowsPolicyTests(WindowsScriptCase):
    def test_sets_only_the_machine_policy_and_removes_new_keys_after_failure(self) -> None:
        stdout = io.StringIO()
        with redirect_stdout(stdout), self.assertRaises(SystemExit), self.debug_port_policy():
            self.assertEqual(self.keys[self.policy], {"WindowsHost.exe": (self.flag, 1)})
            raise SystemExit("launch failed")
        self.assertIn("HKLM policy WindowsHost.exe", stdout.getvalue())
        self.assertEqual(self.keys, {"Software": {}})

    def test_restores_prior_value_and_type(self) -> None:
        prior = ("--previous", 2)
        self.keys[self.policy] = {"WindowsHost.exe": prior}
        with redirect_stdout(io.StringIO()), self.debug_port_policy():
            self.assertEqual(self.keys[self.policy]["WindowsHost.exe"], (self.flag, 1))
        self.assertEqual(self.keys[self.policy], {"WindowsHost.exe": prior})

    def test_keeps_other_policy_added_during_run(self) -> None:
        with redirect_stdout(io.StringIO()), self.debug_port_policy():
            self.keys[self.policy]["other.exe"] = ("--other", 1)
        self.assertEqual(self.keys[self.policy], {"other.exe": ("--other", 1)})

    def test_value_changed_during_the_run_is_left_as_found(self) -> None:
        self.keys[self.policy] = {"WindowsHost.exe": ("--previous", 2)}
        for refreshed in (("--other", 1), (self.flag, 2)):
            with self.subTest(refreshed=refreshed):
                stdout = io.StringIO()
                with redirect_stdout(stdout), self.debug_port_policy():
                    self.keys[self.policy]["WindowsHost.exe"] = refreshed
                self.assertEqual(self.keys[self.policy], {"WindowsHost.exe": refreshed})
                self.assertIn("WebView2 policy changed during the run; left as is", stdout.getvalue())
                self.assertNotIn("--other", stdout.getvalue())
                self.keys[self.policy] = {"WindowsHost.exe": ("--previous", 2)}

    def test_value_deleted_during_the_run_stays_deleted(self) -> None:
        stdout = io.StringIO()
        with redirect_stdout(stdout), self.debug_port_policy():
            del self.keys[self.policy]["WindowsHost.exe"]
        self.assertIn("left as is", stdout.getvalue())
        self.assertEqual(self.keys, {"Software": {}})

    def test_denied_machine_policy_stops_the_run_and_asks_for_an_elevated_shell(self) -> None:
        self.writable = False
        with self.assertRaisesRegex(SystemExit, "elevated shell"), self.debug_port_policy():
            self.fail("the run must not start without the policy")
        self.assertEqual(self.keys, {"Software": {}})

    def test_partially_created_keys_are_removed_when_the_value_cannot_be_set(self) -> None:
        def refuse(key: str, name: str, reserved: int, kind: int, value: str) -> None:
            raise PermissionError

        self.registry.SetValueEx = refuse
        with self.assertRaisesRegex(SystemExit, "elevated shell"), self.debug_port_policy():
            self.fail("the run must not start without the policy")
        self.assertEqual(self.keys, {"Software": {}})

    def test_failed_rollback_is_not_reported_as_a_denied_write(self) -> None:
        def refuse_set(key: str, name: str, reserved: int, kind: int, value: str) -> None:
            raise PermissionError("set")

        def refuse_delete(root: int, path: str) -> None:
            raise PermissionError("delete")

        self.registry.SetValueEx = refuse_set
        self.registry.DeleteKey = refuse_delete
        with self.assertRaisesRegex(PermissionError, "delete"), self.debug_port_policy():
            self.fail("the run must not start without the policy")

    def test_arguments_are_refused(self) -> None:
        with patch.object(sys, "argv", ["release_acceptance_windows.py", "--probe-devtools"]), \
                patch.dict(sys.modules, {"winreg": self.registry, "websockets": Mock(), "release_acceptance": acceptance}):
            with self.assertRaisesRegex(SystemExit, "usage"):
                runpy.run_path(str(Path(acceptance.__file__).with_name("release_acceptance_windows.py")),
                               run_name="__main__")


class WebViewDebugFlagTests(WindowsScriptCase):
    host = {"Id": 10, "Parent": 1, "Name": "WindowsHost.exe", "Host": True, "Flag": False}

    @staticmethod
    def process(pid: int, parent: int, flag: bool, name: str = "msedgewebview2.exe") -> dict[str, object]:
        return {"Id": pid, "Parent": parent, "Name": name, "Host": False, "Flag": flag}

    def lookup(self, output: str, stderr: str = "", code: int = 0) -> tuple[int, int] | None:
        function = self.module["webview_debug_flag"]
        run = Mock(stdout=output, stderr=stderr, returncode=code)
        with patch.dict(function.__globals__, powershell_run=lambda command: run):
            return function()

    def test_counts_only_processes_descended_from_the_installed_host(self) -> None:
        entries = [self.host, self.process(20, 10, True), self.process(21, 20, False),
                   self.process(30, 99, True), self.process(31, 10, True, "other.exe")]
        self.assertEqual(self.lookup(json.dumps(entries)), (2, 1))

    def test_single_entry_json_object_and_no_processes(self) -> None:
        self.assertEqual(self.lookup(json.dumps(self.host)), (0, 0))
        self.assertEqual(self.lookup("[]"), (0, 0))

    def test_array_with_a_single_entry_and_nulls(self) -> None:
        self.assertEqual(self.lookup(json.dumps([self.host])), (0, 0))
        self.assertEqual(self.lookup(json.dumps([None, self.host, self.process(20, 10, True), None])), (1, 1))

    def test_process_without_a_parent_is_a_root(self) -> None:
        orphan = self.process(20, 0, False)
        self.assertEqual(self.lookup(json.dumps([self.host, orphan, self.process(21, 10, False)])), (1, 0))

    def test_output_with_a_byte_order_mark_or_surrounding_text_is_parsed(self) -> None:
        entries = json.dumps([self.host, self.process(20, 10, True)])
        self.assertEqual(self.lookup("\ufeff" + entries + "\r\n"), (1, 1))
        self.assertEqual(self.lookup("WARNING: slow\r\n" + entries), (1, 1))

    def test_failed_lookup_is_distinct_from_no_processes(self) -> None:
        self.assertIsNone(self.lookup(""))
        self.assertIsNone(self.lookup("not json"))
        self.assertIsNone(self.lookup('[{"Id": "x"}]'))
        self.assertIsNone(self.lookup("[1, 2]"))
        self.assertIsNone(self.lookup('{"a": 1}'))
        self.assertIsNone(self.lookup("[" * 5000))

    def test_every_consumed_field_is_validated_per_row(self) -> None:
        good = self.process(20, 10, True)
        bad = [{**good, "Id": "20"}, {**good, "Id": True}, {**good, "Id": 2.5}, {**good, "Parent": None},
               {**good, "Parent": "10"}, {**good, "Name": None}, {**good, "Name": 7}, {**good, "Host": "False"},
               {**good, "Flag": 1}, {**good, "Flag": None}]
        bad += [{k: v for k, v in good.items() if k != key} for key in good]
        for row in bad:
            with self.subTest(row=row):
                self.assertIsNone(self.lookup(json.dumps([self.host, row])))

    def test_non_zero_exit_timeout_and_start_failure_are_lookup_failures(self) -> None:
        function = self.module["webview_debug_flag"]
        entries = json.dumps([self.host, self.process(20, 10, True)])
        self.assertIsNone(self.lookup(entries, code=1))

        def timeout(command: str) -> None:
            raise subprocess.TimeoutExpired("powershell", 30, output="secret", stderr="secret")

        def missing(command: str) -> None:
            raise FileNotFoundError("secret")

        for raiser in (timeout, missing):
            with patch.dict(function.__globals__, powershell_run=raiser):
                self.assertIsNone(function())
            self.assertNotIn("secret", "".join(self.module["LOOKUP_FAILURE"]))
        self.assertIn("timeout", self.lookup_reason(timeout))

    def lookup_reason(self, raiser: object) -> str:
        function = self.module["webview_debug_flag"]
        with patch.dict(function.__globals__, powershell_run=raiser):
            function()
        return "".join(self.module["LOOKUP_FAILURE"])

    def test_query_stops_on_errors_and_runs_with_a_timeout(self) -> None:
        self.assertIn("$ErrorActionPreference = 'Stop'", self.module["PROCESS_LOOKUP"])
        function = self.module["powershell_run"]
        with patch.object(subprocess, "run") as run:
            function("x")
        self.assertEqual(run.call_args.kwargs["timeout"], 30)

    def test_failed_lookup_keeps_a_category_exit_code_and_lengths_only(self) -> None:
        self.assertIsNone(self.lookup("C:\\secret\\path", stderr="Get-CimInstance : Access denied", code=1))
        reason = "".join(self.module["LOOKUP_FAILURE"])
        self.assertEqual(reason, "non-zero exit, exit 1, stdout 14 chars, stderr 31 chars")

    def test_parent_cycles_terminate(self) -> None:
        self.assertEqual(self.lookup(json.dumps([self.process(20, 21, True), self.process(21, 20, True)])), (0, 0))

    def test_query_matches_the_flag_as_a_whole_argument_only(self) -> None:
        function = self.module["webview_debug_flag"]
        commands: list[str] = []
        with patch.dict(function.__globals__, powershell_run=lambda command: commands.append(command) or Mock(stdout="[]", returncode=0)):
            function()
        self.assertIn("(^|\\s)\\x22?\\-\\-remote\\-debugging\\-port=9339\\x22?(\\s|$)", commands[0])

    def report(self, output: str, final: bool) -> tuple[bool, str]:
        function = self.module["report_debug_flag"]
        stdout = io.StringIO()
        run = Mock(stdout=output, stderr="", returncode=0)
        with redirect_stdout(stdout), patch.dict(function.__globals__, powershell_run=lambda command: run):
            return function(final=final), stdout.getvalue()

    def test_reports_counts_once_processes_exist(self) -> None:
        done, text = self.report(json.dumps([self.host, self.process(20, 10, True)]), final=False)
        self.assertTrue(done)
        self.assertIn("processes: 1, debug flag present: True", text)

    def test_waits_while_there_are_no_processes_and_reports_them_when_final(self) -> None:
        self.assertEqual(self.report("[]", final=False), (False, ""))
        done, text = self.report("[]", final=True)
        self.assertTrue(done)
        self.assertIn("no msedgewebview2.exe process under the installed host", text)

    def test_reports_a_failed_lookup_only_when_final(self) -> None:
        self.assertEqual(self.report("", final=False), (False, ""))
        done, text = self.report("", final=True)
        self.assertTrue(done)
        self.assertIn("process lookup failed (unusable output, exit 0, stdout 0 chars, stderr 0 chars)", text)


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
