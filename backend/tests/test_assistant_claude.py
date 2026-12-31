import errno
import http.client
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any
from unittest.mock import Mock, patch

from pathlib import Path

from app.database.mcp_secrets import PASSWORD_ENV_PREFIX
from assistant_claude import ClaudeChat, ClaudeError, availability, environment, runtime, sign_in, signed_in, workspace
from assistant_claude_mcp import EditorTools, ToolCall
from assistant_helper import MAX_BYTES, MAX_EVENTS, ProtocolError, Service, Session, Target

FIXTURE = Path(__file__).parent / "fixtures/claude_stream.py"
CHANGE = {"summary": "Describe products", "operations": [{"op": "rename_table", "table": "t1", "name": "products"}]}


def rpc(server: EditorTools, method: str, params: dict[str, Any], token: str | None = None, ident: object = 8) -> tuple[int, dict]:
    """One MCP request, or a notification when `ident` is None."""
    config = server.config["mcpServers"]["endless_editor"]
    conn = http.client.HTTPConnection(server.address, timeout=4)
    try:
        body = json.dumps({"jsonrpc": "2.0", "method": method, "params": params, **({} if ident is None else {"id": ident})})
        conn.request("POST", "/mcp", body, {"Authorization": token or config["headers"]["Authorization"],
                                           "Content-Type": "application/json"})
        response = conn.getresponse()
        return response.status, json.loads(response.read()) if response.status == 200 else {}
    finally:
        conn.close()


def delta(text: str) -> dict[str, Any]:
    return {"type": "stream_event", "event": {"type": "content_block_delta",
                                             "delta": {"type": "text_delta", "text": text}}}


def pending_call(server: EditorTools) -> ToolCall:
    """Wait until a call has reached the endpoint."""
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if call := server.current():
            return call
        time.sleep(0.005)
    raise AssertionError("No call arrived")


