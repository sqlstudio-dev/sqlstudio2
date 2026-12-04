"""Window-owned assistant service. One bounded UTF-8 JSON request/reply per stdio line."""
from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import time
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO
from uuid import uuid4

# Native hosts use python -I. Import siblings only from the installed helper directory.
if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from assistant_codex import CodexError, CodexProcess


MAX_BYTES = 65536
MAX_SESSIONS = 16
ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
Message = dict[str, Any]


class ProtocolError(ValueError):
    """Public error code safe to send to the page."""


def fields(value: object, *names: str) -> Message:
    if not isinstance(value, dict) or set(value) != set(names):
        raise ProtocolError("bad_request")
    return value


def identifier(value: object) -> str:
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise ProtocolError("bad_id")
    return value


def revision(value: object) -> int:
    if type(value) is not int or not 0 <= value <= 2**53 - 1:
        raise ProtocolError("bad_revision")
    return value


@dataclass(frozen=True)
class Target:
    kind: str
    workspace: str
    document: str

    @classmethod
    def parse(cls, raw: object) -> Target:
        obj = fields(raw, "kind", "workspace", "document")
        if obj["kind"] not in ("sql", "model", "console"):
            raise ProtocolError("bad_target")
        return cls(obj["kind"], identifier(obj["workspace"]), identifier(obj["document"]))


@dataclass
class Session:
    target: Target
    id: str
    sequence: int = 0
    turn: str | None = None
    call: str | None = None
    proposal: str | None = None
    base: int = 0
    process: CodexProcess | None = None
    thread: str = ""
    rpc_id: str | int | None = None

    def event(self, kind: str, **data: object) -> Message:
        self.sequence += 1
        return dict(session=self.id, seq=self.sequence, type=kind, **data)

    def finish(self, status: str) -> Message:
        event = self.event("turn.completed", turn=self.turn, status=status)
        self.turn = self.call = self.proposal = None
        self.rpc_id = None
        return event

    def poll(self) -> list[Message]:
        proc = self.process
        if not proc:
            return []
        while msg := proc.next_event():
            params = msg.get("params", {})
            method = msg["method"]
            if params.get("threadId") != self.thread or not self.turn:
                if "id" in msg:
                    proc.send({"id": msg["id"], "error": {"code": -32602, "message": "Unknown target"}})
                continue
            if method == "turn/completed" and params["turn"]["id"] == self.turn:
                final = params["turn"]
                if final.get("status") == "completed":
                    return [self.finish("completed")]
                if final.get("status") == "interrupted":
                    return [self.finish("cancelled")]
                info = (final.get("error") or {}).get("codexErrorInfo")
                quota = info == "usageLimitExceeded" or isinstance(info, dict) and "usageLimitExceeded" in info
                return [{**self.finish("failed"), "reason": "quota_reached" if quota else "provider_failed"}]
            if params.get("turnId") != self.turn:
                if "id" in msg:
                    proc.send({"id": msg["id"], "error": {"code": -32602, "message": "Unknown turn"}})
                continue
            if method == "item/agentMessage/delta":
                delta = params.get("delta")
                if not isinstance(delta, str) or len(delta) > 4096:
                    raise CodexError("provider_overflow")
                return [self.event("text.delta", turn=self.turn, text=delta)]
            if method == "item/tool/call":
                tool, arguments = params.get("tool"), params.get("arguments")
                if self.rpc_id is None and not params.get("namespace"):
                    if tool == "read_summary" and arguments == {}:
                        self.call, self.rpc_id = uuid4().hex, msg["id"]
                        return [self.event("tool.request", turn=self.turn, call=self.call, tool=tool, revision=self.base)]
                    if (tool == "propose_replacement" and isinstance(arguments, dict) and set(arguments) == {"replacement"}
                            and isinstance(arguments["replacement"], str) and len(arguments["replacement"]) <= 4096):
                        self.proposal, self.rpc_id = uuid4().hex, msg["id"]
                        return [self.event("proposal", turn=self.turn, proposal=self.proposal,
                                           summary=arguments["replacement"], revision=self.base)]
                proc.send({"id": msg["id"], "error": {"code": -32602, "message": "Unknown or busy editor tool"}})
        return []

    def respond(self, text: str, success: bool) -> None:
        if self.process is not None:
            self.process.send({"id": self.rpc_id, "result": {"success": success,
                               "contentItems": [{"type": "inputText", "text": text}]}})
            self.rpc_id = None

    def interrupt(self) -> list[Message]:
        if self.process is None:
            return [self.finish("cancelled")]
        self.process.call("turn/interrupt", {"threadId": self.thread, "turnId": self.turn})
        # An acknowledgement only schedules the interrupt. Keep the turn owned until Codex ends it.
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            msg = self.process.next_event()
            if msg is None:
                time.sleep(0.01)
                continue
            params = msg.get("params", {})
            if msg["method"] == "item/tool/call":
                self.process.send({"id": msg["id"], "error": {"code": -32602, "message": "Turn cancelled"}})
            elif (msg["method"] == "turn/completed" and params.get("threadId") == self.thread
                  and params["turn"]["id"] == self.turn):
                return [self.finish("cancelled")]
        self.process.close()
        raise CodexError("provider_timeout")


