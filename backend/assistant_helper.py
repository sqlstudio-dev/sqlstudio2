"""Window-owned assistant service. One bounded UTF-8 JSON request/reply per stdio line."""
from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from collections import deque
from collections.abc import Callable, Iterator
from concurrent.futures import Future, wait
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO
from uuid import uuid4

# Native hosts use python -I. Import siblings only from the installed helper directory.
if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from assistant_codex import CodexError, CodexProcess, end_process
from assistant_claude import (FAILURES as CLAUDE_FAILURES, SERVER as CLAUDE_SERVER, ClaudeChat, ClaudeError,
                              availability as claude_availability, models as claude_models, sign_in as claude_sign_in)
from assistant_models import ModelError, clean_models, model_choice
from assistant_tools import CATALOG, DATABASE_TOOLS, DOCUMENT_READS, LIMITS, TOOLS, ToolError, check_call, encoded_size, tools_for


MAX_BYTES = 65536
MAX_EVENTS = 16
MAX_TEXT = 4096
# Room for one event's fixed fields (generated IDs, tool name, revision, timestamps or status).
EVENT_OVERHEAD = 1024
MAX_SESSIONS = 16
# Longer than any operation that still makes progress (listing models takes at most 38 s), and shorter than the page waits.
OPERATION_SECONDS = 45
EXIT_SECONDS = 5
DECISIONS = ("accept", "reject", "stale", "invalid")
ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
Message = dict[str, Any]


class ProtocolError(ValueError):
    """Public error code safe to send to the page."""


