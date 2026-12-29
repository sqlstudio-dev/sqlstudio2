import io
import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from assistant_helper import MAX_BYTES, ProtocolError, Service, serve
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
