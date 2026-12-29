import io
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from assistant_codex import CodexError
from assistant_helper import MAX_BYTES, MAX_SESSIONS, ProtocolError, Service, Session, Target, serve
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
        self.entered, self.released, self.closed = threading.Event(), threading.Event(), threading.Event()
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


class StuckOperationTests(unittest.TestCase):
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

        def slow_process() -> HealthyProvider:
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
            self.exchange("b", "defer", args)
            self.assertEqual(self.collect("b")["events"][0]["type"], "session.opened")

    def test_a_stuck_account_check_leaves_every_session_open(self) -> None:
        account = self.service.account = StuckProvider()
        other = self.session("other", HealthyProvider())
        self.exchange("a", "defer", {"op": "models", "args": {"provider": "codex"}})
        self.assertEqual(self.collect("a"), {"id": "a", "error": "provider_timeout"})
        self.assertTrue(account.closed.wait(2))
        self.assertEqual(self.exchange("b", "poll", other), {"id": "b", "events": []})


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
