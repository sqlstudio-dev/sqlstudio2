import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from assistant_codex import CodexError
from assistant_helper import MAX_BYTES, MAX_SESSIONS, Operation, ProtocolError, Service, Session, Target, serve
from assistant_tools import TOOLS, problem

BACKEND = Path(__file__).resolve().parents[1]
FIXTURE = BACKEND.parent / "tests/fixtures/assistant-session.json"


class AssistantContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self.frames = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.service = Service(test_provider=True)
        ids = [SimpleNamespace(hex=name) for name in ("s", "t", "c", "p", "t2", "c2")]
        self.enter_patch = patch("assistant_helper.uuid4", side_effect=ids)
        self.enter_patch.start()
        self.addCleanup(self.enter_patch.stop)

    def test_shared_contract(self) -> None:
        for frame in self.frames:
            self.assertEqual(self.service.handle(frame["request"]), frame["reply"])
        self.assertFalse(self.service.sessions)

    def test_calls_are_bound_to_window_target_and_turn(self) -> None:
        for frame in self.frames[:2]:
            self.service.handle(frame["request"])
        request = self.frames[2]["request"]
        with self.assertRaisesRegex(ProtocolError, "unknown_session"):
            Service(True).handle(request)
        args = request["args"]
        for patch_data, error in [
            ({"target": {**args["target"], "document": "other"}}, "unknown_session"),
            ({"turn": "other"}, "unknown_turn"), ({"call": "other"}, "unknown_call"),
        ]:
            with self.assertRaisesRegex(ProtocolError, error):
                self.service.handle({**request, "args": {**args, **patch_data}})
        self.service.handle(request)
        with self.assertRaisesRegex(ProtocolError, "unknown_call"):
            self.service.handle(request)
        with self.assertRaisesRegex(ProtocolError, "turn_busy"):
            self.service.handle(self.frames[1]["request"])
        events = self.service.handle(self.frames[-1]["request"])["events"]
        self.assertEqual([e["type"] for e in events], ["turn.completed", "session.closed"])

    def test_fixture_is_opt_in_and_bad_frames_are_bounded(self) -> None:
        with self.assertRaisesRegex(ProtocolError, "provider_unavailable"):
            Service().handle(self.frames[0]["request"])
        sink = io.BytesIO()
        serve(io.BytesIO(b'invalid\n' + b'x' * MAX_BYTES + b'\n'), sink, self.service)
        self.assertEqual(json.loads(sink.getvalue()), {"id": None, "error": "bad_request"})

    def test_revision_and_decision_are_validated_before_resolving(self) -> None:
        for frame in self.frames[:3]:
            self.service.handle(frame["request"])
        request = self.frames[3]["request"]
        for invalid, error in (({"revision": True}, "bad_revision"), ({"revision": -1}, "bad_revision"),
                               ({"decision": "apply_sql"}, "bad_decision"), ({"detail": 5}, "bad_detail"),
                               ({"detail": "x" * 4097}, "bad_detail"), ({"decision": "accept"}, "stale_revision")):
            with self.assertRaisesRegex(ProtocolError, error):
                self.service.handle({**request, "args": {**request["args"], **invalid}})
        reply = self.service.handle({**request, "args": {**request["args"], "decision": "accept", "revision": 0}})
        self.assertEqual(reply["events"][0]["outcome"], "accept")
        with self.assertRaisesRegex(ProtocolError, "unknown_turn"):
            self.service.handle(request)

    def test_results_are_bounded_objects_and_set_the_proposal_revision(self) -> None:
        for frame in self.frames[:2]:
            self.service.handle(frame["request"])
        request = self.frames[2]["request"]
        for result in ("text", ["list"], {"rows": "x" * 50000}):
            with self.assertRaisesRegex(ProtocolError, "bad_result"):
                self.service.handle({**request, "args": {**request["args"], "result": result}})
        events = self.service.handle({**request, "args": {**request["args"], "revision": 9}})["events"]
        self.assertEqual(events[1]["revision"], 9)

    def test_only_a_delivered_document_read_moves_the_proposal_revision(self) -> None:
        self.enter_patch.stop()
        service = Service(test_provider=True)
        for kind, tool in (("sql", "read_sql_context"), ("console", "read_console_context"), ("model", "read_model")):
            target = {"kind": kind, "workspace": "w", "document": "d"}
            session = service.handle({"id": "o", "op": "open", "args": {"provider": "fixture", "target": target}})
            args = {"session": session["events"][0]["session"], "target": target}
            for result, base in (({"error": "too_large", "message": "Too large."}, 3), ({}, 9)):
                with self.subTest(tool=tool, result=result):
                    call = service.handle({"id": "s", "op": "start", "args": {**args, "revision": 3, "prompt": "Help"}})["events"][1]
                    self.assertEqual(call["tool"], tool)
                    proposal = service.handle({"id": "r", "op": "toolResult", "args": {
                        **args, "turn": call["turn"], "call": call["call"], "revision": 9, "result": result}})["events"][1]
                    self.assertEqual(proposal["revision"], base)
                    service.handle({"id": "x", "op": "cancel", "args": {**args, "turn": call["turn"]}})
        self.enter_patch.start()

    def test_each_target_reads_its_context_and_proposes_its_own_change(self) -> None:
        self.enter_patch.stop()
        service = Service(test_provider=True)
        for kind, read, proposal in (("sql", "read_sql_context", "propose_sql_edit"),
                                     ("console", "read_console_context", "propose_console_input"),
                                     ("model", "read_model", "propose_model_changes")):
            target = {"kind": kind, "workspace": "w", "document": "d"}
            session = service.handle({"id": "o", "op": "open", "args": {"provider": "fixture", "target": target}})
            args = {"session": session["events"][0]["session"], "target": target}
            request = service.handle({"id": "s", "op": "start", "args": {**args, "revision": 0, "prompt": "Help"}})["events"][1]
            self.assertEqual((request["tool"], request["input"]), (read, {}))
            events = service.handle({"id": "r", "op": "toolResult", "args": {
                **args, "turn": request["turn"], "call": request["call"], "revision": 0, "result": {}}})["events"]
            self.assertEqual(events[1]["tool"], proposal)
            self.assertIsNone(problem(TOOLS[proposal].schema, events[1]["change"]))
        self.enter_patch.start()

    def test_process_uses_private_stdio_and_exits_on_eof(self) -> None:
        result = subprocess.run(
            [sys.executable, "-I", str(BACKEND / "assistant_helper.py")],
            input=json.dumps(self.frames[0]["request"]) + "\n", text=True, capture_output=True,
            env={**os.environ, "ENDLESS_ASSISTANT_TEST_PROVIDER": "1"}, check=True, timeout=5,
        )
        self.assertEqual(json.loads(result.stdout)["events"][0]["type"], "session.opened")


