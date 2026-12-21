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
    variable = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"
    aumid = "com.endlesscontrol.desktop"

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
        self.send = ctypes.windll.user32.SendMessageTimeoutW
        self.send.side_effect = lambda *args: self.broadcasts.append(args) or self.broadcast_result
        self.broadcast_result = 1
        self.ctypes = ctypes
        modules = {"winreg": registry, "ctypes": ctypes, "websockets": Mock(), "release_acceptance": acceptance}
        script = Path(acceptance.__file__).with_name("release_acceptance_windows.py")
        with patch.dict(sys.modules, modules):
            self.module = runpy.run_path(str(script))
        self.debug_port_policy = self.module["debug_port_policy"]


class WindowsPolicyTests(WindowsScriptCase):
    def test_applies_all_mechanisms_and_removes_new_keys_after_failure(self) -> None:
        with self.assertRaises(SystemExit), self.debug_port_policy():
            self.assertEqual(self.roots[self.user]["Environment"], {self.variable: (self.flag, 1)})
            self.assertEqual(os.environ[self.variable], self.flag)
            self.assertEqual(self.roots[self.user][self.policy], {"WindowsHost.exe": (self.flag, 1), self.aumid: (self.flag, 1)})
            self.assertEqual(self.roots[self.machine][self.policy], {"WindowsHost.exe": (self.flag, 1), self.aumid: (self.flag, 1)})
            self.assertEqual(len(self.broadcasts), 1)
            self.assertEqual(self.broadcasts[0][3], "Environment")
            for root in (self.user, self.machine):
                self.assertEqual(self.roots[root][self.policy][self.aumid], (self.flag, 1))
            self.assertEqual(self.module["APPLIED"], [
                "user environment variable", "HKCU policy WindowsHost.exe", "HKCU policy AppUserModelID",
                "HKLM policy WindowsHost.exe", "HKLM policy AppUserModelID"])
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
            self.roots[root][self.policy] = {"WindowsHost.exe": prior, self.aumid: ("--aumid", 2)}
        with self.debug_port_policy():
            for root in (self.user, self.machine):
                self.assertEqual(self.roots[root][self.policy]["WindowsHost.exe"], (self.flag, 1))
                self.assertEqual(self.roots[root][self.policy][self.aumid], (self.flag, 1))
        self.assertEqual(self.roots[self.user]["Environment"], {self.variable: ("--user-env", 2)})
        self.assertEqual(os.environ[self.variable], "--process-env")
        for root in (self.user, self.machine):
            self.assertEqual(self.roots[root][self.policy], {"WindowsHost.exe": prior, self.aumid: ("--aumid", 2)})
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
            self.assertEqual(self.module["APPLIED"], [
                "user environment variable", "HKCU policy WindowsHost.exe", "HKCU policy AppUserModelID"])
            self.assertEqual(self.roots[self.user][self.policy],
                             {"WindowsHost.exe": (self.flag, 1), self.aumid: (self.flag, 1)})
        self.assertIn("HKLM policy WindowsHost.exe not applied: PermissionError", stdout.getvalue())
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
        with self.assertRaises(OSError), self.debug_port_policy():
            self.fail("the policy must not be applied")
        self.assertEqual(self.roots[self.user], {"Software": {}, "Environment": {}})
        self.assertNotIn(self.variable, os.environ)
        self.assertEqual(len(self.broadcasts), 2)

    def test_failed_rollback_of_machine_keys_is_not_reported_as_a_denied_write(self) -> None:
        set_value = self.registry.SetValueEx

        def refuse_machine(key: tuple[int, str], name: str, reserved: int, kind: int, value: str) -> None:
            if key[0] == self.machine:
                raise PermissionError("set")
            set_value(key, name, reserved, kind, value)

        def refuse_delete(root: int, path: str) -> None:
            raise PermissionError("delete")

        self.registry.SetValueEx = refuse_machine
        self.registry.DeleteKey = lambda root, path: refuse_delete(root, path) if root == self.machine else \
            self.roots[root].pop(path)
        stdout = io.StringIO()
        with redirect_stdout(stdout), self.assertRaisesRegex(PermissionError, "delete"), self.debug_port_policy():
            self.fail("the policy must not be applied")
        self.assertNotIn("not applied", stdout.getvalue())
        self.assertEqual(self.roots[self.user], {"Software": {}, "Environment": {}})
        self.assertNotIn(self.variable, os.environ)

    def test_broadcast_declares_pointer_sized_types_and_a_result_buffer(self) -> None:
        self.module["broadcast_environment_change"]()
        self.assertEqual(self.send.restype, self.ctypes.c_ssize_t)
        self.assertEqual(self.send.argtypes, [
            self.ctypes.wintypes.HWND, self.ctypes.wintypes.UINT, self.ctypes.wintypes.WPARAM,
            self.ctypes.wintypes.LPCWSTR, self.ctypes.wintypes.UINT, self.ctypes.wintypes.UINT,
            self.ctypes.POINTER(self.ctypes.c_size_t)])
        self.assertEqual(self.broadcasts[0][4:6], (2, 5000))
        self.assertEqual(self.broadcasts[0][6], self.ctypes.byref.return_value)

    def test_failed_broadcast_is_reported_at_setup_and_restore_without_values(self) -> None:
        self.broadcast_result = 0
        stdout = io.StringIO()
        with redirect_stdout(stdout), self.debug_port_policy():
            pass
        self.assertEqual(stdout.getvalue().count("environment change broadcast failed\n"), 2)
        self.assertNotIn(self.flag, stdout.getvalue())