def fields(value: object, *names: str, optional: tuple[str, ...] = ()) -> Message:
    if not isinstance(value, dict) or not set(names) <= set(value) <= {*names, *optional}:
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
    database_call: bool = False
    document_read: bool = False
    proposal: str | None = None
    expired_proposal: tuple[str, str] | None = None
    base: int = 0
    process: CodexProcess | None = None
    claude: ClaudeChat | None = None
    thread: str = ""
    rpc_id: str | int | None = None
    # Claude Code: the editor tool call already shown, whether the turn's reply has text yet, Stop, and its error kind.
    asked: str | None = None
    wrote: bool = False
    interrupted: bool = False
    failure: str | None = None
    # The model's tool calls in this turn. One of them can still reach the MCP endpoint after the turn ended.
    tool_uses: set[str] = field(default_factory=set)
    pending_text: deque[str] = field(default_factory=deque)

    def event(self, kind: str, **data: object) -> Message:
        self.sequence += 1
        return dict(session=self.id, seq=self.sequence, type=kind, **data)

    def expire_proposal(self) -> Message:
        """Close a proposal in stream order, retaining its identity for a racing page response."""
        if not self.turn or not self.proposal:
            raise ProtocolError("unknown_proposal")
        self.expired_proposal = (self.turn, self.proposal)
        self.proposal = None
        self.rpc_id = None
        return self.event("proposal.expired", turn=self.turn, proposal=self.expired_proposal[1])

    def finish(self, status: str) -> Message:
        if self.claude:
            self.claude.tools.release("The answer ended.", self.tool_uses)
            self.tool_uses.clear()
        event = self.event("turn.completed", turn=self.turn, status=status)
        self.turn = self.call = self.proposal = None
        self.database_call = False
        self.rpc_id = None
        self.wrote = self.interrupted = False
        self.failure = None
        return event

    def poll(self) -> list[Message]:
        if self.claude:
            return self.poll_claude(self.claude)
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
                    events = [self.expire_proposal()] if self.proposal else []
                    return [*events, self.finish("completed")]
                if final.get("status") == "interrupted":
                    return [self.finish("cancelled")]
                info = (final.get("error") or {}).get("codexErrorInfo")
                quota = info == "usageLimitExceeded" or isinstance(info, dict) and "usageLimitExceeded" in info
                http = info.get("httpConnectionFailed") if isinstance(info, dict) else None
                refused = isinstance(http, dict) and http.get("httpStatusCode") in (401, 403)
                reason = "quota_reached" if quota else "signed_out" if refused else "provider_failed"
                return [{**self.finish("failed"), "reason": reason}]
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
                if self.rpc_id is not None or params.get("namespace"):
                    proc.send({"id": msg["id"], "error": {"code": -32602, "message": "Editor tool busy"}})
                    continue
                arguments = params.get("arguments")
                try:
                    tool = check_call(self.target.kind, params.get("tool"), arguments)
                except ToolError as error:
                    # The model learns why its call was refused and can correct it within the turn.
                    self.rpc_id = msg["id"]
                    self.respond(str(error), False)
                    continue
                self.rpc_id = msg["id"]
                return [self.request(tool.name, arguments)]
        return []

    def poll_claude(self, chat: ClaudeChat) -> list[Message]:
        events: list[Message] = []
        # Include the longest legal request id, JSON envelope and trailing newline.
        remaining = MAX_BYTES - encoded_size({"id": "x" * 128, "events": []}) - 1
        units = 0
        # A result can arrive just as the endpoint times out. Leave room to end the
        # proposal before turn.completed, even when the frame already contains text.
        reserve = int(self.proposal is not None)
        while len(events) < MAX_EVENTS - reserve and remaining >= (1 + reserve) * EVENT_OVERHEAD:
            if not self.pending_text:
                message = chat.next()
                if message is None:
                    break
                if self.proposal and message.get("type") == "result" and not message.get("parent_tool_use_id"):
                    chat.tools.answer(self.proposal, "The turn ended without a decision.", False)
                    events.append(self.expire_proposal())
                if completed := self.claude_message(chat, message):
                    return [*events, completed]
                continue

            text = self.pending_text.popleft()
            # JS String.length counts UTF-16 code units. Never split a supplementary character.
            length = len(text.encode("utf-16-le")) // 2
            if length > MAX_TEXT:
                end = MAX_TEXT // 2
                self.pending_text.appendleft(text[end:])
                text = text[:end]
                length = len(text.encode("utf-16-le")) // 2
            size = encoded_size(text) - 2  # Exclude the two JSON quotes.
            if size + EVENT_OVERHEAD > remaining:
                self.pending_text.appendleft(text)
                return events
            if units and units + length <= MAX_TEXT:
                events[-1]["text"] += text
                remaining -= size
                units += length
            else:
                event = self.event("text.delta", turn=self.turn, text=text)
                events.append(event)
                remaining -= encoded_size(event) + 1
                units = length
        else:
            return events

        # An editor tool call waits on the MCP endpoint, which validated it against the catalog, until it is answered.
        pending = chat.tools.current()
        if self.proposal and (not pending or pending.id != self.proposal):
            expired = self.expire_proposal()
            events.append(expired)
            remaining -= encoded_size(expired) + 1
        if self.database_call and self.call and (not pending or pending.id != self.call):
            expired = self.event("tool.expired", turn=self.turn, call=self.call)
            events.append(expired)
            remaining -= encoded_size(expired) + 1
            self.call = None
            self.database_call = False
        if pending and pending.id != self.asked:
            if self.turn:
                # Leave the call on the MCP endpoint until the entire request fits.
                if len(events) >= MAX_EVENTS or encoded_size(pending.arguments) + EVENT_OVERHEAD > remaining:
                    return events
                self.asked = pending.id
                request = self.request(pending.name, pending.arguments, pending.id)
                if self.database_call:
                    request["expiresAt"] = pending.expires_at
                events.append(request)
            else:
                chat.tools.answer(pending.id, "No answer is running.", False)
        return events

    def claude_message(self, chat: ClaudeChat, message: Message) -> Message | None:
        """Queue text without assigning sequence numbers. Only a result ends the turn."""
        kind = message.get("type")
        if kind == "system" and message.get("subtype") == "init":
            tools = message.get("tools") or []
            servers = [server.get("name") if isinstance(server, dict) else server for server in message.get("mcp_servers") or []]
            if any(tool not in chat.allowed for tool in tools) or any(name != CLAUDE_SERVER for name in servers):
                raise ClaudeError("unsafe_configuration")
            return None
        if message.get("parent_tool_use_id") or not self.turn:
            return None
        self.note_tool_uses(message)
        if kind == "stream_event" and not self.interrupted:
            event = message.get("event") or {}
            delta = event.get("delta") or {}
            if event.get("type") == "content_block_start" and (event.get("content_block") or {}).get("type") == "text" and self.wrote:
                self.pending_text.append("\n\n")
            text = delta.get("text") if event.get("type") == "content_block_delta" and delta.get("type") == "text_delta" else None
            if isinstance(text, str) and text:
                self.wrote = True
                self.pending_text.extend(text[i:i + MAX_TEXT] for i in range(0, len(text), MAX_TEXT))
            return None
        if kind == "assistant":
            if isinstance(message.get("error"), str):
                self.failure = message["error"]
            for block in (message.get("message") or {}).get("content") or []:
                if isinstance(block, dict) and block.get("type") == "tool_use" and block.get("name") not in chat.allowed:
                    raise ClaudeError("unsafe_configuration")
            return None
        if kind == "result":
            if self.interrupted:
                return self.finish("cancelled")
            if message.get("subtype") == "success" and not message.get("is_error"):
                return self.finish("completed")
            reason = "claude_max_turns" if message.get("subtype") == "error_max_turns" else CLAUDE_FAILURES.get(self.failure or "", "provider_failed")
            return {**self.finish("failed"), "reason": reason}
        return None

    def note_tool_uses(self, message: Message) -> None:
        """Remember the model's tool calls, whether announced by a stream event or by the complete message."""
        kind = message.get("type")
        if kind == "stream_event":
            blocks = [(message.get("event") or {}).get("content_block")]
        elif kind == "assistant":
            blocks = (message.get("message") or {}).get("content") or []
        else:
            return  # Other messages use the same field names for plain text.
        for block in blocks:
            if isinstance(block, dict) and block.get("type") == "tool_use" and isinstance(block.get("id"), str):
                self.tool_uses.add(block["id"])

    def request(self, tool: str, arguments: Message, ident: str | None = None) -> Message:
        """The editor event for a validated tool call: a context read to answer, or a proposal to review."""
        if TOOLS[tool].kind == "read":
            self.call = ident or uuid4().hex
            self.database_call = tool in DATABASE_TOOLS
            self.document_read = tool in DOCUMENT_READS
            return self.event("tool.request", turn=self.turn, call=self.call, tool=tool, revision=self.base, input=arguments)
        self.proposal = ident or uuid4().hex
        return self.event("proposal", turn=self.turn, proposal=self.proposal, tool=tool, revision=self.base, change=arguments)

    def respond(self, text: str, success: bool) -> None:
        if self.process is not None:
            self.process.send({"id": self.rpc_id, "result": {"success": success,
                               "contentItems": [{"type": "inputText", "text": text}]}})
            self.rpc_id = None

    def close(self) -> None:
        if self.process:
            self.process.close()
        if self.claude:
            self.claude.close()

    def interrupt(self) -> list[Message]:
        if self.claude:
            return self.interrupt_claude(self.claude)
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

    def interrupt_claude(self, chat: ClaudeChat) -> list[Message]:
        """Claude Code's own interrupt; the turn stays owned until it reports the end."""
        self.interrupted = True
        chat.interrupt()
        self.pending_text.clear()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            # A call can still arrive after the interrupt was sent.
            chat.tools.release("The user stopped this answer.")
            message = chat.next()
            if message is None:
                time.sleep(0.01)
            elif completed := self.claude_message(chat, message):
                return [completed]
        raise ClaudeError("provider_timeout")