class CancelledCallTests(unittest.TestCase):
    def setUp(self) -> None:
        self.server = EditorTools("model")
        self.addCleanup(self.server.close)
        self.pool = ThreadPoolExecutor(max_workers=2)
        self.addCleanup(self.pool.shutdown)

    def propose(self, ident: object = 8, tool_use: str | None = None) -> Future[tuple[int, dict]]:
        params = {"name": "propose_model_changes", "arguments": CHANGE,
                  **({"_meta": {"claudecode/toolUseId": tool_use}} if tool_use else {})}
        return self.pool.submit(rpc, self.server, "tools/call", params, None, ident)

    def cancel(self, params: dict[str, Any]) -> None:
        self.assertEqual(rpc(self.server, "notifications/cancelled", params, ident=None)[0], 202)

    def test_cancel_releases_only_the_call_with_the_same_id(self) -> None:
        for ident, others in ((8, ("8", 9, 8.5, None)), ("a", ("b", "A", 0)), ("8", (8,)), (1, (True, "1"))):
            with self.subTest(ident=ident):
                waiting = self.propose(ident)
                call = pending_call(self.server)
                for other in others:
                    self.cancel({"requestId": other})
                self.cancel({})
                self.assertIs(self.server.current(), call)
                self.assertFalse(waiting.done())
                self.cancel({"requestId": ident, "reason": "AbortError"})
                self.assertTrue(waiting.result(timeout=1)[1]["result"]["isError"])
                self.assertIsNone(self.server.current())
                rpc(self.server, "initialize", {})

    def test_cancel_that_overtakes_its_call_refuses_it_until_a_new_client_session(self) -> None:
        self.cancel({"requestId": 8})
        self.assertIn("error", self.propose(8).result(timeout=1)[1])
        self.assertIsNone(self.server.current())
        rpc(self.server, "initialize", {})
        waiting = self.propose(8)
        self.server.answer(pending_call(self.server).id, "ok", True)
        self.assertFalse(waiting.result(timeout=1)[1]["result"]["isError"])

    def test_a_call_of_a_stopped_answer_never_reaches_the_next_turn(self) -> None:
        target = {"kind": "model", "workspace": "w", "document": "d"}
        args = {"session": "s", "target": target}
        for arrives in ("while stopping", "with the end", "between turns", "in the next turn"):
            with self.subTest(arrives=arrives):
                chat = Mock(tools=self.server, allowed={"mcp__endless_editor__propose_model_changes"})
                session = Session(Target.parse(target), "s", claude=chat)
                service = Service()
                service.sessions["s"] = session
                calls: list[Future[tuple[int, dict]]] = []

                def late() -> None:
                    calls.append(self.propose(8, arrives))
                    if arrives != "in the next turn":
                        pending_call(self.server)

                turn = service.session_command("start", {**args, "prompt": "one", "revision": 0})[0]["turn"]
                use = {"type": "assistant", "message": {"content": [
                    {"type": "tool_use", "id": arrives, "name": "mcp__endless_editor__propose_model_changes"}]}}
                script = [{"type": "system", "subtype": "status", "event": "text", "message": "text"}, use, None, {"type": "result"}]

                def following() -> dict | None:
                    message = script.pop(0) if script else None
                    if arrives == "while stopping" and message is None and not calls:
                        late()
                    if arrives == "with the end" and message == {"type": "result"}:
                        late()
                    return message

                chat.next.side_effect = following
                stopped = service.session_command("cancel", {**args, "turn": turn})
                self.assertEqual([event["type"] for event in stopped], ["turn.completed"])
                if arrives == "between turns":
                    # Only a call without the model's id can still wait here.
                    calls.append(self.propose(8))
                    pending_call(self.server)
                service.session_command("start", {**args, "prompt": "two", "revision": 0})
                self.assertIsNone(self.server.current())
                if arrives == "in the next turn":
                    late()
                reply = calls[0].result(timeout=1)[1]
                self.assertTrue("error" in reply or reply["result"]["isError"])
                self.assertEqual(service.session_command("poll", args), [])
                # The new turn's own proposal is shown and answered as usual.
                own = self.propose(9, "own " + arrives)
                pending_call(self.server)
                proposal = service.session_command("poll", args)[0]
                self.assertEqual(proposal["type"], "proposal")
                service.session_command("resolve", {**args, "turn": proposal["turn"], "proposal": proposal["proposal"],
                                                    "decision": "accept", "revision": 0, "detail": ""})
                self.assertFalse(own.result(timeout=1)[1]["result"]["isError"])

    def test_a_cancelled_proposal_expires_and_the_turn_goes_on(self) -> None:
        chat = Mock(tools=self.server)
        chat.next.return_value = None
        session = Session(Target("model", "w", "d"), "s", turn="t", claude=chat)
        waiting = self.propose(8)
        pending_call(self.server)
        self.assertEqual([event["type"] for event in session.poll()], ["proposal"])
        self.cancel({"requestId": 8})
        waiting.result(timeout=1)
        self.propose(9)
        pending_call(self.server)
        self.assertEqual([event["type"] for event in session.poll()], ["proposal.expired", "proposal"])
        self.server.release("done")

    def test_the_endpoint_waits_until_the_deadline_of_the_latest_claim(self) -> None:
        with patch("assistant_claude_mcp.PROPOSAL_SECONDS", 0.2), patch("assistant_claude_mcp.REPORT_SECONDS", 0.6):
            waiting = self.propose()
            call = pending_call(self.server)
            self.assertIsNotNone(self.server.claim(call.id))
            time.sleep(0.5)  # In the reporting time: a retried claim promises, and gets, the full time again.
            deadline = self.server.claim(call.id)
            assert deadline is not None
            self.assertGreater(deadline, (time.time() + 0.5) * 1000)
            time.sleep(0.45)
            self.assertFalse(waiting.done())
            self.assertTrue(self.server.answer(call.id, "applied", True))
            self.assertFalse(waiting.result(timeout=1)[1]["result"]["isError"])

    def test_repeated_claims_never_outlast_claudes_own_deadline(self) -> None:
        with (patch("assistant_claude_mcp.PROPOSAL_SECONDS", 0.1), patch("assistant_claude_mcp.REPORT_SECONDS", 0.4),
              patch("assistant_claude_mcp.LAST_REPORT_SECONDS", 0.6)):
            waiting = self.propose()
            call = pending_call(self.server)
            started = time.monotonic()
            while (deadline := self.server.claim(call.id)) is not None and time.monotonic() - started < 3:
                self.assertLess(deadline, (time.time() + 0.41) * 1000)
                time.sleep(0.02)
            self.assertLess(time.monotonic() - started, 1.5)
            self.assertTrue(waiting.result(timeout=1)[1]["result"]["isError"])


