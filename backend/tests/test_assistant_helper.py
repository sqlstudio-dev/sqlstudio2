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
        for invalid in ({"revision": True}, {"revision": -1}, {"decision": "apply_sql"}):
            with self.assertRaises(ProtocolError):
                self.service.handle({**request, "args": {**request["args"], **invalid}})
        reply = self.service.handle({**request, "args": {**request["args"], "revision": 0}})
        self.assertEqual(reply["events"][0]["outcome"], "accept")
        with self.assertRaisesRegex(ProtocolError, "unknown_turn"):
            self.service.handle(request)

    def test_process_uses_private_stdio_and_exits_on_eof(self) -> None:
        result = subprocess.run(
            [sys.executable, "-I", str(BACKEND / "assistant_helper.py")],
            input=json.dumps(self.frames[0]["request"]) + "\n", text=True, capture_output=True,
            env={**os.environ, "ENDLESS_ASSISTANT_TEST_PROVIDER": "1"}, check=True, timeout=5,
        )
        self.assertEqual(json.loads(result.stdout)["events"][0]["type"], "session.opened")