class Service:
    """
    A private pipe is the window identity. The page cannot supply or select it.

    The service owns every provider process from the moment it exists: first as one that is starting, then as part of the
    session, account or login that was published for it. Closing ends them all, and what is still under way in another
    thread can then neither start a process nor publish one.
    """

    def __init__(self, test_provider: bool = False) -> None:
        self.sessions: dict[str, Session] = {}
        self.providers = ["codex", "claude"] + (["fixture"] if test_provider else [])
        self.account: CodexProcess | None = None
        self.claude_login: subprocess.Popen[bytes] | None = None
        # Held while a process is started or published, so that closing misses none.
        self.lock = threading.Lock()
        self.starting: list[subprocess.Popen[bytes]] = []
        self.closed = False

    def launch(self, args: list[str], **options: Any) -> subprocess.Popen[bytes]:
        """Start a provider process that this service can end, whatever the caller waits for next."""
        with self.lock:
            if self.closed:
                raise ProtocolError("service_closed")
            child = subprocess.Popen(args, **options)
            self.starting = [*(process for process in self.starting if process.returncode is None), child]
            return child

    @contextmanager
    def publishing(self, discard: Callable[[], None]) -> Iterator[None]:
        """Store what an operation has started. In a closed service nothing is stored, and `discard` tidies it up."""
        with self.lock:
            if not self.closed:
                yield
                self.starting.clear()  # One operation runs at a time: whatever still runs belongs to what was stored.
                return
        discard()
        raise ProtocolError("service_closed")

    def account_process(self) -> CodexProcess:
        if self.account is None:
            account = CodexProcess(self.launch)
            with self.publishing(account.close):
                self.account = account
        return self.account

    def kill(self) -> None:
        """End every provider process, without waiting for any, and let nothing start or be published any more."""
        self.closed = True
        self._kill_published()  # Before the lock, which a process that is only just starting may hold.
        with self.lock:
            for child in self.starting:
                if child.returncode is None:
                    end_process(child)
        self._kill_published()

    def _kill_published(self) -> None:
        for session in list(self.sessions.values()):
            for provider in (session.process, session.claude):
                if provider:
                    provider.kill()
        for process in (self.account, self.claude_login):
            if process:
                process.kill()

    def close(self) -> None:
        """End everything the service owns. The processes go first, so one that is slow to tidy up keeps no other alive."""
        self.kill()
        sessions = list(self.sessions.values())
        self.sessions.clear()
        account, self.account = self.account, None
        login, self.claude_login = self.claude_login, None
        for tidy in (*(session.close for session in sessions), *([account.close] if account else [])):
            with suppress(OSError, subprocess.SubprocessError):
                tidy()
        if login:
            with suppress(subprocess.SubprocessError):
                login.wait(timeout=2)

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
            response["providers"] = [{"id": "codex", "state": state}, {"id": "claude", "state": claude_availability(self.launch)}]
            if "fixture" in self.providers:
                response["providers"].append({"id": "fixture", "state": "ready"})
        elif op == "models":
            provider = fields(args, "provider")["provider"]
            if provider not in self.providers:
                raise ProtocolError("provider_unavailable")
            listed = (self.account_process().models() if provider == "codex" else claude_models(self.launch) if provider == "claude"
                      else [{"id": "fixture-large", "name": "Fixture Large", "efforts": ["low", "high"], "defaultEffort": "low",
                             "isDefault": True}, {"id": "fixture-small", "name": "Fixture Small"}])
            response["models"] = clean_models(listed)
        elif op in ("signIn", "open"):
            claude_open = op == "open" and isinstance(args, dict) and args.get("provider") == "claude"
            fields(args, "provider", *(["target"] if op == "open" else []), *(["revision"] if claude_open else []),
                   optional=("model", "effort") if claude_open else ())
            model, effort = model_choice(args)
            provider = args["provider"]
            if provider not in self.providers:
                raise ProtocolError("provider_unavailable")
            if op == "signIn" and provider == "codex":
                self.account_process().login()
            if op == "signIn" and provider == "claude" and (self.claude_login is None or self.claude_login.poll() is not None):
                login = claude_sign_in(self.launch)
                with self.publishing(login.kill):
                    self.claude_login = login
            if op == "open":
                target = Target.parse(args["target"])
                if len(self.sessions) >= MAX_SESSIONS:
                    raise ProtocolError("session_limit")
                session = Session(target, uuid4().hex)
                if provider == "claude":
                    session.base = revision(args["revision"])
                    session.claude = ClaudeChat(target.kind, model, effort, self.launch)
                if provider == "codex":
                    session.process = CodexProcess(self.launch)
                    try:
                        session.thread = identifier(session.process.open_thread(target.kind))
                    except BaseException:
                        session.process.close()
                        raise
                with self.publishing(session.close):
                    self.sessions[session.id] = session
                response["events"] = [session.event("session.opened", target=args["target"], provider=provider)]
        else:
            response["events"] = self.session_command(op, args)
        return response

    def session_command(self, op: object, args: object) -> list[Message]:
        params = {"start": ("revision", "prompt"), "cancel": ("turn",), "close": (), "poll": (),
                  "toolResult": ("turn", "call", "revision", "result"),
                  "claimProposal": ("turn", "proposal"),
                  "resolve": ("turn", "proposal", "decision", "revision", "detail")}
        if not isinstance(op, str) or op not in params:
            raise ProtocolError("unknown_operation")
        args = fields(args, "session", "target", *params[op], optional=("model", "effort") if op == "start" else ())
        session = self.sessions.get(identifier(args["session"]))
        if not session or Target.parse(args["target"]) != session.target:
            raise ProtocolError("unknown_session")
        if op == "close":
            events = [session.finish("cancelled")] if session.turn else []
            try:
                session.close()
            finally:
                self.sessions.pop(session.id, None)
            return events + [session.event("session.closed")]
        if op == "poll":
            return session.poll()
        if op == "start":
            if session.turn:
                raise ProtocolError("turn_busy")
            if not isinstance(args["prompt"], str) or not 0 < len(args["prompt"]) <= 4096:
                raise ProtocolError("bad_prompt")
            session.base = revision(args["revision"])
            if session.claude:
                model, effort = model_choice(args)
                session.claude.tools.release("No answer is running.")
                session.claude.send(args["prompt"], model, effort)
                session.turn = uuid4().hex
                return [session.event("turn.started", turn=session.turn)]
            if session.process:
                state = session.process.status()
                if state != "ready":
                    raise CodexError(state)
                # The composer's model and effort apply from this turn on; without them Codex keeps its own choice.
                model, effort = model_choice(args)
                result = session.process.call("turn/start", {"threadId": session.thread, "environments": [],
                                              "input": [{"type": "text", "text": args["prompt"]}],
                                              **({"model": model} if model else {}), **({"effort": effort} if effort else {})})
                session.turn = identifier(result["turn"]["id"])
                return [session.event("turn.started", turn=session.turn)]
            # The test provider reads its target's context, then proposes the catalog example for that target.
            session.turn = uuid4().hex
            read = next(tool for tool in tools_for(session.target.kind) if tool.kind == "read" and tool.name not in DATABASE_TOOLS)
            return [session.event("turn.started", turn=session.turn), session.request(read.name, {})]
        if op in ("resolve", "claimProposal") and session.expired_proposal == (args["turn"], args["proposal"]):
            return []  # A poll already delivered the expiry, possibly followed by another proposal or turn.
        if identifier(args["turn"]) != session.turn:
            raise ProtocolError("unknown_turn")
        if op == "cancel":
            return session.interrupt()
        if op == "toolResult":
            if identifier(args["call"]) != session.call:
                raise ProtocolError("unknown_call")
            result = args["result"]
            if not isinstance(result, dict) or encoded_size(result) > LIMITS["resultBytes"]:
                raise ProtocolError("bad_result")
            current = revision(args["revision"])
            session.database_call = False
            session.call = None
            text, success = json.dumps(result, separators=(",", ":")), "error" not in result
            # A call that expired was already refused to Claude, which carries on with its turn.
            answered = session.claude is None or session.claude.tools.answer(args["call"], text, success)
            if session.process:
                session.respond(text, success)
            # Only a document read that reached the provider moves the revision proposals are made against. Database results,
            # errors, and answers that came too late or could not be sent cannot make a stale proposal current.
            if session.document_read and success and answered:
                session.base = current
            if session.claude:
                return [session.event("tool.answered" if answered else "tool.expired", turn=session.turn, call=args["call"])]
            if session.process:
                return [session.event("tool.answered", turn=session.turn, call=args["call"])]
            example = next(item["example"] for item in CATALOG["tools"]
                           if item["kind"] == "proposal" and session.target.kind in item["targets"])
            proposal = next(tool for tool in tools_for(session.target.kind) if tool.kind == "proposal")
            return [session.event("tool.answered", turn=session.turn, call=args["call"]), session.request(proposal.name, example)]
        if identifier(args["proposal"]) != session.proposal:
            raise ProtocolError("unknown_proposal")
        if op == "claimProposal":
            if not session.claude:
                raise ProtocolError("unknown_operation")
            deadline = session.claude.tools.claim(args["proposal"])
            if deadline is None:
                return [session.expire_proposal()]
            return [session.event("proposal.claimed", turn=session.turn, proposal=session.proposal, expiresAt=deadline)]
        decision, detail = args["decision"], args["detail"]
        current = revision(args["revision"])
        if decision not in DECISIONS:
            raise ProtocolError("bad_decision")
        if not isinstance(detail, str) or len(detail) > LIMITS["detailChars"]:
            raise ProtocolError("bad_detail")
        # The page applies an accepted proposal itself, only at the revision the proposal was made against.
        if decision == "accept" and current != session.base:
            raise ProtocolError("stale_revision")
        text, outcome = json.dumps({"outcome": decision, "detail": detail}), decision
        if session.claude and not session.claude.tools.answer(args["proposal"], text, outcome == "accept"):
            return [session.expire_proposal()]
        resolved = session.event("proposal.resolved", turn=session.turn, proposal=session.proposal, outcome=outcome)
        if session.process or session.claude:
            session.respond(text, outcome == "accept")
            session.proposal = None
            return [resolved]
        return [resolved, session.finish("completed")]