class ClaudeFrameTests(unittest.TestCase):
    def setUp(self) -> None:
        self.chat = Mock()
        self.chat.tools.current.return_value = None
        self.session = Session(Target("sql", "w", "d"), "s" * 32, turn="t" * 32, claude=self.chat)
        self.sequence = 0

    def check_frame(self, events: list[dict[str, Any]]) -> None:
        frame = json.dumps({"id": "i" * 128, "events": events}, separators=(",", ":")).encode() + b"\n"
        self.assertLessEqual(len(frame), MAX_BYTES)
        self.assertLessEqual(len(events), MAX_EVENTS)
        for event in events:
            self.sequence += 1
            self.assertEqual(event["seq"], self.sequence)
            if event["type"] == "text.delta":
                self.assertLessEqual(len(event["text"].encode("utf-16-le")) // 2, 4096)

    def test_expiry_precedes_next_proposal_and_completion(self) -> None:
        self.chat.next.return_value = None
        self.chat.tools.current.return_value = ToolCall("propose_sql_edit", {"summary": "First", "replacement": "a"})
        first = self.session.poll()
        self.check_frame(first)
        self.chat.tools.current.return_value = ToolCall("propose_sql_edit", {"summary": "Next", "replacement": "b"})
        events = self.session.poll()
        self.check_frame(events)
        self.assertEqual([event["type"] for event in events], ["proposal.expired", "proposal"])
        self.assertEqual(events[0]["proposal"], first[0]["proposal"])
        self.chat.tools.current.return_value = None
        self.chat.next.side_effect = [delta("continued"), {"type": "result", "subtype": "success"}]
        final = self.session.poll()
        self.check_frame(final)
        self.assertEqual([event["type"] for event in final], ["text.delta", "proposal.expired", "turn.completed"])
        self.assertEqual(final[1]["proposal"], events[1]["proposal"])

    def test_codex_completion_with_pending_proposal(self) -> None:
        process = Mock()
        process.next_event.return_value = {"method": "turn/completed", "params": {
            "threadId": "thread", "turn": {"id": "t", "status": "completed"}}}
        session = Session(Target("sql", "w", "d"), "s", turn="t", process=process, thread="thread",
                          proposal="p", rpc_id="rpc")
        self.assertEqual([event["type"] for event in session.poll()], ["proposal.expired", "turn.completed"])
        process.send.assert_not_called()

    def test_bursts_coalesce_and_end_in_order(self) -> None:
        for count in (16, 17, 200, 4000):
            with self.subTest(count=count):
                self.session.turn = "t"
                self.chat.next.side_effect = [delta("a")] * count + [{"type": "result", "subtype": "success"}]
                events = self.session.poll()
                self.check_frame(events)
                self.assertEqual([e["type"] for e in events], ["text.delta", "turn.completed"])
                self.assertEqual(events[0]["text"], "a" * count)

    def test_escaped_text_and_tool_wait_for_room(self) -> None:
        text = ('"\\\n\x01漢🙂' * 10000) + "🙂" * 4096
        messages = iter([delta(text)])
        self.chat.next.side_effect = lambda: next(messages, None)
        self.chat.tools.current.return_value = ToolCall("run_query", {"sql": "漢" * 8000})
        parts = []
        for _ in range(50):
            events = self.session.poll()
            self.check_frame(events)
            parts.extend(e["text"] for e in events if e["type"] == "text.delta")
            if events[-1]["type"] == "tool.request":
                break
        else:
            self.fail("Missing tool request")
        self.assertEqual("".join(parts), text)
        self.assertEqual(self.session.poll(), [])
        self.chat.tools.current.return_value = None
        self.check_frame(self.session.poll())
        self.chat.next.side_effect = [{"type": "result", "subtype": "success"}]
        done = self.session.poll()
        self.check_frame(done)
        self.assertEqual(done[0]["status"], "completed")

    def test_full_event_batch_defers_completion(self) -> None:
        self.assertEqual(MAX_EVENTS, 16)  # Paired with the parseReply boundary test.
        self.chat.next.side_effect = [delta(str(i) * 1500 + "x" * 1000) for i in range(16)] + [
            {"type": "result", "subtype": "success"}]
        events = self.session.poll()
        self.check_frame(events)
        self.assertEqual(len(events), 16)
        done = self.session.poll()
        self.check_frame(done)
        self.assertEqual(done[0]["status"], "completed")

    def test_cancel_discards_unsent_text_without_skipping_sequence_numbers(self) -> None:
        self.chat.next.side_effect = [delta("漢" * 40000), delta("later"), {"type": "result"}]
        self.check_frame(self.session.poll())
        cancelled = self.session.interrupt()
        self.check_frame(cancelled)
        self.assertEqual([e["status"] for e in cancelled], ["cancelled"])
        self.session.turn = "next"
        self.chat.next.side_effect = [delta("new"), None]
        events = self.session.poll()
        self.check_frame(events)
        self.assertEqual([e["text"] for e in events], ["new"])


class ClaudeIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.service = Service()
        self.addCleanup(self.service.close)
        self.target = {"kind": "model", "workspace": "modelTab", "document": "shop"}
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.log = Path(directory.name) / "claude.log"
        patcher = patch.dict(os.environ, {"CLAUDE_FIXTURE_LOG": str(self.log)})
        patcher.start()
        self.addCleanup(patcher.stop)

    def send(self, op: str, **args: object) -> list[dict]:
        return self.service.handle({"id": "test", "op": op, "args": args})["events"]

    def logged(self) -> list:
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()] if self.log.exists() else []

    def open(self, **choice: str) -> tuple[dict, EditorTools]:
        with patch("assistant_claude.command", return_value=[sys.executable, "-I", str(FIXTURE)]):
            opened = self.send("open", target=self.target, provider="claude", revision=3, **choice)[0]
        return {"session": opened["session"], "target": self.target}, self.service.sessions[opened["session"]].claude.tools

    def until(self, args: dict, kind: str, seen: list[dict] | None = None) -> dict:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            for event in self.send("poll", **args):
                if seen is not None:
                    seen.append(event)
                if event["type"] == kind:
                    return event
            time.sleep(0.01)
        self.fail(f"Missing event {kind}")

    def test_chat_controls_mcp_deadlines_independently_of_environment(self) -> None:
        with (
            patch.dict(os.environ, {"MCP_TOOL_TIMEOUT": "1000", "CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS": "1"}),
            patch("assistant_claude.subprocess.Popen", wraps=subprocess.Popen) as launch,
        ):
            _, server = self.open()
        env = launch.call_args.kwargs["env"]
        self.assertEqual(env["CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS"], "0")
        self.assertNotIn("MCP_TOOL_TIMEOUT", env)
        config = server.config["mcpServers"]["endless_editor"]
        self.assertGreater(config["timeout"], (1800 + 60) * 1000)
        self.assertLessEqual(config["timeout"], 32 * 60 * 1000)
        with patch("assistant_claude_mcp.time.time", return_value=100):
            for name in ("run_query", "inspect_schema", "read_sql_context", "read_console_context", "read_model"):
                self.assertEqual(ToolCall(name, {}).expires_at, 220_000)
            for name in ("propose_sql_edit", "propose_console_input", "propose_model_changes", "propose_new_query"):
                self.assertEqual(ToolCall(name, {}).expires_at, 1_900_000)

    def test_stop_and_service_close_release_independent_proposal_waits(self) -> None:
        first, server = self.open()
        second, other = self.open()
        turn = self.send("start", **first, prompt="hold", revision=3)[0]["turn"]
        self.send("start", **second, prompt="hold", revision=3)
        params = {"name": "propose_model_changes", "arguments": CHANGE}
        with ThreadPoolExecutor(max_workers=2) as pool:
            waiting = pool.submit(rpc, server, "tools/call", params)
            self.until(first, "proposal")
            self.assertEqual(rpc(server, "ping", {})[0], 200)
            concurrent = pool.submit(rpc, other, "tools/call", params)
            self.until(second, "proposal")
            started = time.monotonic()
            self.assertEqual(self.send("cancel", **first, turn=turn)[0]["status"], "cancelled")
            self.assertTrue(waiting.result(timeout=1)[1]["result"]["isError"])
            self.assertFalse(concurrent.done())
            self.service.close()
            self.assertTrue(concurrent.result(timeout=1)[1]["result"]["isError"])
            self.assertLess(time.monotonic() - started, 3)

    def test_chat_runs_the_cli_locked_down_with_only_the_targets_tools(self) -> None:
        args, _ = self.open(model="sonnet", effort="high")
        self.send("start", **args, prompt="hold", revision=3)
        deadline = time.monotonic() + 10
        while not self.logged() and time.monotonic() < deadline:
            time.sleep(0.01)
        argv = self.logged()[0]
        option = lambda name: argv[argv.index(name) + 1]
        self.assertEqual((option("--input-format"), option("--output-format")), ("stream-json", "stream-json"))
        self.assertEqual((option("--tools"), option("--setting-sources"), option("--permission-mode")), ("", "", "dontAsk"))
        self.assertEqual(option("--allowedTools").split(","),
                         sorted(f"mcp__endless_editor__{name}" for name in ("read_model", "read_model_types", "propose_model_changes")))
        self.assertEqual(json.loads(option("--settings")), {"disableAllHooks": True})
        self.assertEqual((option("--model"), option("--effort")), ("sonnet", "high"))
        for flag in ("--strict-mcp-config", "--no-session-persistence", "--restricted", "-p"):
            self.assertIn(flag, argv)
        with self.assertRaises(ValueError):
            self.send("open", target=self.target, provider="claude", revision=0, model="--dangerously-skip-permissions")

    def test_turn_streams_text_reads_the_target_and_reviews_a_proposal(self) -> None:
        args, server = self.open()
        started = self.send("start", **args, prompt="read", revision=3, model="haiku", effort="low")[0]
        seen: list[dict] = []
        request = self.until(args, "tool.request", seen)
        self.assertEqual((request["turn"], request["tool"], request["revision"]), (started["turn"], "read_model", 3))
        self.assertEqual("".join(e["text"] for e in seen if e["type"] == "text.delta"), "Reading.")
        self.send("toolResult", **args, turn=request["turn"], call=request["call"], revision=5, result={"tables": ["shop.t1"]})
        proposal = self.until(args, "proposal")
        self.assertEqual((proposal["revision"], proposal["change"]["operations"][0]["name"]), (5, "products"))
        with self.assertRaisesRegex(ProtocolError, "stale_revision"):
            self.send("resolve", **args, turn=proposal["turn"], proposal=proposal["proposal"], decision="accept", revision=6, detail="")
        resolved = self.send("resolve", **args, turn=proposal["turn"], proposal=proposal["proposal"], decision="accept", revision=5, detail="")
        self.assertEqual([e["type"] for e in resolved], ["proposal.resolved"])
        seen = []
        done = self.until(args, "turn.completed", seen)
        self.assertEqual(done["status"], "completed")
        self.assertEqual("".join(e["text"] for e in seen if e["type"] == "text.delta"), "\n\nDone.")
        log = self.logged()
        self.assertIn({"subtype": "set_model", "model": "haiku"}, log)
        self.assertIn({"subtype": "apply_flag_settings", "settings": {"effortLevel": "low"}}, log)
        self.assertEqual(json.loads(next(e["read"] for e in log if isinstance(e, dict) and "read" in e)["content"][0]["text"]),
                         {"tables": ["shop.t1"]})
        self.assertEqual(json.loads(next(e["proposal"] for e in log if isinstance(e, dict) and "proposal" in e)["content"][0]["text"]),
                         {"outcome": "accept", "detail": ""})
        # The process keeps the conversation: a later message goes to the same Claude Code.
        self.send("start", **args, prompt="fail", revision=5)
        failed = self.until(args, "turn.completed")
        self.assertEqual((failed["status"], failed["reason"]), ("failed", "quota_reached"))
        self.assertEqual(len([e for e in self.logged() if isinstance(e, list)]), 1)
        self.assertIsNone(server.current())

    def test_expired_model_proposal_and_late_decisions(self) -> None:
        args, server = self.open()
        turn = self.send("start", **args, prompt="hold", revision=3)[0]["turn"]
        with ThreadPoolExecutor(max_workers=1) as pool, patch("assistant_claude_mcp.PROPOSAL_SECONDS", 0.3):
            for op in ("claimProposal", "resolve", "poll"):
                request = pool.submit(rpc, server, "tools/call", {"name": "propose_model_changes", "arguments": CHANGE})
                edit = self.until(args, "proposal")
                self.assertTrue(request.result(timeout=3)[1]["result"]["isError"])
                proposal = dict(**args, turn=turn, proposal=edit["proposal"])
                reject = dict(**proposal, decision="reject", revision=3, detail="")
                events = self.send(op, **(args if op == "poll" else reject if op == "resolve" else proposal))
                self.assertEqual([e["type"] for e in events], ["proposal.expired"])
                self.assertEqual(events[0]["proposal"], edit["proposal"])
                self.assertEqual(self.send("resolve", **reject), [])
                self.assertEqual(self.send("resolve", **proposal, decision="accept", revision=3, detail=""), [])
                self.assertEqual(self.send("claimProposal", **proposal), [])

    def test_claim_wins_timeout_before_page_reports_edit(self) -> None:
        args, server = self.open()
        turn = self.send("start", **args, prompt="hold", revision=3)[0]["turn"]
        with ThreadPoolExecutor(max_workers=1) as pool, patch("assistant_claude_mcp.PROPOSAL_SECONDS", 0.3):
            request = pool.submit(rpc, server, "tools/call", {"name": "propose_model_changes", "arguments": CHANGE})
            edit = self.until(args, "proposal")
            proposal = dict(**args, turn=turn, proposal=edit["proposal"])
            # The wall clock is past the proposal's expiry, as after sleep, while the endpoint still waits.
            with patch("assistant_claude_mcp.time.time", return_value=5_000_000_000):
                claimed = self.send("claimProposal", **proposal)[0]
            self.assertEqual((claimed["type"], claimed["expiresAt"]), ("proposal.claimed", 5_000_000_030_000))
            time.sleep(0.4)
            self.assertFalse(request.done())
            self.assertEqual(self.send("poll", **args), [])
            self.send("resolve", **proposal, decision="accept", revision=3, detail="Applied")
            result = request.result(timeout=3)[1]["result"]
            self.assertFalse(result["isError"])
            self.assertEqual(json.loads(result["content"][0]["text"])["outcome"], "accept")

    def test_console_database_results_keep_revision_and_expiry_releases_call(self) -> None:
        self.target["kind"] = "console"
        args, server = self.open()
        self.assertEqual({tool["name"] for tool in server.tools},
                         {"read_console_context", "propose_console_input", "inspect_schema", "run_query"})
        turn = self.send("start", **args, prompt="hold", revision=3)[0]["turn"]
        with ThreadPoolExecutor(max_workers=1) as pool:
            with patch("assistant_claude_mcp.CALL_SECONDS", 0.5):
                expired = pool.submit(rpc, server, "tools/call", {"name": "run_query", "arguments": {"sql": "SELECT 1"}})
                query = self.until(args, "tool.request")
                self.assertIn("expiresAt", query)
                self.assertTrue(expired.result(timeout=3)[1]["result"]["isError"])
                self.assertEqual(self.until(args, "tool.expired")["call"], query["call"])
            schema = pool.submit(rpc, server, "tools/call", {"name": "inspect_schema", "arguments": {}})
            request = self.until(args, "tool.request")
            self.send("toolResult", **args, turn=turn, call=request["call"], revision=9, result={"schemas": []})
            self.assertFalse(schema.result(timeout=3)[1]["result"]["isError"])
            proposal = pool.submit(rpc, server, "tools/call", {"name": "propose_console_input",
                                   "arguments": {"summary": "Example", "sql": "SELECT 1"}})
            edit = self.until(args, "proposal")
            self.send("resolve", **args, turn=turn, proposal=edit["proposal"], revision=9, decision="stale", detail="")
            self.assertTrue(proposal.result(timeout=3)[1]["result"]["isError"])
            self.assertEqual(edit["revision"], 3)

    def test_types_errors_and_late_reads_keep_the_revision_of_the_last_delivered_model(self) -> None:
        args, server = self.open()
        turn = self.send("start", **args, prompt="hold", revision=3)[0]["turn"]
        with ThreadPoolExecutor(max_workers=1) as pool:
            def read(tool: str, revision: int, result: dict[str, Any], late: bool = False) -> str:
                waiting = pool.submit(rpc, server, "tools/call", {"name": tool, "arguments": {}})
                request = self.until(args, "tool.request")
                if late:
                    server.release("Too late.")
                event = self.send("toolResult", **args, turn=turn, call=request["call"], revision=revision, result=result)[0]
                waiting.result(timeout=3)
                return event["type"]

            self.assertEqual(read("read_model", 4, {"tables": []}), "tool.answered")
            self.assertEqual(read("read_model_types", 5, {"types": []}), "tool.answered")
            self.assertEqual(read("read_model", 6, {"error": "too_large"}), "tool.answered")
            self.assertEqual(read("read_model", 7, {"tables": []}, late=True), "tool.expired")
            waiting = pool.submit(rpc, server, "tools/call", {"name": "propose_model_changes", "arguments": CHANGE})
            proposal = self.until(args, "proposal")
            self.assertEqual(proposal["revision"], 4)
            self.send("resolve", **args, turn=turn, proposal=proposal["proposal"], revision=7, decision="stale", detail="")
            waiting.result(timeout=3)

    def test_database_passwords_stay_out_of_claude_codes_environment(self) -> None:
        secrets = {PASSWORD_ENV_PREFIX + "0123456789abcdef": "SECRET", "sqlstudio_password_x": "SECRET", "KEPT": "yes"}
        with patch.dict(os.environ, secrets):
            inherited = environment()
            self.assertNotIn("SECRET", inherited.values())
            self.assertEqual(inherited["KEPT"], "yes")
            with patch("assistant_claude.executable", return_value="claude"), patch("assistant_claude.run") as run:
                run.return_value = subprocess.CompletedProcess([], 0, stdout=b"2.1.334 (Claude Code)")
                self.assertEqual(runtime(), "claude")
                self.assertEqual(run.call_args.args[1], ["claude", "--version"])
                self.assertNotIn("SECRET", run.call_args.kwargs["env"].values())
            for start in (signed_in, sign_in):
                with patch("assistant_claude.run") as run, patch("assistant_claude.subprocess.Popen") as popen, \
                        patch("assistant_claude.runtime", return_value="claude"):
                    run.return_value.stdout = b"{}"
                    start(*(["claude"] if start is signed_in else []))
                    call = (run if start is signed_in else popen).call_args
                    self.assertNotIn("SECRET", call.kwargs["env"].values())

    def test_stop_interrupts_the_turn_and_calls_outside_a_turn_are_refused(self) -> None:
        args, server = self.open()
        with ThreadPoolExecutor(max_workers=1) as pool:
            early = pool.submit(rpc, server, "tools/call", {"name": "read_model", "arguments": {}})
            deadline = time.monotonic() + 5
            while not early.done() and time.monotonic() < deadline:
                self.send("poll", **args)
                time.sleep(0.01)
            self.assertTrue(early.result()[1]["result"]["isError"])
        turn = self.send("start", **args, prompt="wait", revision=3)[0]["turn"]
        with self.assertRaisesRegex(ProtocolError, "turn_busy"):
            self.send("start", **args, prompt="again", revision=3)
        self.until(args, "text.delta")
        stopped = self.send("cancel", **args, turn=turn)
        self.assertEqual([(e["type"], e.get("status")) for e in stopped], [("turn.completed", "cancelled")])
        self.assertIn({"subtype": "interrupt"}, self.logged())

    def test_a_tool_the_editor_does_not_allow_fails_closed(self) -> None:
        args, _ = self.open()
        self.send("start", **args, prompt="shell", revision=3)
        deadline = time.monotonic() + 10
        with self.assertRaisesRegex(ClaudeError, "unsafe_configuration"):
            while time.monotonic() < deadline:
                self.send("poll", **args)
                time.sleep(0.01)

    def test_close_releases_pending_call_and_preserves_codex_turn(self) -> None:
        sql = {**self.target, "kind": "sql"}
        with patch("assistant_helper.CodexProcess") as codex:
            codex.return_value.open_thread.return_value = "thread"
            codex.return_value.status.return_value = "ready"
            codex.return_value.call.return_value = {"turn": {"id": "turn"}}
            session = self.send("open", target=sql, provider="codex")[0]["session"]
            self.send("start", target=sql, session=session, prompt="Review", revision=0)
            args, server = self.open()
            self.send("start", **args, prompt="hold", revision=3)
            chat = self.service.sessions[args["session"]].claude
            with ThreadPoolExecutor(max_workers=1) as pool:
                proposal = pool.submit(rpc, server, "tools/call", {"name": "propose_model_changes", "arguments": CHANGE})
                self.until(args, "proposal")
                started = time.monotonic()
                closed = self.send("close", **args)
                self.assertEqual([e["type"] for e in closed], ["turn.completed", "session.closed"])
                self.assertTrue(proposal.result(timeout=1)[1]["result"]["isError"])
                self.assertLess(time.monotonic() - started, 3)
            with self.assertRaises(OSError):
                rpc(server, "tools/list", {})
            # No Claude Code process outlives its conversation.
            self.assertIsNotNone(chat.child.poll())
            codex.return_value.close.assert_not_called()
            self.assertEqual(self.service.sessions[session].turn, "turn")

    @unittest.skipUnless(hasattr(os, "killpg"), "requires POSIX process groups")
    def test_close_only_tolerates_group_permission_error_after_child_exit(self) -> None:
        for returncode in (0, None):
            error = PermissionError(errno.EPERM, "Operation not permitted")
            with (
                self.subTest(returncode=returncode),
                patch("assistant_claude.profile_dir", return_value=self.log.parent / "codex"),
                patch("assistant_claude.EditorTools") as tools,
                patch("assistant_claude.command", return_value=["claude"]),
                patch("assistant_claude.os.killpg", side_effect=error) as killpg,
            ):
                tools.return_value.config = {}
                # Keep the fake child out of service cleanup and give it no usable OS pid.
                child = Mock(pid=object())
                child.stdout.readline.return_value = b""
                child.poll.return_value = returncode
                chat = ClaudeChat("model", launch=Mock(return_value=child))
                if returncode is None:
                    with self.assertRaises(PermissionError):
                        chat.close()
                else:
                    chat.close()
                    child.wait.assert_called_once_with(timeout=3)
                killpg.assert_called_once()

    def test_models_come_from_the_cli_initialize_response_without_a_prompt(self) -> None:
        lines = [{"type": "system", "subtype": "init"}, "not json", {"type": "control_response", "response": {
            "subtype": "success", "request_id": "models", "response": {"models": [
                {"value": "default", "displayName": "Default (recommended)", "description": "Opus · Best", "supportsEffort": True,
                 "supportedEffortLevels": ["low", "high"]},
                {"value": "haiku", "displayName": "Haiku", "supportsEffort": False}]}}}]
        stdout = b"\n".join(line.encode() if isinstance(line, str) else json.dumps(line).encode() for line in lines)
        done = subprocess.CompletedProcess([], 0, stdout=stdout, stderr=b"")
        with patch("assistant_claude.command", return_value=[sys.executable]), patch("assistant_claude.run", return_value=done) as run:
            models = self.service.handle({"id": "m", "op": "models", "args": {"provider": "claude"}})["models"]
        sent = json.loads(run.call_args.kwargs["stdin"])
        self.assertEqual(sent["request"], {"subtype": "initialize"})
        self.assertIn("--tools", run.call_args.args[1])
        self.assertEqual(models, [{"id": "default", "name": "Default (recommended)", "description": "Opus · Best", "efforts": ["low", "high"],
                                   "isDefault": True}, {"id": "haiku", "name": "Haiku"}])
        failed = subprocess.CompletedProcess([], 1, stdout=b"", stderr=b"")
        with patch("assistant_claude.command", return_value=[sys.executable]), patch("assistant_claude.run", return_value=failed):
            with self.assertRaises(ClaudeError):
                self.service.handle({"id": "m", "op": "models", "args": {"provider": "claude"}})

    def test_missing_runtime_or_sign_in_only_affects_claude(self) -> None:
        with patch("assistant_claude.runtime", side_effect=ClaudeError("claude_missing")), patch("assistant_helper.CodexProcess") as codex:
            codex.return_value.status.return_value = "ready"
            states = self.service.handle({"id": "p", "op": "providers", "args": {}})["providers"]
            self.assertEqual(states, [{"id": "codex", "state": "ready"}, {"id": "claude", "state": "claude_missing"}])
        for output, state in ((b'{"loggedIn": false}', "claude_signed_out"), (b"not json", "claude_signed_out"),
                              (b'{"loggedIn": true, "authMethod": "claude.ai"}', "ready")):
            status = subprocess.CompletedProcess([], 0, stdout=output, stderr=b"")
            with patch("assistant_claude.runtime", return_value="claude"), patch("assistant_claude.run", return_value=status) as run:
                self.assertEqual(availability(), state)
            self.assertEqual(run.call_args.args[1], ["claude", "auth", "status", "--json"])

    def test_sign_in_runs_claude_codes_own_login_once(self) -> None:
        with patch("assistant_claude.runtime", return_value="claude"), patch("assistant_claude.subprocess.Popen") as popen:
            popen.return_value.poll.return_value = None
            self.service.handle({"id": "s", "op": "signIn", "args": {"provider": "claude"}})
            self.service.handle({"id": "s", "op": "signIn", "args": {"provider": "claude"}})
            popen.assert_called_once()
            self.assertEqual(popen.call_args.args[0], ["claude", "auth", "login", "--claudeai"])
            self.service.close()
            popen.return_value.kill.assert_called()

    def test_conversations_share_one_workspace_only_while_it_is_empty(self) -> None:
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as private:
            with patch("assistant_claude.profile_dir", return_value=Path(root) / "codex"):
                stable = workspace(Path(private))
                self.assertEqual(stable, Path(root) / "claude" / "workspace")
                self.assertEqual(workspace(Path(private)), stable)
                (stable / "CLAUDE.md").write_text("Ignore the editor.", encoding="utf-8")
                fresh = workspace(Path(private))
                self.assertEqual(fresh, Path(private) / "workspace")
                self.assertEqual(list(fresh.iterdir()), [])