class StuckProvider:
    """A provider process that stopped reading: a call blocks until the process is closed, or for good if that fails too."""

    def __init__(self, unkillable: bool = False) -> None:
        self.entered, self.released, self.closed, self.killed = (threading.Event() for _ in range(4))
        self.unkillable = unkillable

    def _block(self) -> None:
        self.entered.set()
        self.released.wait()
        raise CodexError("provider_exited")

    def status(self) -> str:
        self._block()
        return "ready"

    models = status

    def next_event(self) -> None:
        return None

    def kill(self) -> None:
        self.killed.set()
        if not self.unkillable:
            self.released.set()

    def close(self) -> None:
        self.closed.set()
        if self.unkillable:
            threading.Event().wait()
        self.released.set()


class HealthyProvider(StuckProvider):
    def status(self) -> str:
        return "ready"

    def call(self, method: str, params: dict) -> dict:
        return {"turn": {"id": "turn1"}}


class RequestLoop(unittest.TestCase):
    """The real request loop over pipes, with an operation limit of 0.2 s."""

    def setUp(self) -> None:
        limit = patch("assistant_helper.OPERATION_SECONDS", 0.2)
        limit.start()
        self.addCleanup(limit.stop)
        exit_limit = patch("assistant_helper.EXIT_SECONDS", 0.2)
        exit_limit.start()
        self.addCleanup(exit_limit.stop)
        self.service = Service()
        self.target = {"kind": "sql", "workspace": "w", "document": "d"}
        incoming, requests = os.pipe()
        replies, outgoing = os.pipe()
        self.requests, self.replies = os.fdopen(requests, "wb"), os.fdopen(replies, "rb")
        self.addCleanup(self.replies.close)
        source, sink = os.fdopen(incoming, "rb"), os.fdopen(outgoing, "wb")

        def run() -> None:
            with source, sink:
                serve(source, sink, self.service)

        self.loop = threading.Thread(target=run, daemon=True)
        self.loop.start()
        self.addCleanup(self.finish)

    def finish(self) -> None:
        self.requests.close()
        self.loop.join(timeout=3)
        self.assertFalse(self.loop.is_alive(), "the helper must be able to exit")

    def exchange(self, ident: str, op: str, args: dict | None = None) -> dict:
        self.requests.write(json.dumps({"id": ident, "op": op, "args": args or {}}).encode() + b"\n")
        self.requests.flush()
        reply = json.loads(self.replies.readline())
        self.assertEqual(reply["id"], ident)
        return reply

    def session(self, name: str, process: StuckProvider) -> dict:
        self.service.sessions[name] = Session(Target.parse(self.target), name, process=process, thread="thread")
        return {"session": name, "target": self.target}

    def collect(self, ident: str) -> dict:
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            reply = self.exchange(ident, "collect")
            if not reply.get("pending"):
                return reply
            time.sleep(0.02)
        self.fail("The operation never ended.")


