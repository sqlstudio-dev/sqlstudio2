"""Window-owned assistant service. One bounded UTF-8 JSON request/reply per stdio line."""
from __future__ import annotations

import json
import os
import re
import sys
from dataclasses import dataclass
from typing import Any, BinaryIO
from uuid import uuid4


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

    def event(self, kind: str, **data: object) -> Message:
        self.sequence += 1
        return dict(session=self.id, seq=self.sequence, type=kind, **data)

    def finish(self, status: str) -> Message:
        event = self.event("turn.completed", turn=self.turn, status=status)
        self.turn = self.call = self.proposal = None
        return event


class Service:
    """A private pipe is the window identity. The page cannot supply or select it."""

    def __init__(self, test_provider: bool = False) -> None:
        self.sessions: dict[str, Session] = {}
        self.providers = ["codex", "claude"] + (["fixture"] if test_provider else [])

    def handle(self, request: object) -> Message:
        request = fields(request, "id", "op", "args")
        request_id = identifier(request["id"])
        op, args = request["op"], request["args"]
        response: Message = {"id": request_id, "events": []}
        if op == "providers":
            fields(args)
            response["providers"] = [{"id": p, "state": "ready" if p == "fixture" else "unavailable"} for p in self.providers]
        elif op in ("signIn", "open"):
            fields(args, "provider", *(["target"] if op == "open" else []))
            if args["provider"] != "fixture" or "fixture" not in self.providers:
                raise ProtocolError("provider_unavailable")
            if op == "open":
                target = Target.parse(args["target"])
                if len(self.sessions) >= MAX_SESSIONS:
                    raise ProtocolError("session_limit")
                session = Session(target, uuid4().hex)
                self.sessions[session.id] = session
                response["events"] = [session.event("session.opened", target=args["target"], provider="fixture")]
        else:
            response["events"] = self.session_command(op, args)
        return response

    def session_command(self, op: object, args: object) -> list[Message]:
        params = {"start": ("revision", "prompt"), "cancel": ("turn",), "close": (),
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
            return events + [session.event("session.closed")]
        if op == "start":
            if session.turn:
                raise ProtocolError("turn_busy")
            if not isinstance(args["prompt"], str) or not 0 < len(args["prompt"]) <= 4096:
                raise ProtocolError("bad_prompt")
            session.base = revision(args["revision"])
            session.turn, session.call = uuid4().hex, uuid4().hex
            return [session.event("turn.started", turn=session.turn),
                    session.event("tool.request", turn=session.turn, call=session.call, tool="read_summary", revision=session.base)]
        if identifier(args["turn"]) != session.turn:
            raise ProtocolError("unknown_turn")
        if op == "cancel":
            return [session.finish("cancelled")]
        if op == "toolResult":
            if identifier(args["call"]) != session.call:
                raise ProtocolError("unknown_call")
            if not isinstance(args["summary"], str) or len(args["summary"]) > 4096:
                raise ProtocolError("bad_result")
            session.call = None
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
        return [session.event("proposal.resolved", turn=session.turn, proposal=session.proposal, outcome=outcome),
                session.finish("completed")]


def serve(source: BinaryIO, sink: BinaryIO, service: Service) -> None:
    while line := source.readline(MAX_BYTES + 1):
        if len(line) > MAX_BYTES or not line.endswith(b"\n"):
            return  # Framing lost. Closing the pipe releases this window's sessions.
        request_id = None
        try:
            request = json.loads(line.decode("utf-8"))
            if isinstance(request, dict):
                request_id = identifier(request.get("id"))
            reply = service.handle(request)
        except ProtocolError as error:
            reply = {"id": request_id, "error": str(error)}
        except (ValueError, RecursionError):
            reply = {"id": request_id, "error": "bad_request"}
        sink.write(json.dumps(reply, separators=(",", ":")).encode() + b"\n")
        sink.flush()


if __name__ == "__main__":
    serve(sys.stdin.buffer, sys.stdout.buffer, Service(os.getenv("ENDLESS_ASSISTANT_TEST_PROVIDER") == "1"))