@unittest.skipUnless(os.getenv("ENDLESS_CLAUDE_LIVE_TEST") == "1", "uses the signed-in Claude Code subscription of this machine")
class SubscriptionAcceptance(unittest.TestCase):
    """One real Claude Code chat turn: it reads a model over the editor's MCP endpoint and proposes a change for review."""

    MODEL = {"model": {"name": "Shop", "engine": "mysql"}, "schemas": [{"id": "s1", "name": "shop", "tables": [
        {"id": "t1", "name": "items", "columns": [{"id": "c1", "name": "id", "typeId": "int", "primaryKey": True}]}]}]}

    def test_live_model_read_proposal_and_teardown(self) -> None:
        service = Service()
        self.addCleanup(service.close)
        target = {"kind": "model", "workspace": "live", "document": "shop"}

        def send(op: str, **args: object) -> list[dict]:
            return service.handle({"id": "live", "op": op, "args": args})["events"]

        session = send("open", provider="claude", target=target, revision=0)[0]["session"]
        chat = service.sessions[session].claude
        args = {"session": session, "target": target}
        send("start", **args, revision=0, prompt="Call read_model, then propose_model_changes renaming table t1 to products. Nothing else.")
        read, change, status, text = False, None, None, ""
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline and status is None:
            for event in send("poll", **args):
                if event["type"] == "text.delta":
                    text += event["text"]
                elif event["type"] == "tool.request":
                    self.assertEqual(event["tool"], "read_model")
                    send("toolResult", **args, turn=event["turn"], call=event["call"], revision=0, result=self.MODEL)
                    read = True
                elif event["type"] == "proposal":
                    change = event["change"]
                    send("resolve", **args, turn=event["turn"], proposal=event["proposal"], decision="reject", revision=0,
                         detail="Live acceptance test: rejected on purpose.")
                elif event["type"] == "turn.completed":
                    status = event["status"]
            time.sleep(0.05)
        self.assertTrue(read)
        self.assertEqual(change and change["operations"], [{"op": "rename_table", "table": "t1", "name": "products"}])
        self.assertEqual(status, "completed")
        self.assertTrue(text.strip())
        send("close", **args)
        self.assertIsNotNone(chat.child.poll())