class Service:
    """A private pipe is the window identity. The page cannot supply or select it."""

    def __init__(self, test_provider: bool = False) -> None:
        self.sessions: dict[str, Session] = {}
        self.providers = ["codex", "claude"] + (["fixture"] if test_provider else [])
        self.account: CodexProcess | None = None

    def account_process(self) -> CodexProcess:
        if self.account is None:
            self.account = CodexProcess()
        return self.account

    def close(self) -> None:
        for session in self.sessions.values():
            if session.process:
                session.process.close()
        self.sessions.clear()
        if self.account:
            self.account.close()
            self.account = None

    def handle(self, request: object) -> Message:
        request = fields(request, "id", "op", "args")
        request_id = identifier(request["id"])
        op, args = request["op"], request["args"]
        response: Message = {"id": request_id, "events": []}
        if op == "providers":
            fields(args)
            try:
                state = self.account_process().status()
            except (CodexError, OSError, subprocess.SubprocessError) as error:
                state = str(error) if isinstance(error, CodexError) else "unavailable"
                if state not in ("missing_runtime", "incompatible_runtime", "unsafe_configuration"):
                    state = "unavailable"
                if self.account:
                    self.account.close()
                    self.account = None
            response["providers"] = [{"id": "codex", "state": state}, {"id": "claude", "state": "unavailable"}]
            if "fixture" in self.providers:
                response["providers"].append({"id": "fixture", "state": "ready"})
        elif op in ("signIn", "open"):
            fields(args, "provider", *(["target"] if op == "open" else []))
            provider = args["provider"]
            if provider not in self.providers or provider == "claude":
                raise ProtocolError("provider_unavailable")
            if op == "signIn" and provider == "codex":
                self.account_process().login()
            if op == "open":
                target = Target.parse(args["target"])
                if len(self.sessions) >= MAX_SESSIONS:
                    raise ProtocolError("session_limit")
                session = Session(target, uuid4().hex)
                if provider == "codex":
                    if target.kind != "sql":
                        raise ProtocolError("unsupported_target")
                    session.process = CodexProcess()
                    try:
                        session.thread = identifier(session.process.open_thread(target.kind))
                    except BaseException:
                        session.process.close()
                        raise
                self.sessions[session.id] = session
                response["events"] = [session.event("session.opened", target=args["target"], provider=provider)]
        else:
            response["events"] = self.session_command(op, args)
        return response

    def session_command(self, op: object, args: object) -> list[Message]:
        params = {"start": ("revision", "prompt"), "cancel": ("turn",), "close": (), "poll": (),
                  "toolResult": ("turn", "call", "summary"), "resolve": ("turn", "proposal", "decision", "revision")}
        if not isinstance(op, str) or op not in params:
            raise ProtocolError("unknown_operation")
        args = fields(args, "session", "target", *params[op])
        session = self.sessions.get(identifier(args["session"]))
        if not session or Target.parse(args["target"]) != session.target:
            raise ProtocolError("unknown_session")
        if op == "close":
            events = [session.finish("cancelled")] if session.turn else []
            del self.sessions[session.id]
            if session.process:
                session.process.close()
            return events + [session.event("session.closed")]
        if op == "poll":
            return session.poll()
        if op == "start":
            if session.turn:
                raise ProtocolError("turn_busy")
            if not isinstance(args["prompt"], str) or not 0 < len(args["prompt"]) <= 4096:
                raise ProtocolError("bad_prompt")
            session.base = revision(args["revision"])
            if session.process:
                state = session.process.status()
                if state != "ready":
                    raise CodexError(state)
                result = session.process.call("turn/start", {"threadId": session.thread, "environments": [],
                                              "input": [{"type": "text", "text": args["prompt"]}]})
                session.turn = identifier(result["turn"]["id"])
                return [session.event("turn.started", turn=session.turn)]
            session.turn, session.call = uuid4().hex, uuid4().hex
            return [session.event("turn.started", turn=session.turn),
                    session.event("tool.request", turn=session.turn, call=session.call, tool="read_summary", revision=session.base)]
        if identifier(args["turn"]) != session.turn:
            raise ProtocolError("unknown_turn")
        if op == "cancel":
            return session.interrupt()
        if op == "toolResult":
            if identifier(args["call"]) != session.call:
                raise ProtocolError("unknown_call")
            if not isinstance(args["summary"], str) or len(args["summary"]) > 4096:
                raise ProtocolError("bad_result")
            session.call = None
            if session.process:
                session.respond(args["summary"], True)
                return [session.event("tool.answered", turn=session.turn, call=args["call"])]
            session.proposal = uuid4().hex
            return [session.event("proposal", turn=session.turn, proposal=session.proposal, revision=session.base,
                                  summary="Fixture edit for the bound document")]
        if identifier(args["proposal"]) != session.proposal:
            raise ProtocolError("unknown_proposal")
        decision = args["decision"]
        current = revision(args["revision"])
        if decision not in ("accept", "reject"):
            raise ProtocolError("bad_decision")
        outcome = "stale" if decision == "accept" and current != session.base else decision
        resolved = session.event("proposal.resolved", turn=session.turn, proposal=session.proposal, outcome=outcome)
        if session.process:
            session.respond(outcome, outcome == "accept")
            session.proposal = None
            return [resolved]
        return [resolved, session.finish("completed")]


