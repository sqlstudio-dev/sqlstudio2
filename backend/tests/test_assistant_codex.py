import errno
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from assistant_codex import CodexError, CodexProcess, Message, environment
from assistant_helper import Service


class CodexAdapterTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.profile = Path(folder.name)
        self.scenario = "ready"
        script = Path(__file__).parent / "fixtures/codex_app_server.py"
        popen = subprocess.Popen

        self.launched: list[str] = []

        def fake_server(args: list[str], **kwargs: object) -> subprocess.Popen:
            self.launched = args
            return popen([sys.executable, "-I", str(script.resolve()), self.scenario, *args[1:]], **kwargs)

        version = subprocess.CompletedProcess([], 0, stdout=b"codex-cli 0.173.0")
        for mock in (patch("assistant_codex.executable", return_value=sys.executable),
                     patch("assistant_codex.profile_dir", return_value=self.profile),
                     patch("assistant_codex.subprocess.run", return_value=version),
                     patch("assistant_codex.subprocess.Popen", side_effect=fake_server)):
            mock.start()
            self.addCleanup(mock.stop)
        self.service = Service()
        self.addCleanup(self.service.close)
        self.target = {"kind": "sql", "workspace": "ws", "document": "query"}

    def send(self, op: str, **args: object) -> Message:
        return self.service.handle({"id": "r", "op": op, "args": args})

    def next_event(self, args: Message) -> Message:
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            events = self.send("poll", **args)["events"]
            if events:
                return events[0]
            time.sleep(0.01)
        self.fail("Timed out waiting for editor event")

    def test_selected_sql_proposal_stream_interrupt_and_close(self) -> None:
        session = self.send("open", target=self.target, provider="codex")["events"][0]["session"]
        args = {"session": session, "target": self.target}
        process = self.service.sessions[session].process
        started = self.send("start", **args, prompt="Review", revision=7)["events"][0]
        read = self.next_event(args)
        self.assertEqual((read["tool"], read["input"]), ("read_sql_context", {}))
        self.send("toolResult", **args, turn=started["turn"], call=read["call"], revision=7, result={"sql": "select 1"})
        edit = self.next_event(args)
        self.assertEqual((edit["tool"], edit["change"]["replacement"]), ("propose_sql_edit", "SELECT 1;"))
        self.assertEqual(self.send("resolve", **args, turn=started["turn"], proposal=edit["proposal"],
                                   decision="accept", revision=7, detail="")["events"][0]["outcome"], "accept")
        self.assertEqual(self.next_event(args)["text"], "Reviewed.")
        self.assertEqual(self.next_event(args)["status"], "completed")
        second = self.send("start", **args, prompt="Stop me", revision=8, model="gpt-test", effort="high")["events"][0]
        self.assertEqual(self.send("cancel", **args, turn=second["turn"])["events"][0]["status"], "cancelled")
        self.send("close", **args)
        self.assertIsNotNone(process.child.poll())
        self.assertFalse(Path(process.directory.name).exists())

    def test_query_result_cannot_advance_the_shared_revision(self) -> None:
        self.scenario = "database"
        session = self.send("open", target=self.target, provider="codex")["events"][0]["session"]
        args = {"session": session, "target": self.target}
        turn = self.send("start", **args, prompt="Review", revision=3)["events"][0]["turn"]
        for name, revision in (("read_sql_context", 4), ("run_query", 5)):
            request = self.next_event(args)
            self.assertEqual(request["tool"], name)
            self.send("toolResult", **args, turn=turn, call=request["call"], revision=revision, result={})
        proposal = self.next_event(args)
        self.assertEqual((proposal["tool"], proposal["revision"]), ("propose_sql_edit", 4))

    def test_lists_the_account_models_across_pages_and_validates_a_choice(self) -> None:
        models = self.send("models", provider="codex")["models"]
        self.assertEqual(models, [
            {"id": "gpt-test", "name": "GPT Test", "description": "Fast", "efforts": ["medium", "high"], "defaultEffort": "medium",
             "isDefault": True},
            {"id": "gpt-old", "name": "GPT Old"}])
        session = self.send("open", target=self.target, provider="codex")["events"][0]["session"]
        args = {"session": session, "target": self.target}
        for bad in ({"model": "no spaces"}, {"effort": "HIGH"}, {"model": 5}):
            with self.assertRaises(ValueError):
                self.send("start", **args, prompt="Hi", revision=1, **bad)
        with self.assertRaises(ValueError):
            self.send("start", **args, prompt="Hi", revision=1, temperature=1)

    def test_provider_login_rechecks_account(self) -> None:
        self.scenario = "login"
        self.assertEqual(self.send("providers")["providers"][0]["state"], "signed_out")
        with patch("assistant_codex.webbrowser.open", return_value=True) as browser:
            self.send("signIn", provider="codex")
        browser.assert_called_once_with("https://auth.openai.com/authorize")
        self.assertEqual(self.send("providers")["providers"][0]["state"], "ready")

    def test_rejects_metered_account_exhausted_quota_and_external_server(self) -> None:
        for scenario, reason in (("api", "unsupported_account"), ("quota", "quota_reached"),
                                 ("external", "unsafe_configuration")):
            with self.subTest(scenario=scenario), self.assertRaisesRegex(CodexError, reason):
                self.scenario = scenario
                self.send("open", provider="codex", target=self.target)
        self.assertFalse(self.service.sessions)
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test", "CODEX_API_KEY": "test"}):
            self.assertFalse({"OPENAI_API_KEY", "CODEX_API_KEY"} & environment(self.profile).keys())

    def test_chatgpt_sign_in_keeps_codexs_own_endpoint_and_a_refusal_says_so(self) -> None:
        # Pointing Codex at the OpenAI API URL sends a ChatGPT sign-in to the metered API, which refuses it (401).
        self.scenario = "refused"
        session = self.send("open", provider="codex", target=self.target)["events"][0]["session"]
        self.assertFalse([item for item in self.launched if item.startswith("openai_base_url")])
        args = {"session": session, "target": self.target}
        self.send("start", **args, prompt="Review", revision=0)
        done = self.next_event(args)
        self.assertEqual((done["type"], done["status"], done["reason"]), ("turn.completed", "failed", "signed_out"))

    def test_exit_mid_turn_is_reported(self) -> None:
        self.scenario = "exit"
        session = self.send("open", provider="codex", target=self.target)["events"][0]["session"]
        args = {"session": session, "target": self.target}
        with self.assertRaisesRegex(CodexError, "provider_exited"):
            self.send("start", **args, prompt="Review", revision=0)
            self.next_event(args)

    @unittest.skipUnless(hasattr(os, "killpg"), "requires POSIX process groups")
    def test_close_only_tolerates_group_permission_error_after_child_exit(self) -> None:
        for exited in (True, False):
            with self.subTest(exited=exited):
                process = CodexProcess()
                self.addCleanup(process.close)
                if exited:
                    process.child.terminate()
                    process.child.wait(timeout=2)
                error = PermissionError(errno.EPERM, "Operation not permitted")
                with patch("assistant_codex.os.killpg", side_effect=error):
                    if exited:
                        process.close()
                    else:
                        with self.assertRaises(PermissionError):
                            process.close()
                self.assertFalse(Path(process.directory.name).exists())