class MechanismSelectionTests(WindowsScriptCase):
    def apply(self, mechanisms: str | None) -> list[str]:
        with patch.dict(os.environ, {"ACCEPTANCE_DEVTOOLS_MECHANISMS": mechanisms} if mechanisms is not None else {}):
            with redirect_stdout(io.StringIO()), self.debug_port_policy():
                return list(self.module["APPLIED"])

    def test_default_and_blank_apply_every_mechanism(self) -> None:
        everything = ["user environment variable", "HKCU policy WindowsHost.exe", "HKCU policy AppUserModelID",
                      "HKLM policy WindowsHost.exe", "HKLM policy AppUserModelID"]
        self.assertEqual(self.apply(None), everything)
        self.module["APPLIED"].clear()
        self.assertEqual(self.apply(" , "), everything)

    def test_selection_applies_only_the_named_mechanisms_in_a_fixed_order(self) -> None:
        self.assertEqual(self.apply("hklm-aumid, ENV"), ["user environment variable", "HKLM policy AppUserModelID"])
        self.assertEqual(self.roots[self.user], {"Software": {}, "Environment": {}})
        self.assertEqual(self.roots[self.machine], {"Software": {}})

    def test_single_mechanism_touches_nothing_else(self) -> None:
        with self.debug_port_policy(["hkcu-aumid"]):
            self.assertEqual(self.roots[self.user][self.policy], {self.aumid: (self.flag, 1)})
            self.assertEqual(self.roots[self.user]["Environment"], {})
            self.assertNotIn(self.policy, self.roots[self.machine])
            self.assertNotIn(self.variable, os.environ)
            self.assertEqual(self.broadcasts, [])

    def test_unknown_mechanism_is_refused(self) -> None:
        with patch.dict(os.environ, {"ACCEPTANCE_DEVTOOLS_MECHANISMS": "env,hkcu"}):
            with self.assertRaisesRegex(SystemExit, "unknown hkcu"), self.debug_port_policy():
                self.fail("must not apply")


