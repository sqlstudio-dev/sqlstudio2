"""Loopback, session-scoped MCP endpoint that serves one target's editor tools to a Claude Code conversation."""
from __future__ import annotations

import hmac
import json
import secrets
import threading
import time
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from socket import socket
from typing import Any
from uuid import uuid4

from assistant_tools import TOOLS, ToolError, check_call, tools_for

CALL_SECONDS = 120
# Human review can take longer than a database or context read.
PROPOSAL_SECONDS = 30 * 60
REPORT_SECONDS = 30
# Give the endpoint time to return the outcome before Claude's HTTP deadline.
SERVER_TIMEOUT_MS = (PROPOSAL_SECONDS + REPORT_SECONDS + 30) * 1000


@dataclass
class ToolCall:
    name: str
    arguments: dict[str, Any]
    id: str = field(default_factory=lambda: uuid4().hex)
    wait_seconds: int = field(init=False)
    expires_at: int = field(init=False)
    done: threading.Event = field(default_factory=threading.Event)
    text: str = "The editor session closed or the request expired."
    success: bool = False
    claimed: bool = False

    def __post_init__(self) -> None:
        self.wait_seconds = PROPOSAL_SECONDS if TOOLS[self.name].kind == "proposal" else CALL_SECONDS
        self.expires_at = int((time.time() + self.wait_seconds) * 1000)


class EditorTools:
    def __init__(self, kind: str) -> None:
        self.lock = threading.Lock()
        self.pending: ToolCall | None = None
        self.closed = False
        secret = secrets.token_urlsafe(32)
        endpoint = self
        self.kind = kind
        self.tools = [{"name": tool.name, "description": tool.description, "inputSchema": tool.schema} for tool in tools_for(kind)]

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                pass  # The endpoint never logs authorization headers or shared editor content.

            def setup(self) -> None:
                super().setup()
                self.connection.settimeout(2)

            def do_POST(self) -> None:
                if (self.path != "/mcp" or self.headers.get("Host") != endpoint.address
                        or self.headers.get("Origin") is not None
                        or not hmac.compare_digest(self.headers.get("Authorization", "").encode(), ("Bearer " + secret).encode())):
                    self.send_error(403)
                    return
                try:
                    size = int(self.headers.get("Content-Length", "0"))
                    if not 0 < size <= 32768:
                        self.send_error(413)
                        return
                    request = json.loads(self.rfile.read(size))
                    reply = endpoint.dispatch(request)
                except (ValueError, RecursionError):
                    self.send_error(400)
                    return
                if reply is None:
                    self.send_response(202)
                    self.end_headers()
                    return
                data = json.dumps(reply).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self) -> None:
                self.send_error(405)

        class Server(ThreadingHTTPServer):
            # MCP can issue a ping while a user reviews an edit. Bound simultaneous local requests.
            slots = threading.BoundedSemaphore(4)

            def process_request(self, request: socket, client_address: tuple[str, int]) -> None:
                if self.slots.acquire(blocking=False):
                    try:
                        super().process_request(request, client_address)
                    except BaseException:
                        self.slots.release()
                        raise
                else:
                    self.shutdown_request(request)

            def process_request_thread(self, request: socket, client_address: tuple[str, int]) -> None:
                try:
                    super().process_request_thread(request, client_address)
                finally:
                    self.slots.release()

            def handle_error(self, request: object, client_address: object) -> None:
                pass  # Clients can disconnect while a proposal is on screen.

        self.server = Server(("127.0.0.1", 0), Handler)
        self.address = f"127.0.0.1:{self.server.server_port}"
        self.config = {"mcpServers": {"endless_editor": {"type": "http", "url": f"http://{self.address}/mcp",
                                                         "timeout": SERVER_TIMEOUT_MS,
                                                         "headers": {"Authorization": f"Bearer {secret}"}}}}
        self.thread = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        self.thread.start()

    def dispatch(self, request: object) -> dict[str, Any] | None:
        if not isinstance(request, dict) or request.get("jsonrpc") != "2.0":
            raise ValueError("Invalid MCP request")
        method, params = request.get("method"), request.get("params", {})
        if "id" not in request:
            return None
        envelope = {"jsonrpc": "2.0", "id": request["id"]}
        if not isinstance(params, dict):
            return {**envelope, "error": {"code": -32602, "message": "Invalid parameters"}}
        if method == "initialize":
            versions = ("2025-03-26", "2025-06-18", "2025-11-25")
            version = params.get("protocolVersion")
            result = {"protocolVersion": version if version in versions else versions[-1], "capabilities": {"tools": {}},
                      "serverInfo": {"name": "endless_editor", "version": "1"}}
        elif method == "tools/list":
            result = {"tools": self.tools}
        elif method == "ping":
            result = {}
        elif method == "tools/call":
            name, args = params.get("name"), params.get("arguments", {})
            try:
                call = ToolCall(check_call(self.kind, name, args).name, args)
            except ToolError as error:
                # A tool execution error, not a protocol error, so the model sees why and can correct the call.
                return {**envelope, "result": {"content": [{"type": "text", "text": str(error)}], "isError": True}}
            with self.lock:
                if self.closed or self.pending:
                    return {**envelope, "error": {"code": -32000, "message": "Editor unavailable"}}
                self.pending = call
            if not call.done.wait(call.wait_seconds):
                with self.lock:
                    if self.pending is call and not call.claimed:
                        self.pending = None
                # A click won the lock before expiry. Allow the page to report the actual edit
                # result, bounded even if the webview disappears between claim and resolve.
                if call.claimed:
                    call.done.wait(REPORT_SECONDS)
            with self.lock:
                if self.pending is call:
                    self.pending = None
                result = {"content": [{"type": "text", "text": call.text}], "isError": not call.success}
        else:
            return {**envelope, "error": {"code": -32601, "message": "Method not available"}}
        return {**envelope, "result": result}

    def current(self) -> ToolCall | None:
        with self.lock:
            return self.pending

    def claim(self, call_id: str) -> int | None:
        """Reserve a pending edit and return the latest time to apply it, in epoch milliseconds."""
        with self.lock:
            call = self.pending
            if call is None or call.id != call_id:
                return None
            call.claimed = True
            # The endpoint waits at least this long after any claim. Counting from now also holds after the computer
            # slept, when the wall clock is past expires_at but the wait is not over.
            return int((time.time() + REPORT_SECONDS) * 1000)

    def answer(self, call_id: str, text: str, success: bool) -> bool:
        with self.lock:
            call = self.pending
            if call is None or call.id != call_id:
                return False
            self.pending = None
            call.text, call.success = text, success
            call.done.set()
            return True

    def close(self) -> None:
        with self.lock:
            self.closed = True
            if self.pending:
                self.pending.done.set()
                self.pending = None
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