def serve(source: BinaryIO, sink: BinaryIO, service: Service) -> None:
    try:
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix="assistant") as worker:
            _read_requests(source, sink, service, worker)
    finally:
        service.close()


def _read_requests(source: BinaryIO, sink: BinaryIO, service: Service, worker: ThreadPoolExecutor) -> None:
    active: Future[Message] | None = None
    active_id: str | None = None
    while line := source.readline(MAX_BYTES + 1):
        if len(line) > MAX_BYTES or not line.endswith(b"\n"):
            return  # Framing lost. Closing the pipe releases this window's sessions.
        request_id = None
        try:
            request = json.loads(line.decode("utf-8"))
            if isinstance(request, dict):
                request_id = identifier(request.get("id"))
            if active is not None:
                if request != {"id": active_id, "op": "collect", "args": {}}:
                    raise ProtocolError("request_busy")
                if active.done():
                    finished, active = active, None
                    reply = finished.result()
                else:
                    reply = {"id": active_id, "pending": True}
            elif isinstance(request, dict) and request.get("op") == "defer":
                fields(request, "id", "op", "args")
                args = fields(request["args"], "op", "args")
                active_id = request_id
                active = worker.submit(service.handle, {"id": request_id, **args})
                reply = {"id": request_id, "pending": True}
            else:
                reply = service.handle(request)
        except (ProtocolError, CodexError) as error:
            reply = {"id": request_id, "error": str(error)}
        except (OSError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
            reply = {"id": request_id, "error": "provider_failed"}
        except (ValueError, RecursionError):
            reply = {"id": request_id, "error": "bad_request"}
        sink.write(json.dumps(reply, separators=(",", ":")).encode() + b"\n")
        sink.flush()


if __name__ == "__main__":
    if os.name == "posix":
        def terminate(signum: int, frame: object) -> None:
            raise SystemExit(0)
        signal.signal(signal.SIGTERM, terminate)
    serve(sys.stdin.buffer, sys.stdout.buffer, Service(os.getenv("ENDLESS_ASSISTANT_TEST_PROVIDER") == "1"))