class ProbeTests(WindowsScriptCase):
    def probe(self, answers: dict[str, bool], machine_writable: bool = True) -> list[str]:
        """Runs probe_devtools with the app faked: DevTools answers only while the named mechanism's flag is set."""
        function = self.module["probe_devtools"]
        self.writable[self.machine] = machine_writable
        events: list[str] = []

        def answered(timeout: float) -> bool:
            applied = self.module["APPLIED"]
            events.append(f"launched with {applied}")
            return any(answers.get(name, False) for name in ("env", "hkcu-exe", "hkcu-aumid", "hklm-exe", "hklm-aumid")
                       if self.module["mechanism_label"](name) in applied)

        fakes = dict(host_ids=lambda: [], devtools_answers=answered, stop_app=lambda: events.append("stopped") or True,
                     report_debug_flag=lambda final=False: True)
        with patch.dict(function.__globals__, **fakes), patch.object(os, "startfile", create=True), \
                patch.object(os, "chdir"), redirect_stdout(io.StringIO()) as stdout:
            function()
        self.output = stdout.getvalue()
        return events

    def test_reports_each_mechanism_alone_and_restores_the_machine(self) -> None:
        events = self.probe({"hkcu-aumid": True})
        self.assertEqual(self.output.splitlines(), [
            "probe env: devtools no", "probe hkcu-exe: devtools no", "probe hkcu-aumid: devtools yes",
            "probe hklm-exe: devtools no", "probe hklm-aumid: devtools no"])
        self.assertEqual(events[0], "launched with ['user environment variable']")
        self.assertEqual(events.count("stopped"), 5)
        self.assertEqual(self.roots[self.user], {"Software": {}, "Environment": {}})
        self.assertEqual(self.roots[self.machine], {"Software": {}})
        self.assertNotIn(self.variable, os.environ)

    def test_unwritable_machine_hive_is_reported_as_not_applied_instead_of_no(self) -> None:
        self.probe({}, machine_writable=False)
        self.assertIn("probe hklm-exe: not applied", self.output)
        self.assertIn("probe hklm-aumid: not applied", self.output)
        self.assertIn("probe env: devtools no", self.output)

    def test_refuses_to_start_while_the_app_runs(self) -> None:
        function = self.module["probe_devtools"]
        with patch.dict(function.__globals__, host_ids=lambda: [5]), patch.object(os, "chdir"):
            with self.assertRaisesRegex(SystemExit, "already running"):
                function()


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

    def test_process_without_a_parent_or_flag_text_is_tolerated(self) -> None:
        orphan = {**self.process(20, 0, False), "Parent": None}
        self.assertEqual(self.lookup(json.dumps([self.host, orphan, self.process(21, 10, False)])), (1, 0))

    def test_output_with_a_byte_order_mark_or_surrounding_text_is_parsed(self) -> None:
        entries = json.dumps([self.host, self.process(20, 10, True)])
        self.assertEqual(self.lookup("\ufeff" + entries + "\r\n"), (1, 1))
        self.assertEqual(self.lookup("WARNING: slow\r\n" + entries), (1, 1))

    def test_failed_lookup_is_distinct_from_no_processes(self) -> None:
        self.assertIsNone(self.lookup(""))
        self.assertIsNone(self.lookup("not json"))
        self.assertIsNone(self.lookup('[{"Id": "x"}]'))

    def test_failed_lookup_keeps_why(self) -> None:
        self.assertIsNone(self.lookup("", stderr="Get-CimInstance : Access denied", code=1))
        reason = "".join(self.module["LOOKUP_FAILURE"])
        self.assertIn("exit 1", reason)
        self.assertIn("Access denied", reason)

    def test_parent_cycles_terminate(self) -> None:
        self.assertEqual(self.lookup(json.dumps([self.process(20, 21, True), self.process(21, 20, True)])), (0, 0))

    def test_query_matches_the_flag_as_a_whole_argument_only(self) -> None:
        function = self.module["webview_debug_flag"]
        commands: list[str] = []
        with patch.dict(function.__globals__, powershell_run=lambda command: commands.append(command) or Mock(stdout="[]")):
            function()
        self.assertIn("(^|\\s)\\x22?\\-\\-remote\\-debugging\\-port=9339\\x22?(\\s|$)", commands[0])

    def report(self, output: str, final: bool) -> tuple[bool, str]:
        function = self.module["report_debug_flag"]
        stdout = io.StringIO()
        run = Mock(stdout=output, stderr="", returncode=0)
        with redirect_stdout(stdout), patch.dict(function.__globals__, powershell_run=lambda command: run):
            return function(final=final), stdout.getvalue()

    def test_reports_counts_once_processes_exist(self) -> None:
        self.module["APPLIED"].append("HKCU policy WindowsHost.exe")
        done, text = self.report(json.dumps([self.host, self.process(20, 10, True)]), final=False)
        self.assertTrue(done)
        self.assertIn("HKCU policy WindowsHost.exe", text)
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
        self.assertIn("process lookup failed (exit 0, stdout 0 chars", text)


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