class Operation:
    """
    One deferred request, on its own thread. Every provider call has a time limit, but a write to a provider that stopped
    reading has none, so an operation can be stuck for good. It is then detached: the other sessions go on without it.
    """

    def __init__(self, service: Service, request: Message) -> None:
        self.id: str = request["id"]
        self.service = service
        self.request = request
        self.sessions = set(service.sessions)
        self.deadline = time.monotonic() + OPERATION_SECONDS
        self.answer: Future[Message] = Future()
        # A daemon, because the helper must be able to exit while a provider does not respond.
        threading.Thread(target=self._run, name="assistant", daemon=True).start()

    def _run(self) -> None:
        try:
            self.answer.set_result(self.service.handle(self.request))
        except BaseException as error:  # Raised again where the answer is collected.
            self.answer.set_exception(error)

    def overdue(self) -> bool:
        return time.monotonic() > self.deadline

    def detach(self) -> tuple[Service, threading.Thread]:
        """
        A service with everything this operation does not work on. The old one stays with the operation, so nothing it
        still does, or opens, can reach the page or another session, and it is closed in the returned thread: that ends
        the operation's provider processes, also those it has only just started, and so the wait for them.
        """
        old, op, args = self.service, self.request.get("op"), self.request.get("args")
        heir = Service()
        heir.providers = old.providers
        own, provider = (args.get("session"), args.get("provider")) if isinstance(args, dict) else (None, None)
        for name in self.sessions:
            if name != own and (session := old.sessions.pop(name, None)):
                heir.sessions[name] = session
        if op != "providers" and (op not in ("models", "signIn") or provider != "codex"):
            heir.account, old.account = old.account, None
        if op != "signIn" or provider != "claude":
            heir.claude_login, old.claude_login = old.claude_login, None
        return heir, close_aside(old)