class StuckOperationTests(RequestLoop):
    def test_a_stuck_start_ends_its_own_session_and_no_other(self) -> None:
        self.check_stuck_start(StuckProvider())

    def test_a_provider_that_cannot_even_be_closed_blocks_nobody_else(self) -> None:
        self.check_stuck_start(StuckProvider(unkillable=True))

    def check_stuck_start(self, process: StuckProvider) -> None:
        stuck, other = self.session("stuck", process), self.session("other", HealthyProvider())
        self.exchange("a", "defer", {"op": "start", "args": {**stuck, "revision": 0, "prompt": "Hi"}})
        self.assertTrue(process.entered.wait(2))
        # Until the limit nobody else is served, and no reply is given for another request.
        self.assertEqual(self.exchange("b", "poll", other)["error"], "request_busy")
        self.assertEqual(self.collect("a"), {"id": "a", "error": "provider_timeout"})
        self.assertEqual(self.exchange("c", "poll", other), {"id": "c", "events": []})
        self.exchange("d", "defer", {"op": "start", "args": {**other, "revision": 0, "prompt": "Hi"}})
        self.assertEqual(self.collect("d")["events"][0]["type"], "turn.started")
        self.assertEqual(self.exchange("e", "poll", stuck)["error"], "unknown_session")
        self.assertTrue(process.closed.wait(2))

    def test_a_stuck_operation_nobody_collects_stops_blocking(self) -> None:
        self.check_uncollected(StuckProvider())

    def test_an_answer_nobody_collects_stops_blocking(self) -> None:
        self.check_uncollected(HealthyProvider())

    def check_uncollected(self, process: StuckProvider) -> None:
        # The page gave up, or was reloaded: any later request is served once the limit has passed.
        args, other = self.session("lost", process), self.session("other", HealthyProvider())
        self.exchange("a", "defer", {"op": "start", "args": {**args, "revision": 0, "prompt": "Hi"}})
        time.sleep(0.25)
        self.assertEqual(self.exchange("b", "poll", other), {"id": "b", "events": []})
        self.assertEqual(self.exchange("c", "collect")["error"], "unknown_operation")
        self.assertEqual(self.exchange("d", "poll", args)["error"], "unknown_session")
        self.assertTrue(process.closed.wait(2))

    def test_a_session_that_opens_after_the_limit_is_closed_and_takes_no_place(self) -> None:
        opening, opened = threading.Event(), HealthyProvider()

        def slow_process(launch: object) -> HealthyProvider:
            opening.wait()
            opened.open_thread = lambda kind: "thread"
            return opened

        for index in range(MAX_SESSIONS - 1):
            self.session(f"s{index}", HealthyProvider())
        args = {"op": "open", "args": {"provider": "codex", "target": self.target}}
        with patch("assistant_helper.CodexProcess", side_effect=slow_process):
            self.exchange("a", "defer", args)
            self.assertEqual(self.collect("a"), {"id": "a", "error": "provider_timeout"})
            opening.set()
            self.assertTrue(opened.closed.wait(2))
            self.assertFalse(self.service.sessions)
            self.exchange("b", "defer", args)
            self.assertEqual(self.collect("b")["events"][0]["type"], "session.opened")

    def test_a_stuck_account_check_leaves_every_session_open(self) -> None:
        account = self.service.account = StuckProvider()
        other = self.session("other", HealthyProvider())
        self.exchange("a", "defer", {"op": "models", "args": {"provider": "codex"}})
        self.assertEqual(self.collect("a"), {"id": "a", "error": "provider_timeout"})
        self.assertTrue(account.closed.wait(2))
        self.assertEqual(self.exchange("b", "poll", other), {"id": "b", "events": []})


    def test_a_stuck_operation_keeps_only_what_it_uses(self) -> None:
        for op, provider, own in (("providers", None, {"account"}), ("models", "codex", {"account"}), ("models", "claude", set()),
                                  ("signIn", "codex", {"account"}), ("signIn", "claude", {"claude_login"}), ("open", "codex", set()),
                                  ("open", "claude", set())):
            with self.subTest(op=op, provider=provider), patch.object(Service, "handle", lambda service, request: threading.Event().wait()):
                service = Service()
                kept = {name: StuckProvider() for name in ("account", "claude_login")}
                service.account, service.claude_login = kept["account"], Login()
                kept["claude_login"] = service.claude_login
                heir, thread = Operation(service, {"id": "a", "op": op, "args": {"provider": provider} if provider else {}}).detach()
                thread.join(2)
                for name, resource in kept.items():
                    self.assertIs(getattr(heir, name), None if name in own else resource)
                    self.assertEqual(resource.killed.is_set(), name in own)

    def test_shutdown_is_bounded_and_ends_every_provider_when_closing_one_blocks(self) -> None:
        blocking, other = StuckProvider(unkillable=True), StuckProvider()
        self.session("blocking", blocking)
        self.session("other", other)
        account = self.service.account = StuckProvider()
        started = time.monotonic()
        self.finish()
        self.assertLess(time.monotonic() - started, 1)
        self.assertTrue(blocking.closed.is_set() and other.killed.is_set() and account.killed.is_set())

    def test_an_opening_that_completes_after_shutdown_is_not_published(self) -> None:
        opening, opened = threading.Event(), HealthyProvider()

        def slow_process(launch: object) -> HealthyProvider:
            opening.wait()
            opened.open_thread = lambda kind: "thread"
            return opened

        with patch("assistant_helper.CodexProcess", side_effect=slow_process):
            self.exchange("a", "defer", {"op": "open", "args": {"provider": "codex", "target": self.target}})
            self.finish()
            opening.set()
            self.assertTrue(opened.closed.wait(2))
        self.assertFalse(self.service.sessions)