@unittest.skipUnless(os.getenv("ENDLESS_CODEX_LIVE_TEST") == "1", "requires a signed-in Endless Editor Codex test profile")
class SubscriptionAcceptance(unittest.TestCase):
    def test_live_selection_proposal_and_interrupt(self) -> None:
        service = Service()
        self.addCleanup(service.close)
        target = {"kind": "sql", "workspace": "test", "document": "query"}

        def send(op: str, **args: object) -> list[Message]:
            return service.handle({"id": "live", "op": op, "args": args})["events"]

        session = send("open", provider="codex", target=target)[0]["session"]
        args = {"session": session, "target": target}
        turn = send("start", **args, revision=0, prompt="Call read_sql_context, then call propose_sql_edit "
                    "with the selected SQL uppercased. After review, finish the turn.")[0]["turn"]
        read = proposed = completed = False
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline and not completed:
            for event in send("poll", **args):
                if event["type"] == "tool.request":
                    send("toolResult", **args, turn=turn, call=event["call"], revision=0,
                         result={"shared": {"scope": "selection", "sql": "select 1;"}})
                    read = True
                elif event["type"] == "proposal":
                    self.assertTrue(read)
                    self.assertIn("SELECT", event["change"]["replacement"])
                    send("resolve", **args, turn=turn, proposal=event["proposal"], revision=0, decision="accept", detail="")
                    proposed = True
                elif event["type"] == "turn.completed":
                    self.assertEqual(event["status"], "completed")
                    completed = True
            time.sleep(0.05)
        self.assertTrue(read and proposed and completed)
        second = send("start", **args, revision=1, prompt="Read the selection and explain the result.")[0]["turn"]
        self.assertEqual(send("cancel", **args, turn=second)[0]["status"], "cancelled")