def close_aside(service: Service) -> threading.Thread:
    """Close a service in its own thread, because a provider can also be stuck while it is closed."""
    thread = threading.Thread(target=service.close, name="assistant-closing", daemon=True)
    thread.start()
    return thread


def serve(source: BinaryIO, sink: BinaryIO, service: Service) -> None:
    active: Operation | None = None
    detached: list[threading.Thread] = []
    try:
        while line := source.readline(MAX_BYTES + 1):
            if len(line) > MAX_BYTES or not line.endswith(b"\n"):
                return  # Framing lost. Closing the pipe releases this window's sessions.
            request_id = None
            try:
                request = json.loads(line.decode("utf-8"))
                if isinstance(request, dict):
                    request_id = identifier(request.get("id"))
                collecting = active is not None and request == {"id": active.id, "op": "collect", "args": {}}
                if active and active.overdue() and not (collecting and active.answer.done()):
                    # Stuck, or its answer is no longer wanted.
                    (service, thread), active = active.detach(), None
                    detached = [*(other for other in detached if other.is_alive()), thread]
                    if collecting:
                        raise CodexError("provider_timeout")
                if active:
                    if not collecting:
                        raise ProtocolError("request_busy")
                    if active.answer.done():
                        finished, active = active, None
                        reply = finished.answer.result()
                    else:
                        reply = {"id": active.id, "pending": True}
                elif isinstance(request, dict) and request.get("op") == "defer":
                    fields(request, "id", "op", "args")
                    args = fields(request["args"], "op", "args")
                    active = Operation(service, {"id": request_id, **args})
                    reply = {"id": request_id, "pending": True}
                else:
                    reply = service.handle(request)
            except (ProtocolError, CodexError, ClaudeError, ModelError) as error:
                reply = {"id": request_id, "error": str(error)}
            except (OSError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
                reply = {"id": request_id, "error": "provider_failed"}
            except (ValueError, RecursionError):
                reply = {"id": request_id, "error": "bad_request"}
            sink.write(json.dumps(reply, separators=(",", ":")).encode() + b"\n")
            sink.flush()
    finally:
        # All of it within one limit: the processes are killed first, the rest is only tidying up.
        deadline = time.monotonic() + EXIT_SECONDS
        for thread in (close_aside(service), *detached):
            thread.join(max(0, deadline - time.monotonic()))
        if active:
            wait([active.answer], timeout=max(0, deadline - time.monotonic()))


if __name__ == "__main__":
    if os.name == "posix":
        def terminate(signum: int, frame: object) -> None:
            raise SystemExit(0)
        signal.signal(signal.SIGTERM, terminate)
    serve(sys.stdin.buffer, sys.stdout.buffer, Service(os.getenv("ENDLESS_ASSISTANT_TEST_PROVIDER") == "1"))