class Login(StuckProvider):
    """A sign-in process, which has no `close`."""

    def wait(self, timeout: float) -> int:
        return 0


@unittest.skipUnless(os.name == "posix", "starts scripted provider executables")
class ProviderProcessTests(RequestLoop):
    """Real child processes of both providers that stop answering at one point, each with a child of its own."""

    def setUp(self) -> None:
        super().setUp()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.started = root / "pids"
        self.started.mkdir()
        program = root / "provider"
        script = BACKEND / "tests/fixtures/stuck_provider.py"
        program.write_text(f'#!/bin/sh\nexec "{sys.executable}" -I "{script}" "$@"\n', encoding="utf-8")
        program.chmod(0o700)
        self.overdue = threading.Event()
        environment = {"ENDLESS_CODEX_EXECUTABLE": str(program), "ENDLESS_CLAUDE_EXECUTABLE": str(program),
                       "TMPDIR": str(self.started)}
        for mock in (patch.dict(os.environ, environment), patch("tempfile.tempdir", str(self.started)),
                     patch("assistant_helper.EXIT_SECONDS", 3),
                     patch("assistant_codex.profile_dir", return_value=root / "codex"),
                     patch("assistant_claude.profile_dir", return_value=root / "codex"),
                     # The limit passes when the test says so, once the processes are there.
                     patch.object(Operation, "overdue", lambda operation: self.overdue.is_set())):
            mock.start()
            self.addCleanup(mock.stop)

    def pids(self) -> list[int]:
        return [int(path.name) for path in self.started.iterdir() if path.name.isdigit()]

    def alive(self, pid: int) -> bool:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        return True

    def stick(self, point: str, op: str, args: dict) -> list[int]:
        """Start an operation whose provider stops at `point`; returns the processes that then wait."""
        before = set(self.pids())
        (self.started / "stop-at").write_text(point, encoding="utf-8")
        self.exchange("a", "defer", {"op": op, "args": args})
        deadline = time.monotonic() + 5
        while not (self.started / "stopped").exists():
            self.assertLess(time.monotonic(), deadline, "the provider never got there")
            time.sleep(0.01)
        (self.started / "stopped").replace(self.started / "was-stopped")
        stuck = [pid for pid in self.pids() if pid not in before and self.alive(pid)]
        self.assertGreaterEqual(len(stuck), 2)
        return stuck

    def assert_gone(self, pids: list[int]) -> None:
        deadline = time.monotonic() + 3
        while left := [pid for pid in pids if self.alive(pid)]:
            self.assertLess(time.monotonic(), deadline, f"still running: {left}")
            time.sleep(0.01)

    POINTS = (("codex", "version", "open"), ("codex", "initialize", "open"), ("codex", "thread/start", "open"),
              ("codex", "initialize", "models"), ("codex", "account/login/start", "signIn"),
              ("claude", "version", "open"), ("claude", "version", "signIn"), ("claude", "models", "models"))

    def arguments(self, provider: str, op: str) -> dict:
        return {"provider": provider, **({"target": self.target} if op == "open" else {}),
                **({"revision": 0} if op == "open" and provider == "claude" else {})}

    def test_detaching_ends_the_processes_of_the_operation_wherever_it_is_stuck(self) -> None:
        other = self.session("other", HealthyProvider())
        for provider, point, op in self.POINTS:
            with self.subTest(provider=provider, point=point, op=op):
                self.overdue.clear()
                stuck = self.stick(point, op, self.arguments(provider, op))
                self.overdue.set()
                self.assertEqual(self.collect("a"), {"id": "a", "error": "provider_timeout"})
                self.assert_gone(stuck)
                self.assertEqual(self.exchange("b", "poll", other), {"id": "b", "events": []})

    def test_shutdown_ends_the_processes_of_the_operation_wherever_it_is_stuck(self) -> None:
        for index, (provider, point, op) in enumerate(self.POINTS):
            with self.subTest(provider=provider, point=point, op=op):
                if index:
                    self.doCleanups()
                    self.setUp()
                stuck = self.stick(point, op, self.arguments(provider, op))
                started = time.monotonic()
                self.finish()
                self.assertLess(time.monotonic() - started, 2)
                self.assert_gone(stuck)
                self.assertFalse([path for path in self.started.iterdir() if path.name.startswith("endless-")])

    def test_a_killed_process_that_is_still_exiting_is_collected(self) -> None:
        """macOS then refuses to signal its group, which must not end the tidying up."""
        (self.started / "stop-at").write_text("nowhere", encoding="utf-8")
        for provider in ("codex", "claude"):
            self.exchange("o", "defer", {"op": "open", "args": self.arguments(provider, "open")})
            self.assertEqual(self.collect("o")["events"][0]["type"], "session.opened")
        children = [(session.process or session.claude).child for session in self.service.sessions.values()]
        with patch("os.killpg", side_effect=PermissionError), patch.object(subprocess.Popen, "poll", return_value=None):
            self.service.close()
        self.assertEqual([child.returncode for child in children], [-9, -9])
        self.assertTrue(all(pipe.closed for child in children for pipe in (child.stdin, child.stdout)))

    def test_open_conversations_and_a_sign_in_go_on_when_another_opening_is_stuck(self) -> None:
        (self.started / "stop-at").write_text("nowhere", encoding="utf-8")
        opened = {}
        for provider in ("codex", "claude"):
            self.exchange("o", "defer", {"op": "open", "args": self.arguments(provider, "open")})
            opened[provider] = self.collect("o")["events"][0]["session"]
        self.exchange("s", "defer", {"op": "signIn", "args": {"provider": "claude"}})
        self.assertEqual(self.collect("s")["events"], [])
        children = [(session.process or session.claude).child for session in self.service.sessions.values()]
        children.append(self.service.claude_login)
        healthy = [child.pid for child in children]
        while not set(healthy) <= set(self.pids()):
            time.sleep(0.01)
        self.assertEqual(len(healthy), 3)
        stuck = self.stick("initialize", "open", self.arguments("codex", "open"))
        self.overdue.set()
        self.assertEqual(self.collect("a")["error"], "provider_timeout")
        self.assert_gone(stuck)
        self.assertTrue(all(self.alive(pid) for pid in healthy))
        for session in opened.values():
            self.assertEqual(self.exchange("p", "poll", {"session": session, "target": self.target}), {"id": "p", "events": []})
        self.finish()
        self.assert_gone(healthy)
        # Collected by their owner as well, with their pipes closed.
        self.assertNotIn(None, [child.returncode for child in children])
        self.assertTrue(all(pipe.closed for child in children[:2] for pipe in (child.stdin, child.stdout)))


class DeliveredReadTests(unittest.TestCase):
    def test_a_read_that_could_not_be_sent_to_codex_does_not_move_the_revision(self) -> None:
        class Gone(HealthyProvider):
            def send(self, message: dict) -> None:
                raise CodexError("provider_exited")

        service = Service()
        target = {"kind": "sql", "workspace": "w", "document": "d"}
        session = service.sessions["s"] = Session(Target.parse(target), "s", turn="t", call="c", document_read=True, base=2, process=Gone(), rpc_id=1)
        with self.assertRaisesRegex(CodexError, "provider_exited"):
            service.handle({"id": "r", "op": "toolResult", "args": {"session": "s", "target": target, "turn": "t", "call": "c", "revision": 7, "result": {}}})
        self.assertEqual(session.base, 2)
